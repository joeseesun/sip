//! [INPUT]: 本轮提问、调研参数与本机文章。识别中英日三种语言的 Reddit 检索指令。
//! [OUTPUT]: 为聊天提供本机结果、站点关键词和可选的浏览器入口。
//! [POS]: chat 在模型作答前查库。只有 web_search 能发送本轮已授权的查询。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{AssistantToolCall, SipState, research};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{Value, json};
use std::sync::Arc;

// 只剪掉检索指令。讨论 Reddit 登录或比较多家平台时仍走普通问答。
pub(super) fn topic(question: &str) -> Option<&str> {
    static PREFIX: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"(?ix)
            ^\s*(?:(?:只查本地|只查本机|不要联网|不联网|local\s+only)[,，:：\s]*)?
            (?:请|請|please\s+)?(?:帮我|幫我)?\s*
            (?:
                (?:在|从|去|到)?\s*reddit\s*(?:上|里|裡|で)?\s*
                (?:搜索|搜寻|搜尋|搜搜|搜|查找|查查|查询|查詢|查|找找|找|检索|檢索|検索|有哪些关于|有哪些關於|关于|關於)(?:一下|下)?
              | (?:搜索|搜尋|搜|查找|查|找|检索|檢索|search|find)(?:一下|下)?\s*
                (?:在|on\s+)?reddit\s*(?:for\b|(?:上|里|裡)?的?)
              | site:reddit\.com | reddit\s*[:：]
            )\s*[:：]?\s*(?:关于|關於)?\s*
        ").unwrap()
    });
    static SUFFIX: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"(?i)(?:的?(?:帖子|贴子|贴文|貼文|讨论|討論|相关讨论|相關討論|相关帖子|相關貼文|资料|資料|について検索|を検索))?[？?。！!\s]*$").unwrap()
    });
    static ENGLISH: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"(?i)^(?:search(?: for)?|find)\s+(.+?)\s+on\s+reddit[.?]*$").unwrap()
    });
    let raw = if let Some(prefix) = PREFIX.find(question) {
        &question[prefix.end()..]
    } else {
        ENGLISH.captures(question)?.get(1)?.as_str()
    };
    let query = raw[..SUFFIX.find(raw)?.start()].trim();
    (!query.is_empty()
        && query.chars().count() <= 256
        && !query.to_ascii_lowercase().contains("site:")
        && !query.starts_with(['和', '、', '与', '與', '，', ',']))
    .then_some(query)
}

// 旧模型有时选用发现工具。把涉及 Reddit 的集合交给同一调研入口。
pub(super) fn route(tool: String, args: Value) -> (String, Value) {
    if tool == "sip_discover_web" {
        let platforms = args.get("platforms").or_else(|| args.get("platform"));
        if let Some(value) = platforms {
            let names: Vec<_> = match value {
                Value::String(s) => s.split(',').collect(),
                Value::Array(a) => a.iter().filter_map(Value::as_str).collect(),
                _ => vec![],
            };
            if names.iter().any(|s| {
                matches!(
                    s.trim().to_ascii_lowercase().as_str(),
                    "reddit" | "radar" | "all"
                )
            }) {
                return (
                    "sip_research".into(),
                    json!({"topic":args["query"], "sources":value, "subreddit":args["subreddit"]}),
                );
            }
        }
    }
    (tool, args)
}

pub(super) fn browser_query(output: &Value) -> Option<String> {
    let topic = output["topic"].as_str()?.trim();
    let sources = output["sources"].as_array()?;
    (!topic.is_empty()
        && topic.chars().count() <= 256
        && sources.iter().any(|s| s == "local-reddit"))
    .then(|| topic.to_owned())
}

