//! [INPUT]: 普通提问的单次授权、当前输入、Sip 的 DeepSeek 官方凭据与代理设置。
//! [OUTPUT]: 指定 Reddit 时限制域名并核验返回链接。返回标题、网页链接、短摘要及本次检索状态。拒绝转发密钥和重试。
//! [POS]: 只从 chat 进入。聊天模型、工具参数、历史消息和记忆不能启用付费搜索。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{AssistantToolCall, SipState, truncate_chars};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};
use subcast_core::{llm, settings};

const ENDPOINT: &str = "https://api.deepseek.com/v1/tools/search";

pub(super) fn local_only(question: &str) -> bool {
    let text = question.to_lowercase();
    [
        "只查本机",
        "只查本地",
        "仅查本机",
        "仅查本地",
        "只搜本地",
        "只搜本机",
        "只查订阅",
        "不要联网",
        "不用联网",
        "禁止联网",
        "别联网",
        "不要上网",
        "不联网",
        "只查本機",
        "只查本地端",
        "僅查本機",
        "不要連網",
        "不要聯網",
        "local only",
        "only search locally",
        "don't search the web",
        "do not search the web",
        "offline only",
        "ローカルのみ",
        "ウェブ検索しない",
    ]
    .iter()
    .any(|s| text.contains(s))
}

fn payload(question: &str) -> Value {
    json!({"query":question,"count":5,"need_content":false})
}

#[derive(Debug, PartialEq)]
enum Failure {
    Key,
    Endpoint,
    Network,
    Timeout,
    Format,
    Http(u16),
    Length,
}

impl Failure {
    fn message(&self, language: &str) -> String {
        let strings = match self {
            Self::Key => [
                "请在 AI 设置中配置 DeepSeek 密钥",
                "請在 AI 設定中設定 DeepSeek 金鑰",
                "Add a DeepSeek API key in AI settings",
                "AI 設定で DeepSeek のキーを登録してください",
            ],
            Self::Endpoint => [
                "需要 DeepSeek 官方地址",
                "需要 DeepSeek 官方網址",
                "Use the official DeepSeek endpoint",
                "DeepSeek 公式の接続先が必要です",
            ],
            Self::Network => [
                "连接失败",
                "連線失敗",
                "Connection failed",
                "接続できませんでした",
            ],
            Self::Timeout => [
                "搜索超时",
                "搜尋逾時",
                "Search timed out",
                "検索タイムアウト",
            ],
            Self::Format => [
                "结果格式异常",
                "結果格式異常",
                "Invalid response",
                "応答形式エラー",
            ],
            Self::Length => [
                "输入超过一万字",
                "輸入超過一萬字",
                "Over 10,000 characters",
                "1万文字を超えています",
            ],
            Self::Http(code) => return format!("HTTP {code}"),
        };
        strings[match language {
            "繁體中文" => 1,
            "English" => 2,
            "日本語" => 3,
            _ => 0,
        }]
        .into()
    }
}

fn results(value: &Value) -> Result<Vec<Value>, Failure> {
    let items = value["results"].as_array().ok_or(Failure::Format)?;
    let mut seen = HashSet::new();
    let mut hits = Vec::new();
    for item in items {
        let Some(title) = item["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Ok(mut url) = Url::parse(item["url"].as_str().unwrap_or("")) else {
            continue;
        };
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.host_str().is_none()
        {
            continue;
        }
        url.set_fragment(None);
        if url.as_str().len() > 1600 || !seen.insert(url.to_string()) {
            continue;
        }
        hits.push(json!({
            "platform":"DeepSeek","kind":"web","url":url.as_str(),
            "title":truncate_chars(title,100),"author":url.host_str(),
            "snippet":truncate_chars(item["summary"].as_str().unwrap_or(""),350)
        }));
        if hits.len() == 5 {
            break;
        }
    }
    if !items.is_empty() && hits.is_empty() {
        return Err(Failure::Format);
    }
    Ok(hits)
}

async fn fetch(state: &SipState, question: &str) -> Result<Vec<Value>, Failure> {
    if question.chars().count() > 10_000 {
        return Err(Failure::Length);
    }
    // 中转服务的同名密钥不能交给官方接口。
    let provider = settings::resolve_chat_provider(&state.subcast, Some("deepseek"), None)
        .map_err(|_| Failure::Endpoint)?;
    let base = provider.provider.base_url.trim_end_matches('/');
    if !matches!(
        base,
        "https://api.deepseek.com" | "https://api.deepseek.com/v1"
    ) {
        return Err(Failure::Endpoint);
    }
    let key = llm::get_key("deepseek")
        .filter(|s| !s.trim().is_empty())
        .ok_or(Failure::Key)?;
    let client = crate::http_client::build_with_proxy(
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10)),
    )
    .map_err(|_| Failure::Network)?;
    let mut response = client
        .post(ENDPOINT)
        .bearer_auth(key.trim())
        .json(&payload(question))
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                Failure::Timeout
            } else {
                Failure::Network
            }
        })?;
    if !response.status().is_success() {
        return Err(Failure::Http(response.status().as_u16()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Failure::Network)? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err(Failure::Format);
        }
        bytes.extend_from_slice(&chunk);
    }
    results(&serde_json::from_slice(&bytes).map_err(|_| Failure::Format)?)
}

fn label(language: &str) -> &'static str {
    match language {
        "English" => "DeepSeek web search",
        "日本語" => "DeepSeek ウェブ検索",
        "繁體中文" => "DeepSeek 網頁搜尋",
        _ => "DeepSeek 网页搜索",
    }
}

fn site_query(topic: &str) -> String {
    format!("site:reddit.com {topic}")
}

