/**
 * [INPUT]: depends on serde, serde_json, regex, url
 * [OUTPUT]: exports LegadoBookSource, RuleSearch, RuleExplore, RuleBookInfo, RuleToc, RuleContent, UrlOption, ExploreCategory, parse_sources_json, parse_url_option, parse_explore_url, parse_headers_json
 * [POS]: Legado 3.0 (XIU2/Yuedu) JSON schema and URL/explore descriptor parsers
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LegadoBookSource {
    pub book_source_url: String,
    pub book_source_name: String,
    pub book_source_group: Option<String>,
    pub book_source_type: i32,
    pub book_source_comment: Option<String>,
    pub book_url_pattern: Option<String>,
    pub enabled: bool,
    pub enabled_explore: bool,
    pub enabled_cookie_jar: bool,
    pub custom_order: i64,
    pub weight: i64,
    pub respond_time: i64,
    pub last_update_time: i64,
    pub concurrent_rate: Option<String>,
    pub header: Option<String>,
    pub login_url: Option<String>,
    pub login_ui: Option<String>,
    pub search_url: Option<String>,
    pub explore_url: Option<String>,
    pub variable_comment: Option<String>,
    pub rule_search: Option<RuleBookList>,
    pub rule_explore: Option<RuleBookList>,
    pub rule_book_info: Option<RuleBookInfo>,
    pub rule_toc: Option<RuleToc>,
    pub rule_content: Option<RuleContent>,
}

impl LegadoBookSource {
    pub fn has_js(&self) -> bool {
        let raw = serde_json::to_string(self).unwrap_or_default();
        raw.contains("@js:") || raw.contains("<js>")
    }

    pub fn has_explore(&self) -> bool {
        self.explore_url
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
            && self.rule_explore.is_some()
    }

    pub fn needs_verify_hint(&self) -> bool {
        let grp = self.book_source_group.as_deref().unwrap_or("");
        let cmt = self.book_source_comment.as_deref().unwrap_or("");
        grp.contains("人机验证")
            || grp.contains("验证")
            || cmt.contains("Cookie 验证")
            || cmt.contains("startBrowserAwait")
            || cmt.contains("人机验证")
    }

    pub fn is_likely_broken_hint(&self) -> bool {
        let grp = self.book_source_group.as_deref().unwrap_or("");
        grp.contains("暂不可用")
    }

    pub fn origin(&self) -> String {
        if let Ok(u) = reqwest::Url::parse(self.book_source_url.trim()) {
            let host = u.host_str().unwrap_or("");
            if !host.is_empty() {
                return match u.port() {
                    Some(p) => format!("{}://{host}:{p}", u.scheme()),
                    None => format!("{}://{host}", u.scheme()),
                };
            }
        }
        self.book_source_url.trim().trim_end_matches('/').to_string()
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleBookList {
    pub book_list: Option<String>,
    pub name: Option<String>,
    pub author: Option<String>,
    pub intro: Option<String>,
    pub kind: Option<String>,
    pub last_chapter: Option<String>,
    pub word_count: Option<String>,
    pub cover_url: Option<String>,
    pub book_url: Option<String>,
    pub check_key_word: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleBookInfo {
    pub init: Option<String>,
    pub name: Option<String>,
    pub author: Option<String>,
    pub intro: Option<String>,
    pub kind: Option<String>,
    pub last_chapter: Option<String>,
    pub word_count: Option<String>,
    pub cover_url: Option<String>,
    pub toc_url: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleToc {
    pub pre_update_js: Option<String>,
    pub chapter_list: Option<String>,
    pub chapter_name: Option<String>,
    pub chapter_url: Option<String>,
    pub next_toc_url: Option<String>,
    pub is_volume: Option<String>,
    pub update_time: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleContent {
    pub content: Option<String>,
    pub next_content_url: Option<String>,
    pub replace_regex: Option<String>,
    pub web_js: Option<String>,
    pub source_regex: Option<String>,
    pub image_style: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct UrlOption {
    pub method: String,
    pub charset: Option<String>,
    pub body: Option<String>,
    pub headers: HashMap<String, String>,
    #[serde(rename = "webView")]
    pub web_view: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExploreCategory {
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub is_section: bool,
}

/// Parses a single source JSON object, an array of sources, or `{ bookSources: [...] }`.
pub fn parse_sources_json(raw: &str) -> Result<(Vec<LegadoBookSource>, usize)> {
    let trimmed = raw.trim().trim_start_matches('\u{feff}');
    if trimmed.is_empty() {
        return Err(anyhow!("书源 JSON 内容为空"));
    }
    let val: Value = serde_json::from_str(trimmed)
        .map_err(|e| anyhow!("书源 JSON 解析失败：{e}"))?;
    let items: Vec<Value> = match val {
        Value::Array(arr) => arr,
        Value::Object(ref map) => {
            if let Some(Value::Array(arr)) = map.get("bookSources") {
                arr.clone()
            } else if map.contains_key("bookSourceUrl") {
                vec![val]
            } else {
                return Err(anyhow!("未识别到 Legado 3.0 书源字段（缺少 bookSourceUrl）"));
            }
        }
        _ => return Err(anyhow!("书源 JSON 必须是对象或数组")),
    };

    let mut out = Vec::new();
    let mut skipped = 0usize;
    for v in items {
        let Some(url) = v
            .get("bookSourceUrl")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
        else {
            skipped += 1;
            continue;
        };
        if url.is_empty() {
            skipped += 1;
            continue;
        }
        let Ok(mut src) = serde_json::from_value::<LegadoBookSource>(v) else {
            skipped += 1;
            continue;
        };
        src.book_source_url = url.trim_end_matches('/').to_string();
        if src.book_source_name.trim().is_empty() {
            src.book_source_name = src.book_source_url.clone();
        }
        // Legado defaults enabled=true when omitted
        if src.book_source_type > 2 {
            // Skip unsupported exotic types silently
            skipped += 1;
            continue;
        }
        out.push(src);
    }
    if out.is_empty() {
        return Err(anyhow!("未解析出任何有效的 Legado 书源"));
    }
    Ok((out, skipped))
}

/// Returns true if raw JSON text looks like Legado 3.0 book source data.
pub fn sniff_is_legado_source_json(raw: &str) -> bool {
    let trimmed = raw.trim().trim_start_matches('\u{feff}');
    if !(trimmed.starts_with('[') || trimmed.starts_with('{')) {
        return false;
    }
    let sample = if trimmed.len() > 24_000 {
        &trimmed[..trimmed
            .char_indices()
            .take_while(|(i, _)| *i < 24_000)
            .last()
            .map(|(i, c)| i + c.len_utf8())
            .unwrap_or(0)]
    } else {
        trimmed
    };
    sample.contains("\"bookSourceUrl\"")
        && (sample.contains("\"ruleSearch\"")
            || sample.contains("\"ruleToc\"")
            || sample.contains("\"ruleContent\"")
            || sample.contains("\"bookSourceName\""))
}

/// Splits Legado `url,{"method":"POST","body":"...","charset":"gbk"}` safely.
pub fn parse_url_option(raw: &str) -> (String, UrlOption) {
    let trimmed = raw.trim();
    if let Some(idx) = find_trailing_json_option(trimmed) {
        let url_part = trimmed[..idx].trim().to_string();
        let opt_str = trimmed[idx + 1..].trim();
        if let Ok(v) = serde_json::from_str::<Value>(opt_str) {
            if let Some(obj) = v.as_object() {
                let mut opt = UrlOption::default();
                opt.method = obj
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("GET")
                    .to_ascii_uppercase();
                opt.charset = obj
                    .get("charset")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                if let Some(b) = obj.get("body") {
                    opt.body = match b {
                        Value::String(s) => Some(s.clone()),
                        Value::Object(_) | Value::Array(_) => Some(b.to_string()),
                        _ => None,
                    };
                }
                if let Some(hdrs) = obj.get("headers") {
                    match hdrs {
                        Value::Object(hmap) => {
                            for (k, hv) in hmap {
                                if let Some(sv) = hv.as_str() {
                                    opt.headers.insert(k.clone(), sv.to_string());
                                }
                            }
                        }
                        Value::String(hs) => {
                            opt.headers = parse_headers_json(hs);
                        }
                        _ => {}
                    }
                }
                opt.web_view = obj.get("webView").and_then(Value::as_bool);
                return (url_part, opt);
            }
        }
    }
    let mut opt = UrlOption::default();
    opt.method = "GET".to_string();
    (trimmed.to_string(), opt)
}

fn find_trailing_json_option(s: &str) -> Option<usize> {
    if !s.ends_with('}') {
        return None;
    }
    let mut depth = 0i32;
    let mut in_str = false;
    let mut escape = false;
    let bytes = s.as_bytes();
    let mut start_brace = None;
    for i in (0..bytes.len()).rev() {
        let b = bytes[i];
        if in_str {
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'}' => depth += 1,
            b'{' => {
                depth -= 1;
                if depth == 0 {
                    start_brace = Some(i);
                    break;
                }
            }
            _ => {}
        }
    }
    let brace_pos = start_brace?;
    let before = s[..brace_pos].trim_end();
    if before.ends_with(',') {
        Some(before.len() - 1)
    } else {
        None
    }
}

pub fn parse_headers_json(raw: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return out;
    }
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
        for (k, v) in map {
            if let Some(s) = v.as_str() {
                out.insert(k, s.to_string());
            } else if !v.is_null() {
                out.insert(k, v.to_string());
            }
        }
    }
    out
}

/// Parses Legado `exploreUrl` supporting both JSON flex arrays and `分类::URL` lines.
pub fn parse_explore_url(raw: &str) -> Vec<ExploreCategory> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("@js:") || trimmed.starts_with("<js>") {
        return Vec::new();
    }
    if trimmed.starts_with('[') {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) {
            let mut cats = Vec::new();
            for item in arr {
                let title = item
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let url = item
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if title.is_empty() {
                    continue;
                }
                cats.push(ExploreCategory {
                    title,
                    is_section: url.is_empty(),
                    url,
                });
            }
            return cats;
        }
    }
    // Line-delimited `title::url` or `&&`-delimited
    let normalized = if trimmed.contains('\n') {
        trimmed.lines().collect::<Vec<_>>()
    } else {
        trimmed.split("&&").collect::<Vec<_>>()
    };
    let mut cats = Vec::new();
    for line in normalized {
        let l = line.trim();
        if l.is_empty() {
            continue;
        }
        if let Some((title, url)) = l.split_once("::") {
            let t = title.trim().to_string();
            let u = url.trim().to_string();
            if !t.is_empty() && !u.is_empty() {
                cats.push(ExploreCategory {
                    title: t,
                    url: u,
                    is_section: false,
                });
            }
        }
    }
    cats
}