pub(super) async fn saved(
    state: &Arc<SipState>,
    query: &str,
    language: &str,
    evidence: &mut research::Evidence,
) -> anyhow::Result<(AssistantToolCall, String)> {
    let args = json!({"topic":query,"sources":["reddit"]});
    let state = state.clone();
    let outcome = tokio::task::spawn_blocking(move || research::execute(&state, &args)).await?;
    let ok = outcome.ok && outcome.output["notices"]["local-reddit"].is_null();
    let n = outcome.output["hits"].as_array().map_or(0, Vec::len);
    let (scope, failed) = match language {
        "English" => ("Saved Reddit posts", "Search failed"),
        "日本語" => ("保存済みの Reddit 投稿", "検索失敗"),
        "繁體中文" => ("本機 Reddit", "搜尋失敗"),
        _ => ("本机 Reddit", "搜索失败"),
    };
    let label = if ok {
        format!("{scope} · {n}")
    } else {
        format!("{scope} · {failed}")
    };
    let context = if ok {
        evidence.record(&outcome.output, language)
    } else {
        label.clone()
    };
    Ok((
        AssistantToolCall {
            tool: "reddit_library".into(),
            summary: label.clone(),
            label,
            ok,
            reddit_query: Some(query.to_owned()),
        },
        context,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{rss_db::RssArticle, test_state::make_test_state};

    #[test]
    fn only_target_explicit_searches() {
        for (input, expected) in [
            ("帮我在 Reddit 上搜一下 C++ 的讨论", "C++"),
            ("只查本地，搜索 Reddit 上关于孟岩的帖子", "孟岩"),
            ("Reddit：Rust 中文", "Rust 中文"),
            ("查找 Reddit 上的 C++", "C++"),
            ("搜索 Reddit 里的中文", "中文"),
            ("Search for Rust on Reddit", "Rust"),
            ("Reddit 上有哪些关于 Rust 的讨论？", "Rust"),
            ("Search Reddit for language learning", "language learning"),
            ("site:reddit.com FTS5", "FTS5"),
            ("在 Reddit 搜尋細品", "細品"),
            ("Redditで検索 Rust", "Rust"),
        ] {
            assert_eq!(topic(input), Some(expected), "{input}");
        }
        for input in [
            "Reddit 为什么受限？",
            "在 Reddit 和 YouTube 查 Rust",
            "搜索 Reddit",
            "查找有知有行",
        ] {
            assert_eq!(topic(input), None, "{input}");
        }
        let (tool, args) = route(
            "sip_discover_web".into(),
            json!({"platform":"Reddit","query":"rust"}),
        );
        assert_eq!(tool, "sip_research");
        assert_eq!(args["topic"], "rust");
    }

    #[test]
    fn local_posts_keep_article_ids_and_offer_browser_even_when_empty() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let state = Arc::new(make_test_state(temp.path()));
        let saved_post = |id: &str, link: &str| RssArticle {
            id: id.into(),
            source_id: "feed".into(),
            source_name: "demo".into(),
            title: "Rust".into(),
            link: link.into(),
            content_html: Some("<p>一次中文讨论</p>".into()),
            origin: "personal".into(),
            ..Default::default()
        };
        state.rss_db.lock().upsert_articles(&[
            saved_post("feed", "https://www.reddit.com/r/rust/comments/ab/"),
            saved_post("clip", "https://old.reddit.com/r/test/comments/xyz/"),
            saved_post("other", "https://example.org/reddit.com/r/rust/"),
            saved_post("fake", "https://notreddit.com/r/rust/comments/x/"),
        ])?;
        let outcome = research::execute(
            &state,
            &json!({"topic":"rust 中文","sources":["reddit"],"subreddit":"r/rust"}),
        );
        assert!(outcome.ok, "{}", outcome.summary);
        assert_eq!(outcome.output["hits"].as_array().unwrap().len(), 1);
        assert_eq!(outcome.output["hits"][0]["id"], "feed");
        assert_eq!(browser_query(&outcome.output).as_deref(), Some("rust 中文"));
        let mut evidence = research::Evidence::default();
        let (call, ctx) = state
            .rt
            .block_on(saved(&state, "中文", "简体中文", &mut evidence))?;
        assert!(
            call.ok
                && ctx.contains("sip://open/article/feed")
                && ctx.contains("sip://open/article/clip"),
            "{ctx}"
        );
        assert!(!ctx.contains("notreddit") && !ctx.contains("/fake") && !ctx.contains("/other"));
        assert!(evidence.web_links().is_empty());
        evidence.record(&json!({"hits":[{"platform":"DeepSeek","title":"网页","url":"https://www.reddit.com/r/test/comments/456/","kind":"web"}]}),"简体中文");
        assert!(
            evidence.web_links().contains("https://www.reddit.com")
                && !evidence.web_links().contains("sip://")
        );
        let (empty, _) =
            state
                .rt
                .block_on(saved(&state, "C++ & 100%", "English", &mut evidence))?;
        assert!(empty.ok && empty.label.ends_with('0'));
        assert_eq!(serde_json::to_value(empty)?["redditQuery"], "C++ & 100%");
        Ok(())
    }
}
