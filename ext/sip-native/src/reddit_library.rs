//! [INPUT]: 本机文章只读连接、调研关键词和可选的社区名称。
//! [OUTPUT]: 返回带文章编号的 Reddit 订阅和剪藏。按真实域名校验链接。
//! [POS]: mcp_omni 的本地来源。网页搜索复用域名判断。这里不访问网络。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{ResearchHit, Result, SipState, strip_html_quick};
use reqwest::Url;

pub(crate) fn is_reddit(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http")
        && url.host_str().is_some_and(|host| {
            host == "reddit.com" || host.ends_with(".reddit.com") || host == "redd.it"
        })
}

pub(super) fn search(
    state: &SipState,
    query: &str,
    subreddit: Option<&str>,
    limit: usize,
) -> Result<Vec<ResearchHit>> {
    let community = subreddit
        .map(|s| s.trim().trim_matches('/'))
        .map(|s| s.strip_prefix("r/").unwrap_or(s))
        .filter(|s| !s.is_empty());
    // 先筛域名再查关键词。保留短词和标点的字面含义。核实来源后再计入上限。
    let mut sql = String::from(
        "SELECT a.id, a.title, a.source_name, a.link, a.published,
         substr(coalesce(nullif(a.summary,''), a.content_html, ''),1,4000)
         FROM articles a WHERE (a.link LIKE '%reddit.com/%' OR a.link LIKE '%redd.it/%')",
    );
    let terms = query.split_whitespace().take(16).collect::<Vec<_>>();
    for n in 1..=terms.len() {
        sql.push_str(&format!(
            " AND (instr(lower(a.title),lower(?{n})) OR instr(lower(a.title_zh),lower(?{n}))
              OR instr(lower(a.source_name),lower(?{n})) OR instr(lower(a.summary),lower(?{n}))
              OR instr(lower(a.content_html),lower(?{n})) OR instr(lower(a.translation_md),lower(?{n})))"
        ));
    }
    sql.push_str(" ORDER BY a.published_ts DESC, a.rowid DESC");
    let db = state.rss_read();
    let mut statement = db.conn().prepare(&sql)?;
    let mut rows = statement.query(rusqlite::params_from_iter(terms))?;
    let mut hits = Vec::new();
    while let Some(row) = rows.next()? {
        let link: String = row.get(3)?;
        let Ok(url) = Url::parse(&link) else { continue };
        if !is_reddit(&url)
            || community.is_some_and(|sub| {
                !url.path()
                    .to_ascii_lowercase()
                    .starts_with(&format!("/r/{}/", sub.to_ascii_lowercase()))
            })
        {
            continue;
        }
        hits.push(ResearchHit {
            id: Some(row.get(0)?),
            platform: "local:reddit".into(),
            kind: "article".into(),
            title: row.get(1)?,
            author: row.get(2)?,
            url: link,
            published: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
            snippet: strip_html_quick(&row.get::<_, String>(5)?, 350),
            metrics: String::new(),
        });
        if hits.len() >= limit {
            break;
        }
    }
    Ok(hits)
}
