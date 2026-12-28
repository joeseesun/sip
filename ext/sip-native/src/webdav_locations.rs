//! [INPUT]: 本机 WebDavConfig、独立密码槽和只读目录查询。
//! [OUTPUT]: 列出已保存位置，按标识验证、切换或移除。保留旧版隐藏位置。
//! [POS]: 仅在用户确认后改变当前目录。目录间不继承授权与游标。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;
use anyhow::ensure;

const INDEX: &str = "webdav_locations";
type Profiles = std::collections::BTreeMap<String, WebDavConfig>;
pub(super) fn id(c: &WebDavConfig) -> String {
    let fields = if c.mode == "folder" {
        if c.local_folder.is_empty() {
            return String::new();
        }
        json!(["folder", c.local_folder])
    } else {
        if c.url.is_empty() || c.username.is_empty() {
            return String::new();
        }
        json!(["webdav", c.url, c.username, c.remote_dir])
    };
    sha256_bytes(fields.to_string().as_bytes())
}
fn key(c: &WebDavConfig) -> String {
    format!("sync.location.{}", id(c))
}
pub(crate) fn password(state: &SipState, c: &WebDavConfig) -> String {
    if c.mode == "folder" || id(c).is_empty() {
        return String::new();
    }
    let keys = state.local_keys.lock();
    keys.get(&key(c))
        .or_else(|| {
            if c.scoped_password {
                None
            } else {
                keys.get(WEBDAV_PASSWORD_KEY)
            }
        })
        .cloned()
        .unwrap_or_default()
}
fn profiles(state: &SipState, c: &WebDavConfig) -> Result<Profiles> {
    let mut entries: Profiles = state
        .book_db
        .lock()
        .get_kv(INDEX)
        .map(|s| serde_json::from_str(&s))
        .transpose()?
        .unwrap_or_default();
    for mode in ["folder", "webdav"] {
        let mut entry = c.clone();
        entry.mode = mode.into();
        let k = id(&entry);
        if k.is_empty() {
            continue;
        }
        if mode != c.mode {
            entry.last_sync_at = 0;
            entry.receive_only = false;
            if entries.contains_key(&k) {
                continue;
            }
        }
        if mode == "folder" {
            entry.url.clear();
            entry.username.clear()
        } else {
            entry.local_folder.clear();
            entry.local_folder_label.clear()
        }
        entries.insert(k, entry);
    }
    Ok(entries)
}
pub(super) fn list(state: &SipState, c: &WebDavConfig) -> Result<Value> {
    let current = id(c);
    let mut items = Vec::new();
    for (k, entry) in profiles(state, c)? {
        let folder = entry.mode == "folder";
        let username = entry.username.trim();
        let account = if folder {
            String::new()
        } else {
            format!(
                "{}•••{}",
                username.chars().next().unwrap_or('•'),
                username
                    .find('@')
                    .map(|i| &username[i..])
                    .unwrap_or_default()
            )
        };
        let provider = if folder {
            entry.local_folder_label.clone()
        } else {
            entry
                .url
                .split("://")
                .last()
                .unwrap_or_default()
                .split('/')
                .next()
                .unwrap_or_default()
                .to_owned()
        };
        items.push(json!({"id":k,"current":k==current,"provider":provider,"account":account,"folder":folder,
            "path":if folder {entry.local_folder}else{entry.remote_dir},"lastSyncAt":entry.last_sync_at}));
    }
    Ok(json!(items))
}
fn commit(state: &SipState, entries: &Profiles, active: &WebDavConfig) -> Result<()> {
    let db = state.book_db.lock();
    let tx = db.conn().unchecked_transaction()?;
    db.set_kv(INDEX, &serde_json::to_string(entries)?)?;
    save_config(&db, active)?;
    tx.commit()?;
    Ok(())
}
fn remember(state: &SipState, c: &mut WebDavConfig, supplied: &str) -> Result<()> {
    if c.mode != "webdav" || id(c).is_empty() {
        return Ok(());
    }
    if c.scoped_password && supplied.is_empty() {
        return Ok(());
    }
    let pw = if supplied.is_empty() {
        password(state, c)
    } else {
        supplied.to_owned()
    };
    if !pw.is_empty() && (!c.scoped_password || !supplied.is_empty()) {
        state.set_local_api_key(&key(c), &pw)?;
        c.scoped_password = true;
    }
    Ok(())
}
pub(super) fn save(
    state: &SipState,
    prev: &WebDavConfig,
    next: &mut WebDavConfig,
    pw: &str,
) -> Result<()> {
    let mut entries = profiles(state, prev)?;
    for item in entries.values_mut() {
        remember(state, item, "")?
    }
    if next.mode == "folder" {
        next.url.clear();
        next.username.clear();
    } else {
        next.local_folder.clear();
        next.local_folder_label.clear();
        let reuse = if next.url == prev.url
            && next.username == prev.username
            && prev.mode == "webdav"
            && id(next) != id(prev)
            && pw.is_empty()
        {
            password(state, prev)
        } else {
            pw.to_string()
        };
        if id(next) != id(prev) {
            next.scoped_password = true
        }
        remember(state, next, &reuse)?;
    }
    entries.remove(&id(next));
    commit(state, &entries, next)?;
    if state.local_keys.lock().contains_key(WEBDAV_PASSWORD_KEY) {
        state.set_local_api_key(WEBDAV_PASSWORD_KEY, "")?
    }
    Ok(())
}
pub(super) fn reset(state: &SipState) -> Result<()> {
    state.book_db.lock().set_kv(WEBDAV_SYNC_MARKS_KEY, "{}")?;
    app_sync::clear_app_sync_marks(state);
    crate::sync_v2::reset_marks(state)
}
pub(super) fn remove(state: &SipState, k: &str) -> Result<()> {
    let mut cfg = load_config(&state.book_db.lock());
    let mut entries = profiles(state, &cfg)?;
    let item = entries.remove(k).ok_or_else(|| anyhow!("同步位置已改变"))?;
    if k == id(&cfg) {
        reset(state)?;
        cfg = WebDavConfig::default()
    } else if item.mode != cfg.mode {
        if item.mode == "folder" {
            cfg.local_folder.clear();
            cfg.local_folder_label.clear()
        } else {
            cfg.url.clear();
            cfg.username.clear()
        }
    }
    for entry in entries.values_mut() {
        remember(state, entry, "")?
    }
    if let Some(active) = entries.remove(&id(&cfg)) {
        cfg = active
    }
    commit(state, &entries, &cfg)?;
    if state.local_keys.lock().contains_key(WEBDAV_PASSWORD_KEY) {
        state.set_local_api_key(WEBDAV_PASSWORD_KEY, "")?
    }
    if item.mode == "webdav" {
        state.set_local_api_key(&key(&item), "")?
    }
    Ok(())
}
pub async fn change(state: &SipState, body: &Value) -> Result<Value> {
    let guard = lock_settings()?;
    let prev = load_config(&state.book_db.lock());
    let k = body["id"].as_str().unwrap_or_default();
    ensure!(
        body["confirmed"] == true && !k.is_empty(),
        "请先确认同步位置"
    );
    if body["action"] == "remove" {
        remove(state, k)?
    } else {
        ensure!(body["action"] == "activate", "请选择同步位置");
        let mut next = profiles(state, &prev)?
            .remove(k)
            .ok_or_else(|| anyhow!("同步位置已改变"))?;
        ensure!(id(&next) == k, "同步位置已改变");
        let supplied = body["password"].as_str().unwrap_or_default().trim();
        let pw = if supplied.is_empty() {
            password(state, &next)
        } else {
            supplied.to_owned()
        };
        ensure!(
            next.mode == "folder" || !pw.is_empty(),
            "请更新应用密码（401）"
        );
        let client = build_transport(&next, &pw)?;
        if let SyncTransport::LocalFolder(local) = &client {
            ensure!(local.root().is_dir(), "同步文件夹无法访问")
        }
        client.propfind("", "0").await?;
        if id(&prev) != k {
            next.auto_sync = false;
            next.enabled = true;
            next.last_index_etag.clear();
            next.last_remote_scan_at = 0;
            next.last_sync_error.clear();
            next.last_sync_summary.clear();
            reset(state)?;
        }
        save(state, &prev, &mut next, &pw)?;
    }
    drop(guard);
    webdav_get_status(state)
}
