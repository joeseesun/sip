/**
 * [INPUT]: depends on crate::state::SipState, crate::{youtube, bilibili, ted}, subcast_core::{db, feeds, qiaomu, model}
 * [OUTPUT]: exports unified show_history_status (with optional source limit_kind), load_more_show_history, start_load_all_show_history, cancel_show_history across YouTube, Bilibili, TED, Podcast RSS, Apple Podcasts, Qiaomu, and Xiaoyuzhou
 * [POS]: Unified multi-platform remote history pagination & background backfill dispatcher in ext/sip-native
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::state::SipState;
use crate::{bilibili, ted, youtube};
use anyhow::{Result, anyhow};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use subcast_core::{db, feeds, model::Episode, model::Show, qiaomu};

const RSS_HISTORY_BLOB_KIND: &str = "rss-history-state";
const APPLE_HISTORY_BLOB_KIND: &str = "apple-history-state";
const QIAOMU_HISTORY_BLOB_KIND: &str = "qiaomu-history-state";
const XYZ_HISTORY_BLOB_KIND: &str = "xyz-history-state";
const FULL_LIST_CACHE_TTL: Duration = Duration::from_secs(300);
const SHOW_HISTORY_MAX_TOTAL: usize = 10_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PagedHistoryState {
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    exhausted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    limit_kind: Option<String>,
}

static FULL_LIST_CACHE: Lazy<Mutex<HashMap<String, (Instant, Vec<Episode>, Option<String>)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static CANCEL_TOKENS: Lazy<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn blob_kind_for(show: &Show) -> Option<&'static str> {
    match show.kind.as_str() {
        "podcast" if show.feed_url.contains("podcasts.apple.com/") => Some(APPLE_HISTORY_BLOB_KIND),
        "podcast" => Some(RSS_HISTORY_BLOB_KIND),
        "qiaomu" => Some(QIAOMU_HISTORY_BLOB_KIND),
        "xiaoyuzhou" => Some(XYZ_HISTORY_BLOB_KIND),
        _ => None,
    }
}

fn load_paged_state(state: &SipState, show_id: &str, kind: &str) -> PagedHistoryState {
    db::get_blob(&state.subcast.db.lock(), show_id, kind)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_paged_state(state: &SipState, show_id: &str, kind: &str, hs: &PagedHistoryState) {
    if let Ok(raw) = serde_json::to_string(hs) {
        let _ = db::set_blob(&state.subcast.db.lock(), show_id, kind, &raw);
    }
}

fn get_cached_full_list(show_id: &str) -> Option<(Vec<Episode>, Option<String>)> {
    let mut cache = FULL_LIST_CACHE.lock();
    if let Some((at, eps, limit_kind)) = cache.get(show_id) {
        if at.elapsed() < FULL_LIST_CACHE_TTL {
            return Some((eps.clone(), limit_kind.clone()));
        }
        cache.remove(show_id);
    }
    None
}

fn put_cached_full_list(show_id: &str, eps: Vec<Episode>, limit_kind: Option<String>) {
    let mut cache = FULL_LIST_CACHE.lock();
    cache.retain(|_, (at, _, _)| at.elapsed() < FULL_LIST_CACHE_TTL);
    if cache.len() >= 12 {
        if let Some(oldest_key) = cache
            .iter()
            .min_by_key(|(_, (at, _, _))| *at)
            .map(|(k, _)| k.clone())
        {
            cache.remove(&oldest_key);
        }
    }
    cache.insert(show_id.to_string(), (Instant::now(), eps, limit_kind));
}

/// Returns `(can_load_remote_history, remote_history_exhausted, total_episodes, limit_kind)` for any show.
pub fn show_history_status(state: &SipState, show_id: &str) -> (bool, bool, i64, Option<String>) {
    let (show_opt, total) = {
        let conn = state.subcast.db.lock();
        let show = db::get_show(&conn, show_id).ok().flatten();
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM episodes WHERE show_id=?1",
                [show_id],
                |r| r.get(0),
            )
            .unwrap_or(0);
        (show, total)
    };
    let Some(show) = show_opt else {
        return (false, false, total, None);
    };
    if youtube::is_youtube_history_show(&show) {
        let (can, ex, yt_total) = youtube::show_history_status(state, show_id);
        return (can, ex, yt_total, None);
    }
    if show.kind == "bilibili" {
        let (can, ex) = bilibili::history_status(state, show_id);
        return (can, ex, total, None);
    }
    if show.kind == "ted" {
        let (can, ex) = ted::history_status(state, show_id, &show);
        return (can, ex, total, None);
    }
    if let Some(bk) = blob_kind_for(&show) {
        let hs = load_paged_state(state, show_id, bk);
        return (true, hs.exhausted, total, hs.limit_kind);
    }
    (false, false, total, None)
}

fn persist_next_slice(
    state: &SipState,
    show_id: &str,
    blob_kind: &str,
    engine: &str,
    full_list: &[Episode],
    complete: bool,
    limit_kind: Option<&str>,
    count: usize,
) -> Result<Value> {
    let existing_ids: HashSet<String> = db::list_show_episode_ids(&state.subcast.db.lock(), show_id)
        .unwrap_or_default()
        .into_iter()
        .collect();
    let existing_total = existing_ids.len();
    let mut unseen: Vec<Episode> = full_list
        .iter()
        .filter(|ep| !existing_ids.contains(&ep.id))
        .cloned()
        .collect();
    unseen.sort_by(|a, b| b.published.unwrap_or(0).cmp(&a.published.unwrap_or(0)));
    let step = count.clamp(20, 100);
    let take_n = step.min(unseen.len());
    let batch: Vec<Episode> = unseen.into_iter().take(take_n).collect();
    let remaining = full_list
        .iter()
        .filter(|ep| !existing_ids.contains(&ep.id))
        .count()
        .saturating_sub(take_n);
    let added = batch.len();
    if added > 0 {
        for mut ep in batch {
            ep.show_id = show_id.to_string();
            db::upsert_episodes(&mut state.subcast.db.lock(), std::slice::from_ref(&ep))?;
        }
    }
    if !complete && added == 0 {
        return Err(anyhow!("暂时连不上 Apple 播客目录，更早的节目没有取到，请检查网络后重试"));
    }
    let exhausted = complete && remaining == 0;
    let stored_limit = limit_kind.map(str::to_string);
    save_paged_state(
        state,
        show_id,
        blob_kind,
        &PagedHistoryState {
            cursor: None,
            exhausted,
            limit_kind: stored_limit.clone(),
        },
    );
    Ok(json!({
        "added": added,
        "total": existing_total + added,
        "hasMore": !exhausted,
        "exhausted": exhausted,
        "engine": engine,
        "limitKind": stored_limit,
    }))
}

async fn load_more_qiaomu_rss(state: &SipState, show: &Show, rss_id: &str, count: usize) -> Result<Value> {
    let existing_ids: HashSet<String> = db::list_show_episode_ids(&state.subcast.db.lock(), &show.id)
        .unwrap_or_default()
        .into_iter()
        .collect();
    let existing_total = existing_ids.len();
    let mut hs = load_paged_state(state, &show.id, QIAOMU_HISTORY_BLOB_KIND);
    if hs.exhausted {
        return Ok(json!({
            "added": 0,
            "total": existing_total,
            "hasMore": false,
            "exhausted": true,
            "engine": "qiaomu-rss",
        }));
    }

    let target = count.clamp(20, 100);
    let mut seen = existing_ids;
    let mut collected = Vec::new();
    for _ in 0..3 {
        let (eps, next_cursor, has_more) =
            qiaomu::rss_channel_page(rss_id, hs.cursor.as_deref(), target).await?;
        for mut ep in eps {
            ep.show_id = show.id.clone();
            if seen.insert(ep.id.clone()) {
                collected.push(ep);
            }
        }
        hs.cursor = next_cursor;
        hs.exhausted = !has_more || hs.cursor.is_none();
        if hs.exhausted || collected.len() >= target {
            break;
        }
    }

    let added = collected.len();
    if added > 0 {
        db::upsert_episodes(&mut state.subcast.db.lock(), &collected)?;
    }
    save_paged_state(state, &show.id, QIAOMU_HISTORY_BLOB_KIND, &hs);
    Ok(json!({
        "added": added,
        "total": existing_total + added,
        "hasMore": !hs.exhausted,
        "exhausted": hs.exhausted,
        "engine": "qiaomu-rss",
    }))
}

pub async fn load_more_show_history(state: &SipState, show_id: &str, count: usize) -> Result<Value> {
    let show = db::get_show(&state.subcast.db.lock(), show_id)?
        .ok_or_else(|| anyhow!("节目不存在"))?;
    if youtube::is_youtube_history_show(&show) {
        return youtube::load_more_show_history(state, show_id, count).await;
    }
    if show.kind == "bilibili" {
        return bilibili::load_more_uploader_history(state, &show, count).await;
    }
    if show.kind == "ted" {
        return ted::load_more_latest_history(state, &show, count).await;
    }
    match show.kind.as_str() {
        "podcast" if show.feed_url.contains("podcasts.apple.com/") => {
            let (full, limit_kind) = match get_cached_full_list(show_id) {
                Some(entry) => entry,
                None => {
                    let (_, mut eps, lk) = feeds::apple_podcast_all_history(&show.feed_url).await?;
                    for ep in &mut eps {
                        ep.show_id = show_id.to_string();
                    }
                    let lk = lk.map(str::to_string);
                    put_cached_full_list(show_id, eps.clone(), lk.clone());
                    (eps, lk)
                }
            };
            persist_next_slice(
                state,
                show_id,
                APPLE_HISTORY_BLOB_KIND,
                "apple-podcast",
                &full,
                true,
                limit_kind.as_deref(),
                count,
            )
        }
        "podcast" => {
            let (full, limit_kind) = match get_cached_full_list(show_id) {
                Some(entry) => entry,
                None => {
                    let xml = feeds::fetch_feed_text(&show.feed_url).await?;
                    let (_, mut eps) = feeds::parse_feed_limit(&xml, &show.feed_url, usize::MAX)?;
                    for ep in &mut eps {
                        ep.show_id = show_id.to_string();
                    }
                    let lk = Some("rss_feed".to_string());
                    put_cached_full_list(show_id, eps.clone(), lk.clone());
                    (eps, lk)
                }
            };
            persist_next_slice(
                state,
                show_id,
                RSS_HISTORY_BLOB_KIND,
                "rss",
                &full,
                true,
                limit_kind.as_deref(),
                count,
            )
        }
        "qiaomu" => {
            if let Some(rss_id) = qiaomu::rss_source_id(&show.feed_url) {
                return load_more_qiaomu_rss(state, &show, &rss_id, count).await;
            }
            let site_id = qiaomu::site_id(&show.feed_url)
                .ok_or_else(|| anyhow!("不是有效的精读频道"))?;
            let (full, _) = match get_cached_full_list(show_id) {
                Some(entry) => entry,
                None => {
                    let (_, mut eps) = qiaomu::channel_all_episodes(&site_id).await?;
                    for ep in &mut eps {
                        ep.show_id = show_id.to_string();
                    }
                    put_cached_full_list(show_id, eps.clone(), None);
                    (eps, None)
                }
            };
            persist_next_slice(state, show_id, QIAOMU_HISTORY_BLOB_KIND, "qiaomu", &full, true, None, count)
        }
        "xiaoyuzhou" => {
            let (full, complete, limit_kind) = match get_cached_full_list(show_id) {
                Some((eps, lk)) => (eps, true, lk),
                None => {
                    let (_, mut eps, complete, lk) = feeds::xiaoyuzhou_all_history(&show.feed_url).await?;
                    for ep in &mut eps {
                        ep.show_id = show_id.to_string();
                    }
                    let lk = lk.map(str::to_string);
                    if complete {
                        put_cached_full_list(show_id, eps.clone(), lk.clone());
                    }
                    (eps, complete, lk)
                }
            };
            persist_next_slice(
                state,
                show_id,
                XYZ_HISTORY_BLOB_KIND,
                "xiaoyuzhou",
                &full,
                complete,
                limit_kind.as_deref(),
                count,
            )
        }
        _ => Err(anyhow!("当前订阅暂不支持加载更多历史内容")),
    }
}

pub fn cancel_show_history(show_id: &str) -> bool {
    let mut cancelled = youtube::cancel_show_history(show_id);
    if let Some(flag) = CANCEL_TOKENS.lock().get(show_id) {
        flag.store(true, Ordering::SeqCst);
        cancelled = true;
    }
    cancelled
}

pub fn start_load_all_show_history(state: Arc<SipState>, show_id: String) -> Result<Value> {
    let show = db::get_show(&state.subcast.db.lock(), &show_id)?
        .ok_or_else(|| anyhow!("节目不存在"))?;
    let (can_load, _, _, _) = show_history_status(&state, &show_id);
    if !can_load {
        return Err(anyhow!("当前订阅暂不支持拉取全部历史内容"));
    }
    let task_id = format!("show-history:{show_id}");
    let cancel = {
        let mut map = CANCEL_TOKENS.lock();
        if map.contains_key(&show_id) {
            return Ok(json!({ "started": false, "taskId": task_id, "alreadyRunning": true }));
        }
        let flag = Arc::new(AtomicBool::new(false));
        map.insert(show_id.clone(), Arc::clone(&flag));
        flag
    };

    let show_title = show.title.clone();
    state.update_task(
        &task_id,
        "show-history",
        "fetching",
        0.05,
        format!("正在拉取「{show_title}」全部历史内容…"),
        false,
        None,
    );

    let state_clone = Arc::clone(&state);
    let task_id_return = task_id.clone();
    state.rt.spawn(async move {
        let mut total_added = 0usize;
        let mut last_total = 0usize;
        let mut err_msg: Option<String> = None;
        let mut empty_batches = 0usize;

        loop {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            match load_more_show_history(&state_clone, &show_id, 50).await {
                Ok(res) => {
                    let added = res["added"].as_u64().unwrap_or(0) as usize;
                    let total = res["total"].as_u64().unwrap_or(0) as usize;
                    let exhausted = res["exhausted"].as_bool().unwrap_or(false);
                    total_added += added;
                    last_total = total;
                    if added == 0 {
                        empty_batches += 1;
                    } else {
                        empty_batches = 0;
                    }
                    let progress =
                        ((total as f64) / (SHOW_HISTORY_MAX_TOTAL as f64).min(500.0)).clamp(0.1, 0.95);
                    state_clone.update_task(
                        &task_id,
                        "show-history",
                        "fetching",
                        progress,
                        format!("已拉取「{show_title}」{total} 集（本次新增 {total_added} 集）"),
                        false,
                        None,
                    );
                    if exhausted || total >= SHOW_HISTORY_MAX_TOTAL || empty_batches >= 2 {
                        break;
                    }
                }
                Err(e) => {
                    err_msg = Some(e.to_string());
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        let cancelled = cancel.load(Ordering::SeqCst);
        CANCEL_TOKENS.lock().remove(&show_id);

        if let Some(err) = err_msg {
            state_clone.update_task(
                &task_id,
                "show-history",
                "error",
                1.0,
                format!("「{show_title}」历史拉取中断：{err}"),
                true,
                Some(err),
            );
        } else if cancelled {
            state_clone.update_task(
                &task_id,
                "show-history",
                "stopped",
                1.0,
                format!("已停止拉取「{show_title}」（当前共 {last_total} 集，新增 {total_added} 集）"),
                true,
                None,
            );
        } else {
            state_clone.update_task(
                &task_id,
                "show-history",
                "done",
                1.0,
                format!("已完成「{show_title}」历史拉取（共 {last_total} 集，新增 {total_added} 集）"),
                true,
                None,
            );
        }
    });

    Ok(json!({ "started": true, "taskId": task_id_return, "alreadyRunning": false }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_state::make_test_state;

    #[test]
    fn show_history_status_covers_all_platforms() {
        let dir = tempfile::tempdir().unwrap();
        let state = make_test_state(dir.path());
        let shows = vec![
            Show {
                id: "s-yt".into(),
                kind: "youtube".into(),
                title: "YT".into(),
                feed_url: "https://www.youtube.com/feeds/videos.xml?channel_id=UCFM_yidCCCOoLsFlPMNKOug".into(),
                ..Default::default()
            },
            Show {
                id: "s-bili".into(),
                kind: "bilibili".into(),
                title: "Bili".into(),
                feed_url: "https://space.bilibili.com/508452265".into(),
                ..Default::default()
            },
            Show {
                id: "s-ted-latest".into(),
                kind: "ted".into(),
                title: "TED Latest".into(),
                feed_url: "https://www.ted.com/talks".into(),
                ..Default::default()
            },
            Show {
                id: "s-ted-topic".into(),
                kind: "ted".into(),
                title: "TED Topic".into(),
                feed_url: "https://www.ted.com/topics/ai".into(),
                ..Default::default()
            },
            Show {
                id: "s-rss".into(),
                kind: "podcast".into(),
                title: "RSS".into(),
                feed_url: "https://example.com/feed.xml".into(),
                ..Default::default()
            },
            Show {
                id: "s-apple".into(),
                kind: "podcast".into(),
                title: "Apple".into(),
                feed_url: "https://podcasts.apple.com/cn/podcast/id123456".into(),
                ..Default::default()
            },
            Show {
                id: "s-qm".into(),
                kind: "qiaomu".into(),
                title: "Qiaomu".into(),
                feed_url: "https://lex.qiaomu.ai/".into(),
                ..Default::default()
            },
            Show {
                id: "s-xyz".into(),
                kind: "xiaoyuzhou".into(),
                title: "XYZ".into(),
                feed_url: "https://www.xiaoyuzhoufm.com/podcast/626b46ea9cbbf0451cf5a962".into(),
                ..Default::default()
            },
            Show {
                id: "single".into(),
                kind: "single".into(),
                title: "Single".into(),
                feed_url: String::new(),
                ..Default::default()
            },
        ];
        {
            let conn = state.subcast.db.lock();
            for s in &shows {
                db::upsert_show(&conn, s).unwrap();
            }
        }
        assert!(show_history_status(&state, "s-yt").0);
        assert!(show_history_status(&state, "s-bili").0);
        assert!(show_history_status(&state, "s-ted-latest").0);
        assert!(!show_history_status(&state, "s-ted-topic").0);
        assert!(show_history_status(&state, "s-rss").0);
        assert!(show_history_status(&state, "s-apple").0);
        assert!(show_history_status(&state, "s-qm").0);
        assert!(show_history_status(&state, "s-xyz").0);
        assert!(!show_history_status(&state, "single").0);
    }

    #[test]
    fn persist_next_slice_steps_until_exhausted() {
        let dir = tempfile::tempdir().unwrap();
        let state = make_test_state(dir.path());
        let show = Show {
            id: "s-paged".into(),
            kind: "podcast".into(),
            title: "Paged RSS".into(),
            feed_url: "https://example.com/paged.xml".into(),
            ..Default::default()
        };
        let full: Vec<Episode> = (0..85)
            .map(|i| Episode {
                id: format!("ep-{i:03}"),
                show_id: show.id.clone(),
                guid: format!("g-{i:03}"),
                title: format!("Episode {i}"),
                published: Some(1_000_000 - i as i64 * 1_000),
                ..Default::default()
            })
            .collect();
        {
            let mut conn = state.subcast.db.lock();
            db::upsert_show(&conn, &show).unwrap();
            db::upsert_episodes(&mut conn, &full[..20]).unwrap();
        }

        let r1 = persist_next_slice(&state, &show.id, RSS_HISTORY_BLOB_KIND, "rss", &full, true, Some("rss_feed"), 50).unwrap();
        assert_eq!(r1["added"], 50);
        assert_eq!(r1["total"], 70);
        assert_eq!(r1["exhausted"], false);
        assert_eq!(r1["limitKind"], "rss_feed");
        assert_eq!(show_history_status(&state, &show.id).1, false);
        assert_eq!(show_history_status(&state, &show.id).3.as_deref(), Some("rss_feed"));

        let r2 = persist_next_slice(&state, &show.id, RSS_HISTORY_BLOB_KIND, "rss", &full, true, Some("rss_feed"), 50).unwrap();
        assert_eq!(r2["added"], 15);
        assert_eq!(r2["total"], 85);
        assert_eq!(r2["exhausted"], true);
        assert_eq!(r2["limitKind"], "rss_feed");
        assert_eq!(show_history_status(&state, &show.id).1, true);
        assert_eq!(show_history_status(&state, &show.id).3.as_deref(), Some("rss_feed"));
    }

    #[test]
    fn apple_and_xyz_limit_kinds_persist() {
        let dir = tempfile::tempdir().unwrap();
        let state = make_test_state(dir.path());
        let apple_show = Show {
            id: "s-apple-limit".into(),
            kind: "podcast".into(),
            title: "Apple Limit".into(),
            feed_url: "https://podcasts.apple.com/cn/podcast/id999".into(),
            ..Default::default()
        };
        let xyz_show = Show {
            id: "s-xyz-limit".into(),
            kind: "xiaoyuzhou".into(),
            title: "XYZ Web Only".into(),
            feed_url: "https://www.xiaoyuzhoufm.com/podcast/626b46ea9cbbf0451cf5a962".into(),
            ..Default::default()
        };
        {
            let conn = state.subcast.db.lock();
            db::upsert_show(&conn, &apple_show).unwrap();
            db::upsert_show(&conn, &xyz_show).unwrap();
        }
        let res_apple = persist_next_slice(
            &state,
            &apple_show.id,
            APPLE_HISTORY_BLOB_KIND,
            "apple-podcast",
            &[],
            true,
            Some("apple_directory_200"),
            50,
        )
        .unwrap();
        assert_eq!(res_apple["limitKind"], "apple_directory_200");
        assert_eq!(show_history_status(&state, &apple_show.id).3.as_deref(), Some("apple_directory_200"));

        let res_xyz = persist_next_slice(
            &state,
            &xyz_show.id,
            XYZ_HISTORY_BLOB_KIND,
            "xiaoyuzhou",
            &[],
            true,
            Some("xiaoyuzhou_web_only"),
            50,
        )
        .unwrap();
        assert_eq!(res_xyz["limitKind"], "xiaoyuzhou_web_only");
        assert_eq!(show_history_status(&state, &xyz_show.id).3.as_deref(), Some("xiaoyuzhou_web_only"));
    }

    #[test]
    fn incomplete_xiaoyuzhou_history_can_be_retried() {
        let dir = tempfile::tempdir().unwrap();
        let state = make_test_state(dir.path());
        let show = Show {
            id: "s-xyz-partial".into(),
            kind: "xiaoyuzhou".into(),
            title: "XYZ".into(),
            feed_url: "https://www.xiaoyuzhoufm.com/podcast/626b46ea9cbbf0451cf5a962".into(),
            ..Default::default()
        };
        let full: Vec<Episode> = (0..60)
            .map(|i| Episode {
                id: format!("ep-{i:03}"),
                show_id: show.id.clone(),
                guid: format!("g-{i:03}"),
                title: format!("Episode {i}"),
                published: Some(1_000_000 - i as i64 * 1_000),
                ..Default::default()
            })
            .collect();
        {
            let mut conn = state.subcast.db.lock();
            db::upsert_show(&conn, &show).unwrap();
            db::upsert_episodes(&mut conn, &full[..15]).unwrap();
        }
        let load = |list: &[Episode], complete, limit_kind| {
            persist_next_slice(&state, &show.id, XYZ_HISTORY_BLOB_KIND, "xiaoyuzhou", list, complete, limit_kind, 50)
        };

        // 网页的新单集照常入库，不算拉完。
        let partial = load(&full[..20], false, None).unwrap();
        assert_eq!(partial["added"], 5);
        assert_eq!(partial["exhausted"], false);
        // 没有新内容时报错，仍可重试。
        assert!(load(&full[..20], false, None).is_err());
        assert!(!show_history_status(&state, &show.id).1);

        let complete = load(&full, true, Some("xiaoyuzhou_apple_200")).unwrap();
        assert_eq!(complete["added"], 40);
        assert_eq!(complete["exhausted"], true);
        assert!(show_history_status(&state, &show.id).1);
        assert_eq!(show_history_status(&state, &show.id).3.as_deref(), Some("xiaoyuzhou_apple_200"));
    }
}