fn keep_reddit(hits: &mut Vec<Value>) {
    hits.retain(|hit| {
        hit["url"]
            .as_str()
            .and_then(|s| Url::parse(s).ok())
            .is_some_and(|url| crate::mcp_omni::reddit_library::is_reddit(&url))
    });
}

async fn search(
    state: &SipState,
    question: &str,
    reddit_topic: Option<&str>,
    language: &str,
) -> (AssistantToolCall, Value) {
    let query = reddit_topic.map(site_query);
    let (hits, error) = match fetch(state, query.as_deref().unwrap_or(question)).await {
        Ok(mut hits) => {
            if reddit_topic.is_some() {
                keep_reddit(&mut hits);
            }
            (hits, None)
        }
        Err(err) => (vec![], Some(err.message(language))),
    };
    let status = error.clone().unwrap_or_else(|| match language {
        "English" => format!("{} results", hits.len()),
        "日本語" => format!("{} 件", hits.len()),
        "繁體中文" => format!("{} 筆", hits.len()),
        _ => format!("{} 条", hits.len()),
    });
    let call = AssistantToolCall {
        reddit_query: None,
        tool: "deepseek_web_search".into(),
        label: format!("{} · {status}", label(language)),
        ok: error.is_none(),
        summary: status,
    };
    (
        call,
        json!({"topic":question,"hits":hits,"sources":["DeepSeek"],"error":error}),
    )
}

// 只有当前输入框能授权付费搜索。模型不能通过后续工具请求再次扣费。
pub(super) fn restrict(
    calls: Vec<(String, Value)>,
    local_only: bool,
    web: bool,
) -> Vec<(String, Value)> {
    if !local_only && !web {
        return calls;
    }
    calls
        .into_iter()
        .filter_map(|(tool, args)| {
            if local_only && matches!(tool.as_str(), "sip_research" | "sip_discover_web") {
                let topic = args["topic"].as_str().or_else(|| args["query"].as_str())?;
                return Some((
                    "sip_research".into(),
                    json!({"topic":topic,"sources":["local"]}),
                ));
            }
            let allowed = match tool.as_str() {
                "sip_search_knowledge" => true,
                "sip_research" | "sip_discover_web" => web,
                "sip_list_articles"
                | "sip_list_episodes"
                | "sip_list_books"
                | "sip_list_highlights"
                | "sip_list_subscriptions" => local_only,
                _ => false,
            };
            allowed.then_some((tool, args))
        })
        .collect()
}

pub(super) async fn run(
    state: &SipState,
    request: &super::AssistantRequest<'_>,
    question: &str,
    reddit_topic: Option<&str>,
    language: &str,
    evidence: &mut super::research::Evidence,
) -> anyhow::Result<(AssistantToolCall, String)> {
    request.require_active()?;
    if let Some((_, key)) = request.stream {
        state
            .stream_statuses
            .lock()
            .insert(key.into(), label(language).into());
    }
    let (call, output) = tokio::select! {
        biased;
        _ = request.cancelled()=>anyhow::bail!("这次助理请求已取消"),
        result = search(state, question, reddit_topic, language) => result,
    };
    request.require_active()?;
    if let Some((_, key)) = request.stream {
        state.stream_statuses.lock().remove(key);
    }
    let context = if call.ok {
        evidence.record(&output, language)
    } else {
        format!("网页搜索未完成，{}。仅按已有材料回答。", call.summary)
    };
    Ok((call, context))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reddit_query_is_scoped_and_only_reddit_results_survive() {
        assert_eq!(
            payload(&site_query("C++ 中文"))["query"],
            "site:reddit.com C++ 中文"
        );
        let mut hits = results(&json!({"results":[
            {"title":"valid","url":"https://www.reddit.com/r/rust/comments/abc/"},
            {"title":"wrong","url":"https://reddit.com.example.org/"},
            {"title":"wrong","url":"https://example.org/reddit.com/"}
        ]}))
        .unwrap();
        keep_reddit(&mut hits);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["title"], "valid");
    }
    #[test]
    fn only_the_question_is_sent() {
        assert_eq!(
            payload("当前问题"),
            json!({"query":"当前问题","count":5,"need_content":false})
        );
        assert!(local_only("不要联网，查一下我的划线"));
        assert!(local_only("Local only"));
        assert!(!local_only("查找有知有行孟岩的资料"));
    }
    #[test]
    fn tool_requests_cannot_enable_search_or_override_local_only() {
        let calls = vec![
            (
                "sip_research".into(),
                json!({"topic":"示例","sources":["reddit"]}),
            ),
            ("deepseek_web_search".into(), json!({})),
            ("sip_update_settings".into(), json!({})),
        ];
        let local = restrict(calls.clone(), true, false);
        assert_eq!(local.len(), 1);
        assert_eq!(local[0].1["sources"], json!(["local"]));
        assert_eq!(restrict(calls, false, true).len(), 1);
    }
    #[test]
    fn validate_and_deduplicate_public_links() {
        let hits = results(&json!({"results":[
            {"url":"https://example.org/item","title":"原文","summary":"摘要"},
            {"url":"https://example.org/item#duplicate","title":"重复"},
            {"url":"sip://open/book/fake","title":"内部动作"},
            {"url":"javascript:alert(1)","title":"脚本"},
            {"url":"https://u:p@example.org/","title":"凭据"}
        ]}))
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["snippet"], "摘要");
        assert_eq!(results(&json!({})), Err(Failure::Format));
        assert!(results(&json!({"results":[]})).unwrap().is_empty());
        assert_eq!(Failure::Http(403).message("简体中文"), "HTTP 403");
    }
}
