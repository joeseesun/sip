/**
 * [INPUT]: depends on schema, db, net, rule_engine, js_sandbox, solidify, book_db, state::SipState, wk_cookies
 * [OUTPUT]: exports SerialBookMeta and all high-level RPC handlers for /books/sources routes plus streaming chapter loader for book_server
 * [POS]: Entry module for Sip's Legado 3.0 (XIU2/Yuedu compatible) book source engine
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
pub mod db;
pub mod js_sandbox;
pub mod net;
pub mod rule_engine;
pub mod schema;
pub mod solidify;

pub use db::SerialBookMeta;

use crate::book_db::{sha256_bytes, BookItem};
use crate::book_source::js_sandbox::JsExecEnv;
use crate::book_source::net::{encode_query_with_charset, fetch_legado_url, resolve_url, ExecutionIntent, SourceError};
use crate::book_source::rule_engine::{eval_rule_html, eval_rule_list, eval_rule_string, EvalContext, EvalPayload};
use crate::book_source::schema::{parse_explore_url, parse_sources_json, parse_url_option, sniff_is_legado_source_json, LegadoBookSource};
use crate::state::SipState;
use anyhow::{anyhow, Result};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::Semaphore;

const MAX_TOC_PAGES: usize = 120;
const MAX_CONTENT_PAGES: usize = 15;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchCandidateItem {
    pub source_url: String,
    pub source_name: String,
    pub book_url: String,
    pub name: String,
    pub author: String,
    pub cover_url: String,
    pub intro: String,
    pub kind: String,
    pub last_chapter: String,
    pub word_count: String,
    pub latency_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatedSearchGroup {
    pub key: String,
    pub title: String,
    pub author: String,
    pub cover_url: String,
    pub intro: String,
    pub kind: String,
    pub last_chapter: String,
    pub word_count: String,
    pub best_latency_ms: i64,
    pub in_library_book_id: Option<String>,
    pub sources: Vec<SearchCandidateItem>,
}

fn norm_book_key(title: &str, author: &str) -> String {
    let clean = |s: &str| {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(|c| c.to_lowercase())
            .collect::<String>()
    };
    format!("{}::{}", clean(title), clean(author))
}

fn resolve_search_url_template(
    state: &SipState,
    src: &LegadoBookSource,
    key: &str,
    page: i64,
) -> Option<(String, schema::UrlOption)> {
    let raw = src.search_url.as_deref()?.trim();
    if raw.is_empty() {
        return None;
    }
    let resolved_raw = if raw.starts_with("@js:") || raw.starts_with("<js>") {
        let code = if let Some(rest) = raw.strip_prefix("@js:") {
            rest.trim()
        } else {
            let after = raw.strip_prefix("<js>").unwrap_or(raw);
            after.split("</js>").next().unwrap_or(after).trim()
        };
        let js_env = js_env_for(state, src, ExecutionIntent::InteractiveUser);
        let mut ctx = EvalContext {
            base_url: src.book_source_url.clone(),
            key: key.to_string(),
            page,
            book_origin: src.origin(),
            ..Default::default()
        };
        let js_out = js_sandbox::eval_js(&js_env, code, "", "", &mut ctx).ok()?;
        let trimmed = js_out.trim();
        if trimmed.is_empty() {
            return None;
        }
        trimmed.to_string()
    } else {
        raw.to_string()
    };
    let (url_tpl, mut opt) = parse_url_option(&resolved_raw);
    let encoded_key = encode_query_with_charset(key, opt.charset.as_deref());
    let replaced_url = resolve_url(
        &src.book_source_url,
        &url_tpl
            .replace("{{key}}", &encoded_key)
            .replace("{{page}}", &page.to_string()),
    );
    if let Some(ref b) = opt.body {
        opt.body = Some(
            b.replace("{{key}}", &encoded_key)
                .replace("{{page}}", &page.to_string()),
        );
    }
    Some((replaced_url, opt))
}

fn js_env_for(state: &SipState, src: &LegadoBookSource, intent: ExecutionIntent) -> JsExecEnv {
    JsExecEnv::from_state(
        state,
        &src.book_source_url,
        &src.origin(),
        src.concurrent_rate.as_deref().unwrap_or(""),
        src.header.clone(),
        intent,
    )
}

fn parse_book_list_items(
    src: &LegadoBookSource,
    rule: &schema::RuleBookList,
    html: &str,
    final_url: &str,
    key: &str,
    page: i64,
    latency_ms: i64,
    js_env: Option<&JsExecEnv>,
) -> Vec<SearchCandidateItem> {
    let Some(list_rule) = rule.book_list.as_deref().filter(|s| !s.trim().is_empty()) else {
        return Vec::new();
    };
    let payload = EvalPayload::from_source(html);
    let mut ctx = EvalContext {
        base_url: final_url.to_string(),
        key: key.to_string(),
        page,
        book_origin: src.origin(),
        ..Default::default()
    };
    let items = eval_rule_list(&payload, list_rule, &mut ctx, js_env);
    let mut out = Vec::new();
    for item in items.into_iter().take(30) {
        let name = rule
            .name
            .as_deref()
            .map(|r| eval_rule_string(&item, r, &mut ctx, js_env, false))
            .unwrap_or_default()
            .trim()
            .to_string();
        let book_url = rule
            .book_url
            .as_deref()
            .map(|r| eval_rule_string(&item, r, &mut ctx, js_env, true))
            .unwrap_or_default()
            .trim()
            .to_string();
        if name.is_empty() || book_url.is_empty() {
            continue;
        }
        let author = rule
            .author
            .as_deref()
            .map(|r| eval_rule_string(&item, r, &mut ctx, js_env, false))
            .unwrap_or_default()
            .trim()
            .to_string();
        let cover_url = rule
            .cover_url
            .as_deref()
            .map(|r| eval_rule_string(&item, r, &mut ctx, js_env, true))
            .unwrap_or_default()
            .trim()
            .to_string();
        let intro = rule
            .intro
            .as_deref()
            .map(|r| eval_rule_string(&item, r, &mut ctx, js_env, false))
            .unwrap_or_default()
            .trim()
            .to_string();
        let kind = rule
            .kind
            .as_deref()
            .map(|r| eval_rule_string(&item, r, &mut ctx, js_env, false))
            .unwrap_or_default()
            .trim()
            .to_string();
        let last_chapter = rule
            .last_chapter
            .as_deref()
            .map(|r| eval_rule_string(&item, r, &mut ctx, js_env, false))
            .unwrap_or_default()
            .trim()
            .to_string();
        let word_count = rule
            .word_count
            .as_deref()
            .map(|r| eval_rule_string(&item, r, &mut ctx, js_env, false))
            .unwrap_or_default()
            .trim()
            .to_string();
        out.push(SearchCandidateItem {
            source_url: src.book_source_url.clone(),
            source_name: src.book_source_name.clone(),
            book_url,
            name,
            author,
            cover_url,
            intro,
            kind,
            last_chapter,
            word_count,
            latency_ms,
        });
    }
    out
}

/// Lists all imported sources + tier counts summary.
pub fn rpc_list_sources(state: &SipState) -> Result<Value> {
    let sources = db::list_sources(&state.book_db.lock())?;
    let mut fast = 0usize;
    let mut stable = 0usize;
    let mut verify = 0usize;
    let mut muted = 0usize;
    for s in &sources {
        match s.health_tier.as_str() {
            "fast" => fast += 1,
            "stable" => stable += 1,
            "verify" => verify += 1,
            _ => muted += 1,
        }
    }
    let items: Vec<Value> = sources
        .iter()
        .map(|s| {
            json!({
                "sourceUrl": s.source_url,
                "name": s.name,
                "group": s.source_group,
                "subscriptionUrl": s.subscription_url,
                "enabled": s.enabled,
                "concurrentRate": s.concurrent_rate,
                "hasExplore": s.has_explore,
                "hasJs": s.has_js,
                "needsVerify": s.needs_verify,
                "healthTier": s.health_tier,
                "healthScore": s.health_score,
                "avgLatencyMs": s.avg_latency_ms,
                "consecutiveFailures": s.consecutive_failures,
                "lastOkAt": s.last_ok_at,
                "lastErrMsg": s.last_err_msg,
            })
        })
        .collect();
    Ok(json!({
        "sources": items,
        "summary": {
            "total": sources.len(),
            "fast": fast,
            "stable": stable,
            "verify": verify,
            "muted": muted,
        }
    }))
}

pub async fn rpc_import_sources(state: &SipState, payload: &Value) -> Result<Value> {
    let mode = payload
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("import");
    let raw_json = if let Some(txt) = payload.get("json").and_then(Value::as_str) {
        txt.to_string()
    } else if let Some(path) = payload.get("path").and_then(Value::as_str) {
        let p = crate::desktop_files::local_path(path)?;
        std::fs::read_to_string(&p).map_err(|e| anyhow!("读取文件失败：{e}"))?
    } else if let Some(url) = payload.get("url").and_then(Value::as_str) {
        net::fetch_subscription_text(url).await?
    } else {
        return Err(anyhow!("请提供书源 JSON、本地文件或订阅链接"));
    };

    let (parsed, skipped) = parse_sources_json(&raw_json)?;
    if mode == "preview" {
        let explore_count = parsed.iter().filter(|s| s.has_explore()).count();
        let js_count = parsed.iter().filter(|s| s.has_js()).count();
        let verify_count = parsed.iter().filter(|s| s.needs_verify_hint()).count();
        let existing_urls: HashSet<String> = db::list_sources(&state.book_db.lock())?
            .into_iter()
            .map(|s| s.source_url)
            .collect();
        let new_count = parsed
            .iter()
            .filter(|s| !existing_urls.contains(&s.book_source_url))
            .count();
        let groups: Vec<String> = parsed
            .iter()
            .filter_map(|s| s.book_source_group.as_deref())
            .map(str::trim)
            .filter(|g| !g.is_empty())
            .collect::<HashSet<_>>()
            .into_iter()
            .map(String::from)
            .collect();
        return Ok(json!({
            "preview": true,
            "total": parsed.len(),
            "newCount": new_count,
            "updateCount": parsed.len().saturating_sub(new_count),
            "skipped": skipped,
            "exploreCount": explore_count,
            "jsCount": js_count,
            "verifyCount": verify_count,
            "groups": groups,
            "rawJson": raw_json,
        }));
    }

    let sub_url = payload
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let (added, updated) = db::upsert_sources(&state.book_db.lock(), &parsed, sub_url)?;
    let list = rpc_list_sources(state)?;
    Ok(json!({
        "added": added,
        "updated": updated,
        "skipped": skipped,
        "sources": list["sources"],
        "summary": list["summary"],
    }))
}

pub fn rpc_sniff_json(payload: &Value) -> Value {
    let raw = payload.get("text").and_then(Value::as_str).unwrap_or("");
    json!({ "isLegadoSource": sniff_is_legado_source_json(raw) })
}

pub fn rpc_toggle_source(state: &SipState, payload: &Value) -> Result<Value> {
    let url = payload.get("sourceUrl").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 sourceUrl"))?;
    let enabled = payload.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    db::set_source_enabled(&state.book_db.lock(), url, enabled)?;
    rpc_list_sources(state)
}

pub fn rpc_delete_source(state: &SipState, payload: &Value) -> Result<Value> {
    let url = payload.get("sourceUrl").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 sourceUrl"))?;
    db::delete_source(&state.book_db.lock(), url)?;
    rpc_list_sources(state)
}

pub async fn rpc_health_check(state: &SipState, payload: &Value) -> Result<Value> {
    let target_url = payload.get("sourceUrl").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let rows = db::list_sources(&state.book_db.lock())?;
    let targets: Vec<_> = rows
        .into_iter()
        .filter(|r| match target_url {
            Some(u) => r.source_url == u.trim_end_matches('/'),
            None => r.enabled,
        })
        .collect();

    let sem = Arc::new(Semaphore::new(6));
    let mut join_set = tokio::task::JoinSet::new();
    let global_state = SipState::global()?;
    for row in targets {
        let Some(src) = row.parsed() else {
            continue;
        };
        let sem_c = Arc::clone(&sem);
        let st_c = Arc::clone(&global_state);
        let source_url = row.source_url.clone();
        join_set.spawn(async move {
            let _permit = sem_c.acquire().await.ok();
            let opt = schema::UrlOption {
                method: "GET".to_string(),
                ..Default::default()
            };
            let origin = src.origin();
            let fut = fetch_legado_url(
                &st_c,
                &origin,
                src.concurrent_rate.as_deref().unwrap_or(""),
                src.header.as_deref(),
                &src.book_source_url,
                &opt,
                ExecutionIntent::InteractiveUser,
            );
            match tokio::time::timeout(std::time::Duration::from_secs(6), fut).await {
                Ok(Ok((_, _, ms))) => {
                    let _ = db::update_source_health(&st_c.book_db.lock(), &source_url, true, Some(ms), false, "");
                    json!({ "sourceUrl": source_url, "ok": true, "latencyMs": ms })
                }
                Ok(Err(SourceError::NeedsVerification(msg))) => {
                    let _ = db::update_source_health(&st_c.book_db.lock(), &source_url, false, None, true, &msg);
                    json!({ "sourceUrl": source_url, "ok": false, "needsVerify": true, "error": msg })
                }
                Ok(Err(err)) => {
                    let _ = db::update_source_health(&st_c.book_db.lock(), &source_url, false, None, false, &err.to_string());
                    json!({ "sourceUrl": source_url, "ok": false, "error": err.to_string() })
                }
                Err(_) => {
                    let _ = db::update_source_health(&st_c.book_db.lock(), &source_url, false, None, false, "连接超时");
                    json!({ "sourceUrl": source_url, "ok": false, "error": "连接超时" })
                }
            }
        });
    }
    let mut results = Vec::new();
    while let Some(joined) = join_set.join_next().await {
        if let Ok(v) = joined {
            results.push(v);
        }
    }
    let list = rpc_list_sources(state)?;
    Ok(json!({
        "results": results,
        "sources": list["sources"],
        "summary": list["summary"],
    }))
}

pub fn rpc_verify_open(state: &SipState, payload: &Value) -> Result<Value> {
    let source_url = payload
        .get("sourceUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("缺少 sourceUrl"))?;
    let row = db::get_source(&state.book_db.lock(), source_url)?
        .ok_or_else(|| anyhow!("书源不存在"))?;
    let src = row.parsed().ok_or_else(|| anyhow!("书源规则解析失败"))?;
    let target = src
        .login_url
        .as_deref()
        .filter(|s| s.starts_with("http"))
        .unwrap_or(&src.book_source_url);
    net::validate_safe_url(target)?;
    let title = format!("{} · 站点验证与登录", src.book_source_name);
    let opened = crate::wk_cookies::open_native_login_window(target, &title);
    Ok(json!({ "opened": opened, "url": target, "name": src.book_source_name }))
}

pub async fn rpc_verify_complete(state: &SipState, payload: &Value) -> Result<Value> {
    let source_url = payload
        .get("sourceUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("缺少 sourceUrl"))?;
    let row = db::get_source(&state.book_db.lock(), source_url)?
        .ok_or_else(|| anyhow!("书源不存在"))?;
    let src = row.parsed().ok_or_else(|| anyhow!("书源规则解析失败"))?;
    let origin = src.origin();
    let host = reqwest::Url::parse(&src.book_source_url)
        .ok()
        .and_then(|u| u.host_str().map(String::from))
        .unwrap_or_default();

    // Sync matching cookies from native WKWebView / WebView2 cookie store into source-isolated SQLite table
    let mut synced = 0usize;
    let cookies = crate::wk_cookies::read_all_wk_cookies();
    {
        let base_domain = host
            .split('.')
            .rev()
            .take(2)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(".");
        let db_g = state.book_db.lock();
        for c in cookies {
            let d = c.domain.trim_start_matches('.').to_ascii_lowercase();
            if !base_domain.is_empty() && (d == base_domain || d.ends_with(&format!(".{base_domain}"))) {
                if db::save_cookie_pair(&db_g, &origin, &c.domain, &c.path, &c.name, &c.value, c.expires).is_ok() {
                    synced += 1;
                }
            }
        }
    }
    crate::wk_cookies::close_native_login_window(None);

    // Immediately re-probe source health
    let check = rpc_health_check(state, &json!({ "sourceUrl": source_url })).await?;
    Ok(json!({
        "syncedCookies": synced,
        "check": check["results"],
        "sources": check["sources"],
        "summary": check["summary"],
    }))
}

pub async fn rpc_search(state: &SipState, payload: &Value) -> Result<Value> {
    let query = payload.get("query").and_then(Value::as_str).unwrap_or("").trim();
    if query.is_empty() {
        return Ok(json!({ "groups": [], "searchedSources": 0, "errors": [] }));
    }
    let max_sources = payload.get("limit").and_then(Value::as_u64).unwrap_or(8) as usize;
    let sources: Vec<LegadoBookSource> = db::list_sources(&state.book_db.lock())?
        .into_iter()
        .filter(|r| r.enabled && r.health_tier != "muted" && r.health_tier != "verify")
        .take(max_sources)
        .filter_map(|r| r.parsed())
        .collect();

    let searched_count = sources.len();
    let existing_books: HashMap<String, String> = state
        .book_db
        .lock()
        .list_books()
        .unwrap_or_default()
        .into_iter()
        .map(|b| (norm_book_key(&b.title, &b.author), b.id))
        .collect();

    let mut groups: HashMap<String, AggregatedSearchGroup> = HashMap::new();
    let mut errors = Vec::new();
    let mut handles = Vec::new();

    for src in sources {
        let Some((url, opt)) = resolve_search_url_template(state, &src, query, 1) else {
            continue;
        };
        let Some(rule) = src.rule_search.clone() else {
            continue;
        };
        let q_owned = query.to_string();
        let src_clone = src.clone();
        let state_rt = state.rt.handle().clone();
        let book_db = Arc::clone(&state.book_db);
        // Fetch asynchronously using SipState reference
        let fetched = fetch_legado_url(
            state,
            &src.origin(),
            src.concurrent_rate.as_deref().unwrap_or(""),
            src.header.as_deref(),
            &url,
            &opt,
            ExecutionIntent::InteractiveUser,
        )
        .await;
        match fetched {
            Ok((html, final_url, ms)) => {
                let _ = db::update_source_health(&book_db.lock(), &src.book_source_url, true, Some(ms), false, "");
                let js_env = JsExecEnv {
                    rt_handle: state_rt,
                    state_ref: Some(Arc::clone(&book_db)),
                    source_origin: src.origin(),
                    source_url: src.book_source_url.clone(),
                    concurrent_rate: src.concurrent_rate.clone().unwrap_or_default(),
                    header_json: src.header.clone(),
                    intent: ExecutionIntent::InteractiveUser,
                };
                let parsed = tokio::task::spawn_blocking(move || {
                    parse_book_list_items(&src_clone, &rule, &html, &final_url, &q_owned, 1, ms, Some(&js_env))
                })
                .await
                .unwrap_or_default();
                handles.push(parsed);
            }
            Err(SourceError::NeedsVerification(m)) => {
                let _ = db::update_source_health(&book_db.lock(), &src.book_source_url, false, None, true, &m);
                errors.push(json!({ "source": src.book_source_name, "error": m, "needsVerify": true }));
            }
            Err(e) => {
                let _ = db::update_source_health(&book_db.lock(), &src.book_source_url, false, None, false, &e.to_string());
                errors.push(json!({ "source": src.book_source_name, "error": e.to_string() }));
            }
        }
    }

    for items in handles {
        for it in items {
            let k = norm_book_key(&it.name, &it.author);
            let entry = groups.entry(k.clone()).or_insert_with(|| AggregatedSearchGroup {
                key: k.clone(),
                title: it.name.clone(),
                author: it.author.clone(),
                cover_url: it.cover_url.clone(),
                intro: it.intro.clone(),
                kind: it.kind.clone(),
                last_chapter: it.last_chapter.clone(),
                word_count: it.word_count.clone(),
                best_latency_ms: it.latency_ms,
                in_library_book_id: existing_books.get(&k).cloned(),
                sources: Vec::new(),
            });
            if entry.cover_url.is_empty() && !it.cover_url.is_empty() {
                entry.cover_url = it.cover_url.clone();
            }
            if entry.intro.is_empty() && !it.intro.is_empty() {
                entry.intro = it.intro.clone();
            }
            if it.latency_ms < entry.best_latency_ms {
                entry.best_latency_ms = it.latency_ms;
            }
            if !entry.sources.iter().any(|s| s.source_url == it.source_url) {
                entry.sources.push(it);
            }
        }
    }

    let mut sorted: Vec<AggregatedSearchGroup> = groups.into_values().collect();
    sorted.sort_by(|a, b| {
        b.sources.len().cmp(&a.sources.len()).then(a.best_latency_ms.cmp(&b.best_latency_ms))
    });
    for g in &mut sorted {
        g.sources.sort_by_key(|s| s.latency_ms);
    }

    Ok(json!({
        "groups": sorted,
        "searchedSources": searched_count,
        "errors": errors,
    }))
}

fn has_nonempty_opt(v: &Option<String>) -> bool {
    v.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
}

fn effective_explore_rule(src: &LegadoBookSource) -> Option<schema::RuleBookList> {
    let explore = src.rule_explore.as_ref();
    let search = src.rule_search.as_ref();
    let explore_has_list = explore.map(|r| has_nonempty_opt(&r.book_list)).unwrap_or(false);
    if !explore_has_list {
        return search.cloned().filter(|r| has_nonempty_opt(&r.book_list));
    }
    let mut merged = explore.cloned().unwrap_or_default();
    if let Some(s) = search {
        macro_rules! fill {
            ($field:ident) => {
                if !has_nonempty_opt(&merged.$field) && has_nonempty_opt(&s.$field) {
                    merged.$field = s.$field.clone();
                }
            };
        }
        fill!(name);
        fill!(author);
        fill!(intro);
        fill!(kind);
        fill!(last_chapter);
        fill!(word_count);
        fill!(cover_url);
        fill!(book_url);
    }
    Some(merged)
}

pub fn rpc_explore_list(state: &SipState) -> Result<Value> {
    let sources = db::list_sources(&state.book_db.lock())?;
    let mut ranked: Vec<((u8, bool, i64, std::cmp::Reverse<i64>), Value)> = Vec::new();
    let mut hidden_verify_count = 0usize;
    let mut hidden_broken_count = 0usize;
    for r in sources {
        if !r.has_explore || !r.enabled {
            continue;
        }
        if r.health_tier == "verify" {
            hidden_verify_count += 1;
            continue;
        }
        if r.health_tier == "muted" || r.consecutive_failures > 0 {
            hidden_broken_count += 1;
            continue;
        }
        if r.health_tier != "fast" && r.health_tier != "stable" {
            hidden_broken_count += 1;
            continue;
        }
        let Some(src) = r.parsed() else {
            hidden_broken_count += 1;
            continue;
        };
        if effective_explore_rule(&src).is_none() {
            hidden_broken_count += 1;
            continue;
        }
        let cats = src
            .explore_url
            .as_deref()
            .map(parse_explore_url)
            .unwrap_or_default()
            .into_iter()
            .filter(|c| !c.is_section)
            .collect::<Vec<_>>();
        if cats.is_empty() {
            continue;
        }
        let tier_rank = match r.health_tier.as_str() {
            "fast" => 0u8,
            _ => 1u8,
        };
        let has_latency = r.avg_latency_ms.is_some();
        let latency_sort = r.avg_latency_ms.unwrap_or(i64::MAX);
        let sort_key = (
            tier_rank,
            !has_latency,
            latency_sort,
            std::cmp::Reverse((r.health_score * 100.0) as i64),
        );
        ranked.push((
            sort_key,
            json!({
                "sourceUrl": r.source_url,
                "name": r.name,
                "needsVerify": false,
                "healthTier": r.health_tier,
                "avgLatencyMs": r.avg_latency_ms,
                "categories": cats,
            }),
        ));
    }
    ranked.sort_by_key(|(k, _)| *k);
    let out: Vec<Value> = ranked.into_iter().map(|(_, v)| v).collect();
    Ok(json!({
        "sources": out,
        "hiddenVerifyCount": hidden_verify_count,
        "hiddenBrokenCount": hidden_broken_count,
    }))
}

pub async fn rpc_explore_books(state: &SipState, payload: &Value) -> Result<Value> {
    let source_url = payload.get("sourceUrl").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 sourceUrl"))?;
    let cat_url = payload.get("categoryUrl").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 categoryUrl"))?;
    let page = payload.get("page").and_then(Value::as_i64).unwrap_or(1).max(1);
    let row = db::get_source(&state.book_db.lock(), source_url)?.ok_or_else(|| anyhow!("书源不存在"))?;
    let src = row.parsed().ok_or_else(|| anyhow!("书源规则无效"))?;
    let rule = effective_explore_rule(&src).ok_or_else(|| anyhow!("该书源未配置发现规则"))?;

    let (u_tpl, opt) = parse_url_option(cat_url);
    let final_req_url = resolve_url(
        &src.book_source_url,
        &u_tpl.replace("{{page}}", &page.to_string()),
    );
    let (html, final_url, ms) = match fetch_legado_url(
        state,
        &src.origin(),
        src.concurrent_rate.as_deref().unwrap_or(""),
        src.header.as_deref(),
        &final_req_url,
        &opt,
        ExecutionIntent::InteractiveUser,
    )
    .await
    {
        Ok(res) => res,
        Err(e) => {
            let needs_verify = matches!(e, SourceError::NeedsVerification(_));
            let _ = db::update_source_health(
                &state.book_db.lock(),
                &src.book_source_url,
                false,
                None,
                needs_verify,
                &e.to_string(),
            );
            return Err(anyhow!("{e}"));
        }
    };
    let _ = db::update_source_health(&state.book_db.lock(), &src.book_source_url, true, Some(ms), false, "");
    let js_env = js_env_for(state, &src, ExecutionIntent::InteractiveUser);
    let src_clone = src.clone();
    let items = tokio::task::spawn_blocking(move || {
        parse_book_list_items(&src_clone, &rule, &html, &final_url, "", page, ms, Some(&js_env))
    })
    .await
    .unwrap_or_default();
    Ok(json!({ "books": items, "latencyMs": ms }))
}

// ── Book Info, TOC & Chapter Fetch ──────────────────────────────────────────

async fn fetch_book_toc(
    state: &SipState,
    src: &LegadoBookSource,
    book_url: &str,
    intent: ExecutionIntent,
) -> Result<(String, String, String, String, Vec<(String, String)>)> {
    let opt = schema::UrlOption {
        method: "GET".to_string(),
        ..Default::default()
    };
    let (info_html, final_info_url, ms) = fetch_legado_url(
        state,
        &src.origin(),
        src.concurrent_rate.as_deref().unwrap_or(""),
        src.header.as_deref(),
        book_url,
        &opt,
        intent,
    )
    .await
    .map_err(|e| anyhow!("{e}"))?;
    let _ = db::update_source_health(&state.book_db.lock(), &src.book_source_url, true, Some(ms), false, "");

    let js_env = js_env_for(state, src, intent);
    let src_c = src.clone();
    let info_html_c = info_html.clone();
    let final_info_c = final_info_url.clone();
    let (title, author, intro, cover, toc_url) = tokio::task::spawn_blocking(move || {
        let p = EvalPayload::from_source(&info_html_c);
        let mut ctx = EvalContext {
            base_url: final_info_c.clone(),
            book_origin: src_c.origin(),
            book_url: final_info_c.clone(),
            ..Default::default()
        };
        let info = src_c.rule_book_info.clone().unwrap_or_default();
        let info_payload = match info.init.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(init_r) => rule_engine::eval_rule_payload(&p, init_r, &mut ctx, Some(&js_env)),
            None => p.clone(),
        };
        let t = info.name.as_deref().map(|r| eval_rule_string(&info_payload, r, &mut ctx, Some(&js_env), false)).unwrap_or_default();
        let a = info.author.as_deref().map(|r| eval_rule_string(&info_payload, r, &mut ctx, Some(&js_env), false)).unwrap_or_default();
        let d = info.intro.as_deref().map(|r| eval_rule_string(&info_payload, r, &mut ctx, Some(&js_env), false)).unwrap_or_default();
        let cv = info.cover_url.as_deref().map(|r| eval_rule_string(&info_payload, r, &mut ctx, Some(&js_env), true)).unwrap_or_default();
        let tu = info.toc_url.as_deref().map(|r| eval_rule_string(&info_payload, r, &mut ctx, Some(&js_env), true)).unwrap_or_default();
        (t.trim().to_string(), a.trim().to_string(), d.trim().to_string(), cv.trim().to_string(), tu.trim().to_string())
    })
    .await?;

    let initial_toc_url = if toc_url.is_empty() {
        final_info_url.clone()
    } else {
        toc_url
    };

    let Some(toc_rule) = src.rule_toc.clone() else {
        return Err(anyhow!("书源未配置目录规则 ruleToc"));
    };

    let mut chapters: Vec<(String, String)> = Vec::new();
    let mut visited = HashSet::new();
    let mut next_url = Some(initial_toc_url.clone());

    for _ in 0..MAX_TOC_PAGES {
        let Some(cur_u) = next_url.take() else { break };
        if cur_u.is_empty() || !visited.insert(cur_u.clone()) {
            break;
        }
        let (clean_toc_u, toc_opt) = parse_url_option(&cur_u);
        let (toc_html, toc_final) = if clean_toc_u == final_info_url {
            (info_html.clone(), final_info_url.clone())
        } else {
            let (h, f, _) = fetch_legado_url(
                state,
                &src.origin(),
                src.concurrent_rate.as_deref().unwrap_or(""),
                src.header.as_deref(),
                &clean_toc_u,
                &toc_opt,
                intent,
            )
            .await
            .map_err(|e| anyhow!("{e}"))?;
            (h, f)
        };
        let src_c = src.clone();
        let rule_c = toc_rule.clone();
        let js_env2 = js_env_for(state, src, intent);
        let (page_chaps, next_opt) = tokio::task::spawn_blocking(move || {
            let p = EvalPayload::from_source(&toc_html);
            let mut ctx = EvalContext {
                base_url: toc_final.clone(),
                book_origin: src_c.origin(),
                book_url: toc_final,
                ..Default::default()
            };
            let list_r = rule_c.chapter_list.as_deref().unwrap_or("");
            let name_r = rule_c.chapter_name.as_deref().unwrap_or("text");
            let url_r = rule_c.chapter_url.as_deref().unwrap_or("href");
            let items = eval_rule_list(&p, list_r, &mut ctx, Some(&js_env2));
            let mut chs = Vec::new();
            for it in items {
                let cname = eval_rule_string(&it, name_r, &mut ctx, Some(&js_env2), false).trim().to_string();
                let curl = eval_rule_string(&it, url_r, &mut ctx, Some(&js_env2), true).trim().to_string();
                if !cname.is_empty() && !curl.is_empty() {
                    chs.push((cname, curl));
                }
            }
            let nxt = rule_c
                .next_toc_url
                .as_deref()
                .map(|r| eval_rule_string(&p, r, &mut ctx, Some(&js_env2), true))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            (chs, nxt)
        })
        .await?;
        chapters.extend(page_chaps);
        next_url = next_opt;
    }

    // Fallback: if following toc_url produced no chapters, check chapters embedded in the book info page itself
    if chapters.is_empty() && initial_toc_url != final_info_url {
        let src_c = src.clone();
        let rule_c = toc_rule.clone();
        let js_env_fb = js_env_for(state, src, intent);
        let info_html_fb = info_html.clone();
        let final_info_fb = final_info_url.clone();
        if let Ok(fb_chaps) = tokio::task::spawn_blocking(move || {
            let p = EvalPayload::from_source(&info_html_fb);
            let mut ctx = EvalContext {
                base_url: final_info_fb.clone(),
                book_origin: src_c.origin(),
                book_url: final_info_fb,
                ..Default::default()
            };
            let list_r = rule_c.chapter_list.as_deref().unwrap_or("");
            let name_r = rule_c.chapter_name.as_deref().unwrap_or("text");
            let url_r = rule_c.chapter_url.as_deref().unwrap_or("href");
            let mut chs = Vec::new();
            for it in eval_rule_list(&p, list_r, &mut ctx, Some(&js_env_fb)) {
                let cname = eval_rule_string(&it, name_r, &mut ctx, Some(&js_env_fb), false).trim().to_string();
                let curl = eval_rule_string(&it, url_r, &mut ctx, Some(&js_env_fb), true).trim().to_string();
                if !cname.is_empty() && !curl.is_empty() {
                    chs.push((cname, curl));
                }
            }
            chs
        })
        .await
        {
            chapters = fb_chaps;
        }
    }

    Ok((title, author, intro, if !cover.is_empty() { cover } else { String::new() }, chapters))
}

async fn download_and_save_book_cover(
    covers_dir: &std::path::Path,
    book_id: &str,
    cover_url: &str,
    source_origin: &str,
) -> Option<String> {
    let trimmed = cover_url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return None;
    }
    if net::validate_safe_url(trimmed).is_err() {
        return None;
    }
    let http = crate::http_client::client();
    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        http.get(trimmed)
            .header("Referer", format!("{}/", source_origin.trim_end_matches('/')))
            .header("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8")
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_ascii_lowercase();
    let ext = if mime.contains("png") {
        "png"
    } else if mime.contains("webp") {
        "webp"
    } else {
        "jpg"
    };
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() > 5 * 1024 * 1024 {
        return None;
    }
    crate::book_extract::save_extracted_cover(covers_dir, book_id, &bytes, ext)
}

pub async fn rpc_add_book(state: &SipState, payload: &Value) -> Result<Value> {
    let source_url = payload.get("sourceUrl").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 sourceUrl"))?;
    let book_url = payload.get("bookUrl").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 bookUrl"))?;
    let fallback_title = payload.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let fallback_author = payload.get("author").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let fallback_intro = payload.get("intro").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let fallback_cover = payload.get("coverUrl").and_then(Value::as_str).unwrap_or("").trim().to_string();

    let row = db::get_source(&state.book_db.lock(), source_url)?.ok_or_else(|| anyhow!("书源不存在"))?;
    let src = row.parsed().ok_or_else(|| anyhow!("书源规则无效"))?;

    let (t, a, d, cover, chapters) = fetch_book_toc(state, &src, book_url, ExecutionIntent::InteractiveUser).await?;
    if chapters.is_empty() {
        return Err(anyhow!("未解析到目录章节，请尝试其他书源"));
    }

    let final_title = if !t.is_empty() { t } else { fallback_title };
    let final_author = if !a.is_empty() { a } else { fallback_author };
    let final_intro = if !d.is_empty() { d } else { fallback_intro };
    let final_cover_url = if !cover.is_empty() { cover } else { fallback_cover };
    let book_id = format!("net:{}", &sha256_bytes(format!("{final_title}::{final_author}").as_bytes())[..16]);
    let now = chrono::Utc::now().timestamp_millis();
    let latest_title = chapters.last().map(|(ct, _)| ct.clone()).unwrap_or_default();
    let covers_dir = state.book_db.lock().covers_dir();
    let saved_cover_path = download_and_save_book_cover(&covers_dir, &book_id, &final_cover_url, &src.origin()).await;

    let item = BookItem {
        id: book_id.clone(),
        file_path: String::new(),
        file_name: format!("{final_title}.legado"),
        format: "legado".to_string(),
        file_size: 0,
        file_hash: String::new(),
        title: final_title,
        author: final_author,
        language: "zh-CN".to_string(),
        cover_path: saved_cover_path,
        status: "unread".to_string(),
        progress_fraction: 0.0,
        last_cfi: String::new(),
        last_page: 1,
        total_pages: chapters.len() as i64,
        current_chapter: chapters.first().map(|(ct, _)| ct.clone()).unwrap_or_default(),
        reading_seconds: 0,
        is_starter: false,
        starter_id: None,
        linked_only: false,
        source_tag: "book_source".to_string(),
        added_at: now,
        last_read_at: now,
        highlight_count: 0,
        description: final_intro,
        tags: "网络书源".to_string(),
        publisher: src.book_source_name.clone(),
        isbn: String::new(),
        rating: 0.0,
        audio_path: String::new(),
        sync_status: String::new(),
        remote_path: String::new(),
        meta_updated_at: now,
        serial_meta: None,
    };

    {
        let db_g = state.book_db.lock();
        db_g.conn().execute_batch("BEGIN IMMEDIATE")?;
        let write_res: Result<()> = (|| {
            db_g.upsert_book(&item)?;
            db_g.conn().execute(
                "INSERT INTO legado_books
                 (book_id, active_source_url, source_name, book_url, toc_url,
                  latest_chapter_title, total_chapters, cached_chapters, unread_new_chapters,
                  current_chapter_idx, purify_enabled, variable_json, alt_sources_json, last_checked_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,0,0,0,1,'{}','[]',?8)
                 ON CONFLICT(book_id) DO UPDATE SET
                   active_source_url=excluded.active_source_url,
                   source_name=excluded.source_name,
                   book_url=excluded.book_url,
                   latest_chapter_title=excluded.latest_chapter_title,
                   total_chapters=excluded.total_chapters,
                   last_checked_at=excluded.last_checked_at",
                params![
                    book_id,
                    src.book_source_url,
                    src.book_source_name,
                    book_url,
                    book_url,
                    latest_title,
                    chapters.len() as i64,
                    now
                ],
            )?;
            db_g.conn().execute("DELETE FROM legado_chapters WHERE book_id = ?1", params![book_id])?;
            let mut stmt = db_g.conn().prepare(
                "INSERT INTO legado_chapters (book_id, chapter_idx, title, norm_num, norm_title, chapter_url, body_html, body_text, word_count, cached_at)
                 VALUES (?1,?2,?3,?4,?5,?6,'','',0,0)",
            )?;
            for (idx, (cname, curl)) in chapters.iter().enumerate() {
                let (nnum, ntitle) = solidify::normalize_chapter_title(cname);
                stmt.execute(params![book_id, idx as i64, cname, nnum, ntitle, curl])?;
            }
            Ok(())
        })();
        match write_res {
            Ok(()) => {
                db_g.conn().execute_batch("COMMIT")?;
            }
            Err(e) => {
                let _ = db_g.conn().execute_batch("ROLLBACK");
                return Err(e);
            }
        }
    }

    Ok(json!({
        "bookId": book_id,
        "title": item.title,
        "chapterCount": chapters.len(),
    }))
}

/// Fetches, purifies, caches, and returns canonical XHTML for one chapter.
pub async fn fetch_and_render_chapter(
    state: &SipState,
    book_id: &str,
    chapter_idx: i64,
    force_refresh: bool,
    intent: ExecutionIntent,
) -> Result<(String, String)> {
    let (title, ch_url, cached_html, source_url, purify_enabled) = {
        let db_g = state.book_db.lock();
        let Some((t, u, h)) = db::get_chapter_body(&db_g, book_id, chapter_idx)? else {
            return Err(anyhow!("章节不存在：{chapter_idx}"));
        };
        let meta = db::get_serial_meta(&db_g, book_id).ok_or_else(|| anyhow!("非网络书源书籍"))?;
        (t, u, h, meta.active_source_url, meta.purify_enabled)
    };
    if !force_refresh && !cached_html.is_empty() {
        return Ok((title, cached_html));
    }

    let row = db::get_source(&state.book_db.lock(), &source_url)?
        .ok_or_else(|| anyhow!("原书源已被移除，请点击换源继续阅读"))?;
    let src = row.parsed().ok_or_else(|| anyhow!("书源规则无效"))?;
    let Some(rule_c) = src.rule_content.clone() else {
        return Err(anyhow!("书源未配置正文规则 ruleContent"));
    };

    let mut visited = HashSet::new();
    let mut next_url = Some(ch_url.clone());
    let mut html_parts = Vec::new();
    let next_ch_url = {
        let db_g = state.book_db.lock();
        db::get_chapter_body(&db_g, book_id, chapter_idx + 1)
            .ok()
            .flatten()
            .map(|(_, u, _)| u)
    };

    for _ in 0..MAX_CONTENT_PAGES {
        let Some(cur_u) = next_url.take() else { break };
        if cur_u.is_empty() || !visited.insert(cur_u.clone()) {
            break;
        }
        if next_ch_url.as_deref() == Some(cur_u.as_str()) {
            break;
        }
        let (clean_ch_url, ch_opt) = parse_url_option(&cur_u);
        let (page_html, final_u, ms) = fetch_legado_url(
            state,
            &src.origin(),
            src.concurrent_rate.as_deref().unwrap_or(""),
            src.header.as_deref(),
            &clean_ch_url,
            &ch_opt,
            intent,
        )
        .await
        .map_err(|e| anyhow!("{e}"))?;
        let _ = db::update_source_health(&state.book_db.lock(), &src.book_source_url, true, Some(ms), false, "");

        let src_c = src.clone();
        let rc = rule_c.clone();
        let js_env = js_env_for(state, &src, intent);
        let (chunk_html, nxt) = tokio::task::spawn_blocking(move || {
            let p = EvalPayload::from_source(&page_html);
            let mut ctx = EvalContext {
                base_url: final_u.clone(),
                book_origin: src_c.origin(),
                ..Default::default()
            };
            let body = rc
                .content
                .as_deref()
                .map(|r| eval_rule_html(&p, r, &mut ctx, Some(&js_env)))
                .unwrap_or_default();
            let n_url = rc
                .next_content_url
                .as_deref()
                .map(|r| eval_rule_string(&p, r, &mut ctx, Some(&js_env), true))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            (body, n_url)
        })
        .await?;
        if !chunk_html.trim().is_empty() {
            html_parts.push(chunk_html);
        }
        next_url = nxt;
    }

    let raw_combined = html_parts.join("\n");
    let custom_rules = {
        let db_g = state.book_db.lock();
        let mut r = db::list_purify_rules(&db_g, Some(&format!("source:{source_url}")))?;
        let r_book = db::list_purify_rules(&db_g, Some(&format!("book:{book_id}")))?;
        for rb in r_book {
            if !r.iter().any(|x| x.id == rb.id) {
                r.push(rb);
            }
        }
        r
    };

    let (paragraphs, plain_text) = solidify::purify_chapter_html(
        &raw_combined,
        rule_c.replace_regex.as_deref(),
        &custom_rules,
        purify_enabled,
    );
    let xhtml = solidify::render_canonical_chapter_xhtml(chapter_idx as usize, &title, &paragraphs);
    db::save_chapter_body(&state.book_db.lock(), book_id, chapter_idx, &xhtml, &plain_text)?;
    Ok((title, xhtml))
}

pub fn build_manifest_json(state: &SipState, book_id: &str) -> Result<Value> {
    let db_g = state.book_db.lock();
    let book = db_g.get_book(book_id)?.ok_or_else(|| anyhow!("书籍不存在"))?;
    let meta = db::get_serial_meta(&db_g, book_id).ok_or_else(|| anyhow!("非网络书源书籍"))?;
    let chapters = db::list_chapters_meta(&db_g, book_id)?;
    Ok(json!({
        "bookId": book.id,
        "title": book.title,
        "author": book.author,
        "sourceName": meta.source_name,
        "chapters": chapters.iter().map(|c| json!({
            "idx": c.chapter_idx,
            "title": c.title,
            "cached": c.cached,
        })).collect::<Vec<_>>(),
    }))
}

pub async fn rpc_check_updates(state: &SipState, payload: &Value) -> Result<Value> {
    let target_id = payload.get("bookId").and_then(Value::as_str).filter(|s| !s.is_empty());
    let books: Vec<(String, String, String, i64)> = {
        let db_g = state.book_db.lock();
        let mut stmt = db_g.conn().prepare(
            "SELECT book_id, active_source_url, book_url, total_chapters FROM legado_books",
        )?;
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .filter_map(Result::ok)
            .filter(|(id, _, _, _)| target_id.map(|t| t == id).unwrap_or(true))
            .collect()
    };

    let mut updated_books = 0usize;
    let mut new_total = 0i64;
    let now = chrono::Utc::now().timestamp_millis();

    for (book_id, src_url, book_url, old_total) in books {
        let Some(row) = db::get_source(&state.book_db.lock(), &src_url).ok().flatten() else {
            continue;
        };
        let Some(src) = row.parsed() else { continue };
        let Ok((_, _, _, _, chs)) = fetch_book_toc(state, &src, &book_url, ExecutionIntent::SilentSync).await else {
            continue;
        };
        let new_len = chs.len() as i64;
        let diff = (new_len - old_total).max(0);
        let latest = chs.last().map(|(t, _)| t.clone()).unwrap_or_default();
        let db_g = state.book_db.lock();
        if diff > 0 {
            let mut stmt = db_g.conn().prepare(
                "INSERT OR IGNORE INTO legado_chapters (book_id, chapter_idx, title, norm_num, norm_title, chapter_url, body_html, body_text, word_count, cached_at)
                 VALUES (?1,?2,?3,?4,?5,?6,'','',0,0)",
            )?;
            for (i, (cname, curl)) in chs.iter().enumerate().skip(old_total as usize) {
                let (nnum, ntitle) = solidify::normalize_chapter_title(cname);
                let _ = stmt.execute(params![book_id, i as i64, cname, nnum, ntitle, curl]);
            }
            updated_books += 1;
            new_total += diff;
        }
        let _ = db_g.conn().execute(
            "UPDATE legado_books
             SET latest_chapter_title = ?2, total_chapters = ?3,
                 unread_new_chapters = unread_new_chapters + ?4,
                 last_checked_at = ?5
             WHERE book_id = ?1",
            params![book_id, latest, new_len, diff, now],
        );
    }
    Ok(json!({ "updatedBooks": updated_books, "newChapters": new_total }))
}

pub async fn rpc_switch_candidates(state: &SipState, payload: &Value) -> Result<Value> {
    let book_id = payload.get("bookId").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 bookId"))?;
    let chapter_idx = payload.get("chapterIdx").and_then(Value::as_i64).unwrap_or(0);
    let (title, author, active_src, cur_ch_title) = {
        let db_g = state.book_db.lock();
        let book = db_g.get_book(book_id)?.ok_or_else(|| anyhow!("书籍不存在"))?;
        let meta = db::get_serial_meta(&db_g, book_id).ok_or_else(|| anyhow!("非网络书源书籍"))?;
        let ch_title = db::get_chapter_body(&db_g, book_id, chapter_idx)?
            .map(|(t, _, _)| t)
            .unwrap_or_default();
        (book.title, book.author, meta.active_source_url, ch_title)
    };

    let search = rpc_search(state, &json!({ "query": title, "limit": 6 })).await?;
    let target_key = norm_book_key(&title, &author);
    let mut candidates = Vec::new();
    if let Some(groups) = search.get("groups").and_then(Value::as_array) {
        for g in groups {
            let gk = g.get("key").and_then(Value::as_str).unwrap_or("");
            if gk != target_key && !g.get("title").and_then(Value::as_str).unwrap_or("").contains(&title) {
                continue;
            }
            if let Some(srcs) = g.get("sources").and_then(Value::as_array) {
                for s in srcs {
                    let surl = s.get("sourceUrl").and_then(Value::as_str).unwrap_or("");
                    candidates.push(json!({
                        "sourceUrl": surl,
                        "sourceName": s["sourceName"],
                        "bookUrl": s["bookUrl"],
                        "latencyMs": s["latencyMs"],
                        "lastChapter": s["lastChapter"],
                        "isActive": surl == active_src,
                        "targetChapterTitle": cur_ch_title,
                    }));
                }
            }
        }
    }
    Ok(json!({ "candidates": candidates }))
}

pub async fn rpc_switch_apply(state: &SipState, payload: &Value) -> Result<Value> {
    let book_id = payload.get("bookId").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 bookId"))?;
    let new_src_url = payload.get("sourceUrl").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 sourceUrl"))?;
    let new_book_url = payload.get("bookUrl").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 bookUrl"))?;
    let current_idx = payload.get("chapterIdx").and_then(Value::as_i64).unwrap_or(0).max(0) as usize;

    let old_title = db::get_chapter_body(&state.book_db.lock(), book_id, current_idx as i64)?
        .map(|(t, _, _)| t)
        .unwrap_or_default();

    let row = db::get_source(&state.book_db.lock(), new_src_url)?.ok_or_else(|| anyhow!("目标书源不存在"))?;
    let src = row.parsed().ok_or_else(|| anyhow!("书源规则无效"))?;
    let (_, _, _, _, chs) = fetch_book_toc(state, &src, new_book_url, ExecutionIntent::InteractiveUser).await?;
    if chs.is_empty() {
        return Err(anyhow!("目标书源目录为空"));
    }

    let titles: Vec<String> = chs.iter().map(|(t, _)| t.clone()).collect();
    let matched_idx = solidify::match_chapter_index(current_idx, &old_title, &titles).unwrap_or(0);
    let now = chrono::Utc::now().timestamp_millis();
    let latest = chs.last().map(|(t, _)| t.clone()).unwrap_or_default();

    {
        let db_g = state.book_db.lock();
        db_g.conn().execute(
            "UPDATE legado_books
             SET active_source_url = ?2, source_name = ?3, book_url = ?4,
                 latest_chapter_title = ?5, total_chapters = ?6, cached_chapters = 0,
                 current_chapter_idx = ?7, last_checked_at = ?8
             WHERE book_id = ?1",
            params![book_id, src.book_source_url, src.book_source_name, new_book_url, latest, chs.len() as i64, matched_idx as i64, now],
        )?;
        db_g.conn().execute("DELETE FROM legado_chapters WHERE book_id = ?1", params![book_id])?;
        let mut stmt = db_g.conn().prepare(
            "INSERT INTO legado_chapters (book_id, chapter_idx, title, norm_num, norm_title, chapter_url, body_html, body_text, word_count, cached_at)
             VALUES (?1,?2,?3,?4,?5,?6,'','',0,0)",
        )?;
        for (i, (cname, curl)) in chs.iter().enumerate() {
            let (nnum, ntitle) = solidify::normalize_chapter_title(cname);
            stmt.execute(params![book_id, i as i64, cname, nnum, ntitle, curl])?;
        }
    }

    let (matched_title, _) = fetch_and_render_chapter(state, book_id, matched_idx as i64, true, ExecutionIntent::InteractiveUser).await?;
    Ok(json!({
        "matchedIdx": matched_idx,
        "matchedTitle": matched_title,
        "sourceName": src.book_source_name,
        "totalChapters": chs.len(),
    }))
}

pub async fn rpc_cache_chapters(state: &SipState, payload: &Value) -> Result<Value> {
    let book_id = payload.get("bookId").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 bookId"))?;
    let start = payload.get("startIdx").and_then(Value::as_i64).unwrap_or(0).max(0);
    let count = payload.get("count").and_then(Value::as_i64).unwrap_or(50).clamp(1, 500);
    let metas = db::list_chapters_meta(&state.book_db.lock(), book_id)?;
    let mut cached_now = 0usize;
    let mut failed = 0usize;
    for m in metas.into_iter().filter(|m| m.chapter_idx >= start && !m.cached).take(count as usize) {
        match fetch_and_render_chapter(state, book_id, m.chapter_idx, false, ExecutionIntent::BackgroundPrefetch).await {
            Ok(_) => cached_now += 1,
            Err(_) => {
                failed += 1;
                if failed >= 3 {
                    break;
                }
            }
        }
    }
    let meta = db::get_serial_meta(&state.book_db.lock(), book_id);
    Ok(json!({
        "cachedAdded": cached_now,
        "failed": failed,
        "serialMeta": meta,
    }))
}

pub async fn rpc_solidify_epub(state: &SipState, payload: &Value) -> Result<Value> {
    let book_id = payload.get("bookId").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 bookId"))?;
    let only_cached = payload.get("onlyCached").and_then(Value::as_bool).unwrap_or(true);
    let (book, metas) = {
        let db_g = state.book_db.lock();
        let b = db_g.get_book(book_id)?.ok_or_else(|| anyhow!("书籍不存在"))?;
        let m = db::list_chapters_meta(&db_g, book_id)?;
        (b, m)
    };
    if metas.is_empty() {
        return Err(anyhow!("本书尚无章节目录"));
    }

    let mut chapters_out = Vec::new();
    for m in metas {
        let html = if m.cached {
            db::get_chapter_body(&state.book_db.lock(), book_id, m.chapter_idx)?
                .map(|(_, _, h)| h)
                .unwrap_or_default()
        } else if !only_cached {
            fetch_and_render_chapter(state, book_id, m.chapter_idx, false, ExecutionIntent::BackgroundPrefetch)
                .await
                .map(|(_, h)| h)
                .unwrap_or_else(|_| solidify::render_canonical_chapter_xhtml(m.chapter_idx as usize, &m.title, &["（本章暂未抓取成功）".to_string()]))
        } else {
            // Keep canonical spine slot so CFI offsets stay 100% intact even for partial solidifications
            solidify::render_canonical_chapter_xhtml(m.chapter_idx as usize, &m.title, &["（尚未离线缓存）".to_string()])
        };
        chapters_out.push((m.title, html));
    }

    let bytes = solidify::build_zero_offset_epub_bytes(&book.title, &book.author, &chapters_out, None, "image/png")?;
    let hash = sha256_bytes(&bytes);
    let safe_title: String = book
        .title
        .chars()
        .filter(|c| !['/', '\\', ':', '*', '?', '"', '<', '>', '|'].contains(c))
        .collect();
    let dir = state.book_db.lock().books_dir();
    std::fs::create_dir_all(&dir)?;
    let out_path = dir.join(format!("{}-{}.epub", if safe_title.is_empty() { "book" } else { safe_title.trim() }, &hash[..8]));
    std::fs::write(&out_path, &bytes)?;

    let out_str = out_path.to_string_lossy().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    {
        let db_g = state.book_db.lock();
        // In-place upgrade preserving `books.id` so every highlight/bookmark/CFI remains intact!
        db_g.conn().execute(
            "UPDATE books SET format = 'epub', file_path = ?2, file_name = ?3, file_size = ?4, file_hash = ?5, meta_updated_at = ?6 WHERE id = ?1",
            params![
                book_id,
                out_str,
                format!("{}.epub", safe_title.trim()),
                bytes.len() as i64,
                hash,
                now
            ],
        )?;
        db_g.mark_sync_dirty();
    }
    Ok(json!({
        "bookId": book_id,
        "epubPath": out_str,
        "fileSize": bytes.len(),
        "chapterCount": chapters_out.len(),
    }))
}

pub fn rpc_purify_list(state: &SipState, payload: &Value) -> Result<Value> {
    let scope = payload.get("scope").and_then(Value::as_str);
    let rules = db::list_purify_rules(&state.book_db.lock(), scope)?;
    Ok(json!({ "rules": rules }))
}

pub fn rpc_purify_add(state: &SipState, payload: &Value) -> Result<Value> {
    let scope = payload.get("scope").and_then(Value::as_str).unwrap_or("global");
    let pattern = payload.get("pattern").and_then(Value::as_str).unwrap_or("").trim();
    if pattern.is_empty() {
        return Err(anyhow!("净化关键词不能为空"));
    }
    let name = payload.get("name").and_then(Value::as_str).unwrap_or(pattern);
    let replacement = payload.get("replacement").and_then(Value::as_str).unwrap_or("");
    let is_regex = payload.get("isRegex").and_then(Value::as_bool).unwrap_or(false);
    let rule = db::add_purify_rule(&state.book_db.lock(), scope, name, pattern, replacement, is_regex)?;

    // Invalidate cached chapters in affected book so immediate reload reflects rule
    if let Some(bid) = payload.get("bookId").and_then(Value::as_str) {
        if let Some(ch_idx) = payload.get("chapterIdx").and_then(Value::as_i64) {
            let _ = state.book_db.lock().conn().execute(
                "UPDATE legado_chapters SET body_html = '', body_text = '' WHERE book_id = ?1 AND chapter_idx = ?2",
                params![bid, ch_idx],
            );
        }
    }
    Ok(json!({ "rule": rule }))
}

pub fn rpc_purify_delete(state: &SipState, payload: &Value) -> Result<Value> {
    let id = payload.get("id").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 id"))?;
    db::delete_purify_rule(&state.book_db.lock(), id)?;
    Ok(json!({ "deleted": id }))
}

/// Strictly searches only SQLite-cached chapters (never triggers network crawl storm!).
pub fn rpc_search_cached(state: &SipState, payload: &Value) -> Result<Value> {
    let book_id = payload.get("bookId").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 bookId"))?;
    let q = payload.get("query").and_then(Value::as_str).unwrap_or("").trim();
    if q.is_empty() {
        return Ok(json!({ "hits": [], "cachedChapters": 0, "totalChapters": 0 }));
    }
    let db_g = state.book_db.lock();
    let meta = db::get_serial_meta(&db_g, book_id);
    let q_low = q.to_lowercase();
    let mut stmt = db_g.conn().prepare(
        "SELECT chapter_idx, title, body_text FROM legado_chapters WHERE book_id = ?1 AND body_text != '' ORDER BY chapter_idx ASC",
    )?;
    let mut hits = Vec::new();
    let rows = stmt.query_map(params![book_id], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
    })?;
    for (idx, title, body) in rows.filter_map(Result::ok) {
        let lower = body.to_lowercase();
        if let Some(pos) = lower.find(&q_low) {
            let start = pos.saturating_sub(24);
            let s_idx = body.char_indices().find(|(i, _)| *i >= start).map(|(i, _)| i).unwrap_or(0);
            let end = (pos + q.len() + 48).min(body.len());
            let e_idx = body.char_indices().rev().find(|(i, _)| *i <= end).map(|(i, c)| i + c.len_utf8()).unwrap_or(body.len());
            let excerpt = body[s_idx..e_idx].replace('\n', " ");
            hits.push(json!({
                "cfi": format!("epubcfi(/6/{}!/4/2)", 2 * (idx + 1)),
                "page": idx + 1,
                "chapter": title,
                "excerpt": excerpt,
            }));
            if hits.len() >= 40 {
                break;
            }
        }
    }
    Ok(json!({
        "hits": hits,
        "cachedChapters": meta.as_ref().map(|m| m.cached_chapters).unwrap_or(0),
        "totalChapters": meta.as_ref().map(|m| m.total_chapters).unwrap_or(0),
    }))
}

/// Spoiler-safe AI companion context builder: strictly truncates `chapter_idx <= max_chapter_idx`.
pub fn rpc_recap_context(state: &SipState, payload: &Value) -> Result<Value> {
    let book_id = payload.get("bookId").and_then(Value::as_str).ok_or_else(|| anyhow!("缺少 bookId"))?;
    let max_idx = payload.get("chapterIdx").and_then(Value::as_i64).unwrap_or(0).max(0);
    let mode = payload.get("mode").and_then(Value::as_str).unwrap_or("recap");
    let db_g = state.book_db.lock();
    let book = db_g.get_book(book_id)?.ok_or_else(|| anyhow!("书籍不存在"))?;
    let mut stmt = db_g.conn().prepare(
        "SELECT chapter_idx, title, body_text FROM legado_chapters
         WHERE book_id = ?1 AND chapter_idx <= ?2 AND body_text != ''
         ORDER BY chapter_idx DESC LIMIT 6",
    )?;
    let mut chapters: Vec<(i64, String, String)> = stmt
        .query_map(params![book_id, max_idx], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .filter_map(Result::ok)
        .collect();
    chapters.reverse();

    let mut context_text = String::new();
    let mut budget = 14_000usize;
    for (_, title, body) in &chapters {
        if budget == 0 {
            break;
        }
        let slice_len = body.len().min(budget);
        let safe_end = body
            .char_indices()
            .take_while(|(i, _)| *i <= slice_len)
            .last()
            .map(|(i, c)| i + c.len_utf8())
            .unwrap_or(0);
        context_text.push_str(&format!("\n### {title}\n{}\n", &body[..safe_end]));
        budget = budget.saturating_sub(safe_end);
    }

    let prompt = if mode == "characters" {
        format!(
            "请严格基于《{}》截至第 {} 章的以下正文（严禁剧透任何后文剧情！），整理出场核心人物与势力谱：姓名、当前身份/阵营、关系与最近动向。",
            book.title,
            max_idx + 1
        )
    } else {
        format!(
            "请严格基于《{}》截至第 {} 章的以下正文（严禁剧透任何后文剧情！），用简明条理生成「前情提要」：最近主线进展、关键线索与未解伏笔。",
            book.title,
            max_idx + 1
        )
    };
    Ok(json!({
        "horizonChapter": max_idx + 1,
        "includedChapters": chapters.len(),
        "prompt": prompt,
        "contextText": context_text,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_xiu2_style_sources_and_explore_formats() {
        let raw = r#"[
          {
            "bookSourceName": "速读谷",
            "bookSourceUrl": "https://www.sudugu.co",
            "enabled": true,
            "exploreUrl": "最近更新::/top/lastupdate/{{page}}.html\n玄幻小说::/fenlei/1/{{page}}/",
            "searchUrl": "/search/,{\"method\":\"POST\",\"charset\":\"gbk\",\"body\":\"key={{key}}\"}",
            "ruleSearch": {
              "bookList": "class.bookbox",
              "name": "tag.a.0@text",
              "author": "class.author.0@text##作者：",
              "bookUrl": "tag.a.0@href"
            }
          }
        ]"#;
        let (list, skipped) = parse_sources_json(raw).unwrap();
        assert_eq!(skipped, 0);
        assert_eq!(list.len(), 1);
        let cats = parse_explore_url(list[0].explore_url.as_deref().unwrap());
        assert_eq!(cats.len(), 2);
        assert_eq!(cats[0].title, "最近更新");
        let (u, opt) = parse_url_option(list[0].search_url.as_deref().unwrap());
        assert_eq!(u, "/search/");
        assert_eq!(opt.method, "POST");
        assert_eq!(opt.charset.as_deref(), Some("gbk"));
    }

    #[test]
    fn rule_engine_supports_default_xpath_and_json_bare_fields() {
        let html = r#"<html><body>
          <div class="bookbox"><a href="/book/123.html">诡秘之主</a><span class="author">作者：爱潜水的乌贼</span></div>
          <div class="prenext"><span><a href="/book/123/2.html">下一页</a></span></div>
        </body></html>"#;
        let p = EvalPayload::from_source(html);
        let mut ctx = EvalContext {
            base_url: "https://www.sudugu.co/".to_string(),
            ..Default::default()
        };
        let items = eval_rule_list(&p, "class.bookbox", &mut ctx, None);
        assert_eq!(items.len(), 1);
        assert_eq!(eval_rule_string(&items[0], "tag.a.0@text", &mut ctx, None, false), "诡秘之主");
        assert_eq!(eval_rule_string(&items[0], "class.author.0@text##作者：", &mut ctx, None, false), "爱潜水的乌贼");
        assert_eq!(eval_rule_string(&items[0], "tag.a.0@href", &mut ctx, None, true), "https://www.sudugu.co/book/123.html");
        assert_eq!(
            eval_rule_string(&p, "//div[@class='prenext']/span/a[text()='下一页']/@href", &mut ctx, None, true),
            "https://www.sudugu.co/book/123/2.html"
        );

        let json_str = r#"{"data":[{"bookName":"道诡异仙","author":"狐尾的笔"}]}"#;
        let jp = EvalPayload::from_source(json_str);
        let jitems = eval_rule_list(&jp, "$.data[*]", &mut ctx, None);
        assert_eq!(jitems.len(), 1);
        assert_eq!(eval_rule_string(&jitems[0], "bookName", &mut ctx, None, false), "道诡异仙");
    }

    #[test]
    fn blocks_ssrf_and_encodes_gbk_queries() {
        assert!(net::validate_safe_url("http://127.0.0.1:8765/").is_err());
        assert!(net::validate_safe_url("http://169.254.169.254/latest/meta-data/").is_err());
        assert!(net::validate_safe_url("http://192.168.1.10/").is_err());
        assert!(net::validate_safe_url("http://localhost:8080/").is_err());
        assert!(net::validate_safe_url("https://www.sudugu.co/").is_ok());

        let gbk = encode_query_with_charset("诡秘", Some("gbk"));
        assert!(!gbk.is_empty() && gbk.contains('%'));
        assert_ne!(gbk, encode_query_with_charset("诡秘", Some("utf-8")));
    }

    #[test]
    fn chapter_matching_and_zero_offset_epub_spine() {
        let (num, norm) = solidify::normalize_chapter_title("第一百二十六章 灰雾之上的回声（精校）");
        assert_eq!(num, Some(126));
        assert!(norm.contains("灰雾之上的回声"));

        let cands = vec![
            "124 旧日手记".to_string(),
            "125 灵摆占卜".to_string(),
            "126 灰雾之上的回声".to_string(),
        ];
        assert_eq!(solidify::match_chapter_index(1, "第一百二十六章 灰雾之上的回声", &cands), Some(2));

        let ch0 = solidify::render_canonical_chapter_xhtml(0, "第一章 绯红", &["窗外洒下绯红月光。".to_string()]);
        let epub = solidify::build_zero_offset_epub_bytes("诡秘之主", "爱潜水的乌贼", &[("第一章 绯红".to_string(), ch0)], None, "image/png").unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(epub)).unwrap();
        let mut opf = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("OEBPS/content.opf").unwrap(), &mut opf).unwrap();
        assert!(opf.contains("<spine>\n    <itemref idref=\"ch-0\"/>"));
    }

    #[test]
    fn purify_strips_watermarks_and_applies_custom_rules() {
        let raw = "<p>正经内容第一段。</p><p>天才一秒记住本站地址：www.demo.com，最快更新！</p><p>定制广告句</p>";
        let rules = vec![db::PurifyRuleRow {
            id: "1".into(),
            scope: "global".into(),
            name: "test".into(),
            pattern: "定制广告句".into(),
            replacement: "".into(),
            is_regex: false,
            enabled: true,
            created_at: 0,
        }];
        let (ps, _) = solidify::purify_chapter_html(raw, None, &rules, true);
        assert_eq!(ps, vec!["正经内容第一段。".to_string()]);
    }

    #[test]
    fn explore_rule_falls_back_when_empty_object() {
        let raw = r#"{
          "bookSourceUrl": "https://example.com",
          "bookSourceName": "得奇示例",
          "ruleExplore": {},
          "ruleSearch": {
            "bookList": "class.item",
            "name": "tag.a.0@text",
            "bookUrl": "tag.a.0@href"
          }
        }"#;
        let (parsed, _) = parse_sources_json(raw).unwrap();
        let eff = effective_explore_rule(&parsed[0]).expect("should fall back to ruleSearch");
        assert_eq!(eff.book_list.as_deref(), Some("class.item"));
        assert_eq!(eff.name.as_deref(), Some("tag.a.0@text"));
    }

    #[test]
    fn rule_engine_supports_shorthand_slices_own_text_and_attrs() {
        let html = r#"<html><body>
          <div class="box">
            <a href="/book/1.html" onclick="go('/book/99.html')">书名一</a>
            <img data-lazy="/covers/1.jpg" alt="封面"/>
            <p>直属文字<span>子标签文字</span></p>
            <p>第二段作者</p>
            <div class="tags"><span>玄幻</span><span>连载</span><span>爽文</span></div>
          </div>
          <table id="tbl"><tbody>
            <tr><td>表头</td></tr>
            <tr><td>第一本</td></tr>
            <tr><td>第二本</td></tr>
          </tbody></table>
        </body></html>"#;
        let p = EvalPayload::from_source(html);
        let mut ctx = EvalContext {
            base_url: "https://www.sudugu.cc/".to_string(),
            ..Default::default()
        };
        let box_items = eval_rule_list(&p, "class.box", &mut ctx, None);
        assert_eq!(box_items.len(), 1);
        let item = &box_items[0];
        assert_eq!(eval_rule_string(item, "a.0@href", &mut ctx, None, true), "https://www.sudugu.cc/book/1.html");
        assert_eq!(eval_rule_string(item, "p.1@text", &mut ctx, None, false), "第二段作者");
        assert_eq!(eval_rule_string(item, "p.0@ownText", &mut ctx, None, false), "直属文字");
        assert_eq!(eval_rule_string(item, "class.tags@tag.span[0:1]@text", &mut ctx, None, false), "玄幻\n连载");
        assert_eq!(eval_rule_string(item, "img@data-lazy", &mut ctx, None, true), "https://www.sudugu.cc/covers/1.jpg");
        assert_eq!(eval_rule_string(item, "a.0@onclick", &mut ctx, None, false), "go('/book/99.html')");
        let a_el = eval_rule_list(item, "a.0", &mut ctx, None);
        assert_eq!(eval_rule_string(&a_el[0], "@onclick", &mut ctx, None, false), "go('/book/99.html')");
        let rows = eval_rule_list(&p, "#tbl@tbody@tr!0", &mut ctx, None);
        assert_eq!(rows.len(), 2);
        assert_eq!(eval_rule_string(&rows[0], "td.0@text", &mut ctx, None, false), "第一本");
    }

    #[test]
    fn parses_sudugu_explore_html_snippet() {
        let html = r#"<html><body>
          <div class="item">
            <div class="image"><a href="/123/"><img src="/c.jpg" alt="道诡异仙"/></a></div>
            <div class="itemtxt">
              <h3><a href="/123/">道诡异仙</a></h3>
              <p>作者：狐尾的笔</p>
              <p>诡异的世界里，李火旺分不清哪边才是真实。</p>
            </div>
          </div>
        </body></html>"#;
        let src: LegadoBookSource = serde_json::from_str(r#"{
          "bookSourceUrl": "https://www.sudugu.cc",
          "bookSourceName": "速读谷",
          "ruleExplore": {
            "bookList": "class.item",
            "name": "tag.img@alt",
            "author": "class.itemtxt@p.0@text##作者：",
            "coverUrl": "tag.img@src",
            "intro": "class.itemtxt@p.1@text",
            "bookUrl": "tag.a.0@href"
          }
        }"#).unwrap();
        let rule = effective_explore_rule(&src).unwrap();
        let books = parse_book_list_items(&src, &rule, html, "https://www.sudugu.cc/", "", 1, 120, None);
        assert_eq!(books.len(), 1);
        assert_eq!(books[0].name, "道诡异仙");
        assert_eq!(books[0].author, "狐尾的笔");
        assert_eq!(books[0].book_url, "https://www.sudugu.cc/123/");
        assert_eq!(books[0].cover_url, "https://www.sudugu.cc/c.jpg");
        assert!(books[0].intro.contains("李火旺"));
    }

    #[test]
    fn evaluates_kuwo_json_template_and_init_rules() {
        let search_json = r#"{"data":[{"book_id":"4791144003250203","title":"纵天神帝","author_name":"仙禽","cover_url":"https://openbookcover.yuewen.com/c.jpg"}]}"#;
        let src: LegadoBookSource = serde_json::from_str(r#"{
          "bookSourceUrl": "http://appi.kuwo.cn",
          "bookSourceName": "酷我小说",
          "ruleSearch": {
            "bookList": "$.data",
            "name": "$.title",
            "author": "$.author_name",
            "coverUrl": "$.cover_url",
            "bookUrl": "/novels/api/book/{{$.book_id}}"
          },
          "ruleBookInfo": {
            "init": "$.data",
            "name": "$.title",
            "tocUrl": "/novels/api/book/{{$.book_id}}/chapters?paging=0"
          }
        }"#).unwrap();
        let books = parse_book_list_items(&src, src.rule_search.as_ref().unwrap(), search_json, "http://appi.kuwo.cn/novels/api/book/search", "神", 1, 100, None);
        assert_eq!(books.len(), 1);
        assert_eq!(books[0].name, "纵天神帝");
        assert_eq!(books[0].book_url, "http://appi.kuwo.cn/novels/api/book/4791144003250203");

        let info_json = r#"{"data":{"book_id":"4791144003250203","title":"纵天神帝"}}"#;
        let p = EvalPayload::from_source(info_json);
        let mut ctx = EvalContext {
            base_url: "http://appi.kuwo.cn/novels/api/book/4791144003250203".to_string(),
            ..Default::default()
        };
        let init_p = rule_engine::eval_rule_payload(&p, "$.data", &mut ctx, None);
        assert_eq!(eval_rule_string(&init_p, "$.title", &mut ctx, None, false), "纵天神帝");
        assert_eq!(
            eval_rule_string(&init_p, "/novels/api/book/{{$.book_id}}/chapters?paging=0", &mut ctx, None, true),
            "http://appi.kuwo.cn/novels/api/book/4791144003250203/chapters?paging=0"
        );
    }

    #[test]
    fn evaluates_yueyou_onclick_js_without_encoding_intermediate_spaces() {
        let html = r#"<html><body>
          <div class="v-list-item flex" onclick="newWebView('/b/226013.html', '', '')">
            <div class="v-title">乡村神医</div>
            <img src="https://cdn.p.yueyouxs.com/wap/226013/a.jpg"/>
          </div>
        </body></html>"#;
        let src: LegadoBookSource = serde_json::from_str(r#"{
          "bookSourceUrl": "http://m.suixkan.com",
          "bookSourceName": "阅友小说",
          "ruleSearch": {
            "bookList": ".v-list-item",
            "name": ".v-title@text",
            "coverUrl": "img@src",
            "bookUrl": "@onclick@js:result.match(/\\('(.*?)', '', ''\\)/)[1]"
          }
        }"#).unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        let js_env = JsExecEnv {
            rt_handle: rt.handle().clone(),
            state_ref: None,
            source_origin: "http://m.suixkan.com".to_string(),
            source_url: "http://m.suixkan.com".to_string(),
            concurrent_rate: String::new(),
            header_json: None,
            intent: ExecutionIntent::InteractiveUser,
        };
        let books = parse_book_list_items(&src, src.rule_search.as_ref().unwrap(), html, "http://m.suixkan.com/s/1.html", "神医", 1, 180, Some(&js_env));
        assert_eq!(books.len(), 1);
        assert_eq!(books[0].book_url, "http://m.suixkan.com/b/226013.html");
        assert_eq!(books[0].cover_url, "https://cdn.p.yueyouxs.com/wap/226013/a.jpg");
    }
}
