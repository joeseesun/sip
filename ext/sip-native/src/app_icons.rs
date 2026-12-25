//! [INPUT]: 本地收藏、有效划线、播放时间和 kv_settings。
//! [OUTPUT]: 恢复图标、检查图鉴进度、验证并保存选择。
//! [POS]: 仅桌面 IPC 调用。启动不扫描历史，图鉴加载时结算。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::{episode_query, state::SipState};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

const KEY: &str = "desktop_icon_v1";
const DEFAULT: &str = "orange";
const GOALS: [(&str, i64); 3] = [("apricot", 3), ("porcelain", 5), ("straw", 600)];

#[derive(Default, Serialize, Deserialize, PartialEq, Clone)]
#[serde(default)]
struct Collection {
    selected: String,
    earned: Vec<String>,
}

impl Collection {
    fn owns(&self, id: &str) -> bool {
        match id {
            DEFAULT | "classic" => true,
            "blocks" => GOALS.iter().all(|&(key, _)| self.owns(key)),
            _ => GOALS.iter().any(|&(key, _)| key == id) && self.earned.iter().any(|s| s == id),
        }
    }
}

// 各库分别取数，不交叉持锁。节目时长只计 listens，避免重复累计心跳。
fn counts(state: &SipState) -> Result<[i64; 3]> {
    let (episodes, seconds) = {
        let db = state.subcast.db.lock();
        let seconds: f64 = db.query_row(
            "SELECT coalesce(sum(seconds),0) FROM listens WHERE seconds>0",
            [],
            |r| r.get(0),
        )?;
        (episode_query::favorite_count(&db)?, seconds as i64)
    };
    let db = state.rss_read();
    let marks = db.conn().query_row(
        "SELECT count(*) FROM highlights WHERE deleted_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    Ok([episodes + db.bookmark_count()?, marks, seconds])
}

#[derive(Serialize)]
struct Entry {
    id: &'static str,
    value: i64,
    goal: i64,
    unlocked: bool,
}

#[derive(Serialize)]
struct Shelf {
    selected: String,
    items: Vec<Entry>,
    newly: Vec<String>,
}

fn update(state: &SipState, refresh: bool, choice: Option<&str>) -> Result<Shelf> {
    let progress = if refresh { counts(state)? } else { [0; 3] };
    let db = state.rss_db.lock();
    let mut saved: Collection = db
        .get_kv(KEY)
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default();
    if !saved.owns(&saved.selected) {
        saved.selected = DEFAULT.into();
    }
    let before = saved.clone();
    let mut newly = vec![];
    let mut items = vec![];
    for ((id, goal), value) in GOALS.into_iter().zip(progress) {
        if value >= goal && !saved.owns(id) {
            saved.earned.push(id.into());
            newly.push(id.into());
        }
        let unlocked = saved.owns(id);
        items.push(Entry {
            id,
            value: if unlocked { goal } else { value },
            goal,
            unlocked,
        });
    }
    let complete = saved.owns("blocks");
    if complete && !before.owns("blocks") {
        newly.push("blocks".into());
    }
    items.push(Entry {
        id: "blocks",
        value: items.iter().filter(|e| e.unlocked).count() as i64,
        goal: GOALS.len() as i64,
        unlocked: complete,
    });
    if let Some(id) = choice {
        ensure!(saved.owns(id), "icon unavailable");
        saved.selected = id.into();
    }
    if saved != before {
        db.set_kv(KEY, &serde_json::to_string(&saved)?)?;
    }
    if !refresh || choice.is_some() {
        apply_dock(&saved.selected);
    }
    Ok(Shelf {
        selected: saved.selected,
        items,
        newly,
    })
}

#[cfg(all(target_os = "macos", not(test)))]
fn apply_dock(id: &str) {
    unsafe extern "C" {
        fn sip_set_dock_icon(bytes: *const u8, len: usize);
    }
    let bytes: &[u8] = match id {
        "classic" => include_bytes!("../../../assets/app-icons/classic.png"),
        "apricot" => include_bytes!("../../../assets/app-icons/apricot.png"),
        "porcelain" => include_bytes!("../../../assets/app-icons/porcelain.png"),
        "straw" => include_bytes!("../../../assets/app-icons/straw.png"),
        "blocks" => include_bytes!("../../../assets/app-icons/blocks.png"),
        _ => &[],
    };
    // 数据是静态编译的 PNG。空缓冲区恢复应用包图标。
    unsafe { sip_set_dock_icon(bytes.as_ptr(), bytes.len()) };
}
#[cfg(any(not(target_os = "macos"), test))]
fn apply_dock(_: &str) {}

pub(crate) fn dispatch(route: &str, body: &str) -> Result<String> {
    let state = SipState::global()?;
    let result = match route {
        "/app-icons/restore" => update(&state, false, None)?,
        "/app-icons/collection" => update(&state, true, None)?,
        "/app-icons/select" => {
            #[derive(Deserialize)]
            struct Pick {
                id: String,
            }
            let pick: Pick = serde_json::from_str(body)?;
            update(&state, true, Some(&pick.id))?
        }
        _ => anyhow::bail!("unknown icon route"),
    };
    Ok(serde_json::to_string(&result)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn collection_rewards_history_and_keeps_earned_icons() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let state = crate::test_state::make_test_state(dir.path());
        assert_eq!(update(&state, false, None)?.selected, DEFAULT);
        assert_eq!(update(&state, true, Some("classic"))?.selected, "classic");
        for id in ["straw", "blocks", "apricot", "porcelain", "unknown"] {
            assert!(update(&state, true, Some(id)).is_err());
        }
        {
            let db = state.rss_db.lock();
            db.conn().execute_batch("INSERT INTO articles(id,source_id,origin,title) VALUES ('a','s','rss','a'),('b','s','rss','b'),('c','s','rss','c');
            INSERT INTO bookmarks(article_id,saved_at) VALUES ('a',1),('b',1),('missing',1);
            INSERT INTO highlights(id,source_kind,created_at,deleted_at) VALUES ('1','article',1,NULL),('2','article',1,NULL),('3','article',1,NULL),('4','article',1,NULL),('5','article',1,2);")?;
        }
        state.subcast.db.lock().execute_batch("INSERT INTO listens(day,hour,episode_id,show_id,seconds) VALUES ('2026-10-03',8,'a','b',599.9)")?;
        let s = update(&state, true, None)?;
        assert_eq!(
            s.items.iter().map(|e| e.value).collect::<Vec<_>>(),
            [2, 4, 599, 0]
        );
        assert!(s.newly.is_empty());
        state.rss_db.lock().conn().execute_batch("INSERT INTO bookmarks(article_id,saved_at) VALUES ('c',1); UPDATE highlights SET deleted_at=NULL;")?;
        let s = update(&state, true, Some("apricot"))?;
        assert_eq!(s.newly, ["apricot", "porcelain"]);
        assert_eq!(s.items[3].value, 2);
        assert!(update(&state, true, Some("blocks")).is_err());
        state
            .subcast
            .db
            .lock()
            .execute_batch("UPDATE listens SET seconds=600")?;
        let s = update(&state, true, Some("blocks"))?;
        assert_eq!(s.newly, ["straw", "blocks"]);
        state
            .rss_db
            .lock()
            .conn()
            .execute_batch("DELETE FROM bookmarks;DELETE FROM highlights;")?;
        state
            .subcast
            .db
            .lock()
            .execute_batch("DELETE FROM listens")?;
        assert_eq!(update(&state, false, None)?.selected, "blocks");
        let s = update(&state, true, None)?;
        assert!(s.items.iter().all(|e| e.unlocked));
        assert!(s.newly.is_empty());
        assert_eq!(update(&state, true, Some(DEFAULT))?.selected, DEFAULT);
        Ok(())
    }
}
