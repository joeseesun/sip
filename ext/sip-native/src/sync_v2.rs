/**
 * [INPUT]: depends on sip_sync_core, webdav_client::SyncTransport, book_webdav::{WebDavConfig, load_config, get_password, build_transport, mime_for_format, choose_local_book_path}, app_sync::{AppSyncReport, AppSyncScopes, SYNCED_SETTINGS_ALLOWLIST}, state::SipState, subcast_core::{db, vocab, model, ops}
 * [OUTPUT]: exports SyncV2Report, run_sync_v2, ensure_v2_book_notes_downloaded, webdav_keys_preview, webdav_keys_save, webdav_keys_list, webdav_keys_restore
 * [POS]: Desktop adapter for the unified sip-sync-v2 multi-device protocol (per-device conflict-free directories + content-addressed blobs + lossless 2-level folders + dual-track transcripts + encrypted API key migration)
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::app_sync::{AppSyncReport, AppSyncScopes, SYNCED_SETTINGS_ALLOWLIST};
use crate::book_db::{sha256_bytes, BookBookmark, BookChatSession, BookItem};
use crate::book_webdav::{
    build_transport, choose_local_book_path, get_password, load_config, mime_for_format,
    WebDavConfig,
};
use crate::rss_db::{HighlightItem, PersonalFeed, RssArticle};
use crate::state::SipState;
use crate::webdav_client::SyncTransport;
use anyhow::{anyhow, ensure, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sip_sync_core::*;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use subcast_core::{db as media_db, model as media_model, ops as media_ops, vocab};

const KV_DEVICE_ID: &str = "sync_v2_device_id";
const KV_HLC_CLOCK: &str = "sync_v2_hlc_clock";
const KV_PEER_MARKS: &str = "sync_v2_peer_marks";
const KV_OWN_HASHES: &str = "sync_v2_own_hashes";
const KV_HAS_MOBILE_PEERS: &str = "sync_v2_has_mobile_peers";
const KV_REMOTE_TRANSCRIPTS: &str = "sync_v2_remote_transcripts";
const LEGACY_KEYS_DIR: &str = "_sip/mobile-v1/keys";

pub fn has_mobile_peers(state: &SipState) -> bool {
    state
        .rss_db
        .lock()
        .get_kv(KV_HAS_MOBILE_PEERS)
        .as_deref()
        == Some("1")
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncV2Report {
    pub devices_seen: usize,
    pub uploaded_books: usize,
    pub cloud_added: usize,
    pub updated_book_states: usize,
    pub subscriptions_synced: usize,
    pub reading_state_synced: usize,
    pub highlights_synced: usize,
    pub vocab_synced: usize,
    pub transcripts_synced: usize,
    pub clips_synced: usize,
    pub memory_synced: bool,
    pub settings_synced: bool,
    pub ai_config_synced: bool,
    pub pushed: bool,
}

impl SyncV2Report {
    pub fn merge_into_app_report(&self, app: &mut AppSyncReport) {
        app.v2_devices_seen = self.devices_seen;
        app.subscriptions_synced = app.subscriptions_synced.max(self.subscriptions_synced);
        app.reading_state_synced = app.reading_state_synced.max(self.reading_state_synced);
        app.highlights_synced = app.highlights_synced.max(self.highlights_synced);
        app.vocab_synced = app.vocab_synced.max(self.vocab_synced);
        app.transcripts_synced = app.transcripts_synced.max(self.transcripts_synced);
        app.clips_synced = app.clips_synced.max(self.clips_synced);
        app.memory_synced |= self.memory_synced;
        app.settings_synced |= self.settings_synced;
        app.ai_config_synced |= self.ai_config_synced;
        // Note: Do NOT bump v1 `_sip/index.json` `app_revision` when writing v2 per-device manifests,
        // otherwise peer desktop devices lose their 1-HEAD fast-path cache.
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct PeerMark {
    #[serde(default)]
    manifest_etag: String,
    #[serde(default)]
    domain_hashes: BTreeMap<String, String>,
    #[serde(default)]
    book_note_hashes: BTreeMap<String, String>,
}

fn now_ms() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

fn get_or_init_device_id(state: &SipState) -> String {
    let db = state.rss_db.lock();
    if let Some(id) = db.get_kv(KV_DEVICE_ID) {
        if is_valid_device_id(&id) {
            return id;
        }
    }
    let id = generate_bundle_id(now_ms()).unwrap_or_else(|_| {
        sha256_hex(format!("{}-{}", now_ms(), std::process::id()).as_bytes())[..32].to_string()
    });
    let _ = db.set_kv(KV_DEVICE_ID, &id);
    id
}

fn load_clock(state: &SipState, device_id: &str) -> HlcClock {
    let db = state.rss_db.lock();
    db.get_kv(KV_HLC_CLOCK)
        .and_then(|s| serde_json::from_str::<HlcClock>(&s).ok())
        .filter(|c| c.device_id == device_id)
        .unwrap_or_else(|| HlcClock::new(device_id))
}

fn save_clock(state: &SipState, clock: &HlcClock) {
    if let Ok(raw) = serde_json::to_string(clock) {
        let _ = state.rss_db.lock().set_kv(KV_HLC_CLOCK, &raw);
    }
}

fn load_peer_marks(state: &SipState) -> BTreeMap<String, PeerMark> {
    state
        .rss_db
        .lock()
        .get_kv(KV_PEER_MARKS)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_peer_marks(state: &SipState, marks: &BTreeMap<String, PeerMark>) {
    if let Ok(raw) = serde_json::to_string(marks) {
        let _ = state.rss_db.lock().set_kv(KV_PEER_MARKS, &raw);
    }
}

fn load_own_hashes(state: &SipState) -> BTreeMap<String, String> {
    state
        .rss_db
        .lock()
        .get_kv(KV_OWN_HASHES)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_own_hashes(state: &SipState, map: &BTreeMap<String, String>) {
    if let Ok(raw) = serde_json::to_string(map) {
        let _ = state.rss_db.lock().set_kv(KV_OWN_HASHES, &raw);
    }
}

fn device_name() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Sip Desktop".to_string())
}

fn desktop_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

async fn ensure_v2_dirs(client: &SyncTransport, device_id: &str) -> Result<()> {
    let _ = client.ensure_root_dir().await;
    client.ensure_dir(&device_dir(device_id)).await?;
    client.ensure_dir(&device_book_notes_dir(device_id)).await?;
    client.ensure_dir(V2_COVERS_DIR).await?;
    client.ensure_dir(V2_TRANSCRIPTS_DIR).await?;
    client.ensure_dir(V2_CLIPS_DIR).await?;
    Ok(())
}

async fn fetch_gz_domain<T: DeserializeOwned>(
    client: &SyncTransport,
    rel_path: &str,
) -> Result<Option<T>> {
    let Some((bytes, _)) = client.get_bytes(rel_path).await? else {
        return Ok(None);
    };
    if bytes.is_empty() {
        return Ok(None);
    }
    Ok(decode_json_gz::<T>(&bytes, MAX_DECOMPRESSED_BYTES).ok())
}

async fn put_gz_if_changed<T: Serialize>(
    client: &SyncTransport,
    rel_path: &str,
    payload: &T,
    cache_key: &str,
    own_hashes: &mut BTreeMap<String, String>,
    manifest_hashes: &mut BTreeMap<String, String>,
) -> Result<bool> {
    let gz = encode_json_gz(payload)?;
    let hash = sha256_hex(&gz);
    manifest_hashes.insert(cache_key.to_string(), hash.clone());
    if own_hashes.get(cache_key).map(String::as_str) == Some(hash.as_str()) {
        return Ok(false);
    }
    client
        .put_bytes(rel_path, gz, "application/gzip")
        .await?;
    own_hashes.insert(cache_key.to_string(), hash);
    Ok(true)
}

fn anchor_from_book(book: &BookItem) -> Option<CrossEngineBookAnchor> {
    if book.last_cfi.is_empty() && book.progress_fraction <= 0.0 && book.last_page <= 1 {
        return None;
    }
    Some(CrossEngineBookAnchor {
        spine_index: None,
        norm_block_hash: None,
        char_offset: None,
        quote_prefix: String::new(),
        quote: String::new(),
        quote_suffix: String::new(),
        fraction: book.progress_fraction,
        page: if book.last_page > 0 {
            Some(book.last_page as u32)
        } else {
            None
        },
        total_pages: if book.total_pages > 0 {
            Some(book.total_pages as u32)
        } else {
            None
        },
        pdf_rects_norm: Vec::new(),
        local_cfi: if book.last_cfi.is_empty() {
            None
        } else {
            Some(book.last_cfi.clone())
        },
    })
}

fn parse_anchor_json(raw: &str) -> Option<CrossEngineBookAnchor> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return None;
    }
    serde_json::from_str::<CrossEngineBookAnchor>(trimmed).ok()
}

fn map_episode_key(ep: &media_model::Episode) -> Option<String> {
    canonical_episode_key(
        ep.audio_url.as_deref(),
        if ep.guid.trim().is_empty() {
            None
        } else {
            Some(ep.guid.as_str())
        },
        ep.video_id.as_deref(),
        ep.content_hash.as_deref(),
    )
}

// ── Main v2 Sync Orchestrator ────────────────────────────────────────────────

pub async fn run_sync_v2(
    state: &SipState,
    client: &SyncTransport,
    cfg: &WebDavConfig,
    force_scan: bool,
) -> Result<SyncV2Report> {
    let ts = now_ms();
    let device_id = get_or_init_device_id(state);
    let mut clock = load_clock(state, &device_id);
    let mut peer_marks = load_peer_marks(state);
    let mut own_hashes = load_own_hashes(state);
    let mut report = SyncV2Report::default();

    // Ensure v2 root layout exists before listing/writing.
    ensure_v2_dirs(client, &device_id).await?;

    // Discover remote devices under `_sip/v2/devices/`.
    let device_entries = client.propfind(V2_DEVICES_DIR, "1").await.unwrap_or_default();
    let mut peer_manifests: Vec<(String, DeviceManifest, Option<String>)> = Vec::new();
    for entry in device_entries {
        if !entry.is_dir {
            continue;
        }
        let pid = entry.name.trim().to_string();
        if pid == device_id || !is_valid_device_id(&pid) {
            continue;
        }
        report.devices_seen += 1;
        let mpath = device_manifest_path(&pid);
        // Fast skip via manifest ETag when available and not forced
        if !force_scan {
            if let Some(mark) = peer_marks.get(&pid) {
                if !mark.manifest_etag.is_empty() {
                    if let Ok(Some(h)) = client.head(&mpath).await {
                        if h.etag.as_deref() == Some(mark.manifest_etag.as_str()) {
                            continue;
                        }
                    }
                }
            }
        }
        let Some((bytes, etag)) = client.get_bytes(&mpath).await? else {
            continue;
        };
        let Ok(manifest) = serde_json::from_slice::<DeviceManifest>(&bytes) else {
            continue;
        };
        if manifest.protocol_version != PROTOCOL_VERSION {
            continue;
        }
        clock.observe(&manifest.updated_hlc, ts);
        peer_manifests.push((pid, manifest, etag));
    }

    let scopes: &AppSyncScopes = &cfg.scopes;
    let mut own_manifest = DeviceManifest {
        protocol_version: PROTOCOL_VERSION,
        device_id: device_id.clone(),
        device_name: device_name(),
        platform: desktop_platform().to_string(),
        updated_hlc: clock.last(),
        retired: false,
        domain_hashes: own_hashes.clone(),
        book_note_hashes: BTreeMap::new(),
    };
    let mut any_pushed = false;

    // 1. Books Catalog + Covers + Streaming Binary Upload + Per-Book Notes
    if scopes.books {
        let pushed = sync_v2_books(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 2. Subscriptions + Lossless 2-Level Folders + Media Groups + Ordering
    if scopes.subscriptions || scopes.media_shows {
        let pushed = sync_v2_subscriptions(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 3. Reading & Playback State
    if scopes.reading_state {
        let pushed = sync_v2_reading_state(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 4. Cross-Modal Highlights
    if scopes.highlights {
        let pushed = sync_v2_highlights(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 5. Vocabulary (FSRS + Known Words)
    if scopes.vocab {
        let pushed = sync_v2_vocab(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 6. Transcripts / Subtitles (Dual-Track Blobs)
    if scopes.transcripts {
        let pushed = sync_v2_transcripts(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 7. Clips / Private Full-Text Articles
    if scopes.clips {
        let pushed = sync_v2_clips(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 8. AI Reading Memory
    if scopes.memory {
        let pushed = sync_v2_memory(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // 9. Settings & Non-Local AI Config
    if scopes.settings || scopes.ai_config {
        let pushed = sync_v2_settings(
            state,
            client,
            &device_id,
            &mut clock,
            &peer_manifests,
            &peer_marks,
            &mut own_hashes,
            &mut own_manifest,
            scopes.settings,
            scopes.ai_config,
            ts,
            force_scan,
            &mut report,
        )
        .await?;
        any_pushed |= pushed;
    }

    // Always write our manifest if any domain pushed OR manifest wasn't pushed yet.
    let need_manifest = any_pushed || !own_hashes.contains_key("__manifest_written__");
    if need_manifest {
        own_manifest.updated_hlc = clock.tick(ts);
        let bytes = serde_json::to_vec(&own_manifest)?;
        client
            .put_bytes(
                &device_manifest_path(&device_id),
                bytes,
                "application/json; charset=utf-8",
            )
            .await?;
        own_hashes.insert("__manifest_written__".to_string(), "1".to_string());
        report.pushed = true;
    }

    // Advance peer marks after successful application.
    let mut saw_mobile = false;
    for (pid, manifest, etag) in peer_manifests {
        if matches!(manifest.platform.as_str(), "ios" | "android") {
            saw_mobile = true;
        }
        peer_marks.insert(
            pid,
            PeerMark {
                manifest_etag: etag.unwrap_or_default(),
                domain_hashes: manifest.domain_hashes,
                book_note_hashes: manifest.book_note_hashes,
            },
        );
    }
    if saw_mobile {
        let _ = state.rss_db.lock().set_kv(KV_HAS_MOBILE_PEERS, "1");
    }

    save_clock(state, &clock);
    save_peer_marks(state, &peer_marks);
    save_own_hashes(state, &own_hashes);
    Ok(report)
}

fn domain_changed_on_peer(
    pid: &str,
    manifest: &DeviceManifest,
    domain: &str,
    peer_marks: &BTreeMap<String, PeerMark>,
    force: bool,
) -> bool {
    let Some(remote_hash) = manifest.domain_hashes.get(domain) else {
        return false;
    };
    if force {
        return true;
    }
    peer_marks
        .get(pid)
        .and_then(|m| m.domain_hashes.get(domain))
        .map(String::as_str)
        != Some(remote_hash.as_str())
}

// ── 1. Books Sync ────────────────────────────────────────────────────────────

fn collect_local_books_domain(state: &SipState, clock: &HlcClock) -> Result<BooksCatalogDomain> {
    let db = state.book_db.lock();
    let books = db.list_books()?;
    let tombstones = db.list_tombstones("book", None).unwrap_or_default();
    let mut map = BTreeMap::new();
    for b in books {
        if b.file_hash.trim().is_empty() {
            continue;
        }
        let cover_ext = b
            .cover_path
            .as_deref()
            .and_then(|p| Path::new(p).extension())
            .and_then(|s| s.to_str())
            .unwrap_or("jpg")
            .to_ascii_lowercase();
        let cover_hash = b
            .cover_path
            .as_deref()
            .and_then(|p| std::fs::read(p).ok())
            .map(|bytes| sha256_bytes(&bytes))
            .unwrap_or_default();
        let remote_path = if !b.remote_path.trim().is_empty() {
            b.remote_path.clone()
        } else if !b.is_starter {
            canonical_book_remote_path(
                if b.title.trim().is_empty() {
                    &b.file_name
                } else {
                    &b.title
                },
                &b.format,
                &b.file_hash,
            )
        } else {
            String::new()
        };
        let hidden_ts = tombstones.get(&b.file_hash).copied().unwrap_or(0);
        let entry = SyncedBookEntry {
            file_hash: b.file_hash.clone(),
            remote_path,
            file_name: b.file_name.clone(),
            format: b.format.clone(),
            file_size: b.file_size,
            cover_ext: if cover_hash.is_empty() {
                String::new()
            } else {
                cover_ext
            },
            cover_hash,
            is_starter: b.is_starter,
            added_hlc: Hlc::from_legacy_ms(b.added_at),
            shelf_hidden_hlc: Hlc::from_legacy_ms(hidden_ts),
            blob_purged_hlc: Hlc::zero(),
            title: b.title.clone(),
            author: b.author.clone(),
            language: b.language.clone(),
            description: b.description.clone(),
            tags: b.tags.clone(),
            publisher: b.publisher.clone(),
            isbn: b.isbn.clone(),
            rating: b.rating,
            meta_hlc: Hlc::from_legacy_ms(b.meta_updated_at.max(b.added_at)),
            status: b.status.clone(),
            progress_fraction: b.progress_fraction,
            last_page: b.last_page,
            total_pages: b.total_pages,
            current_chapter: b.current_chapter.clone(),
            reading_seconds: b.reading_seconds,
            last_read_at: b.last_read_at,
            anchor: anchor_from_book(&b),
            progress_hlc: Hlc::from_legacy_ms(b.last_read_at),
        };
        map.insert(b.file_hash, entry);
    }
    for (hash, del_ts) in tombstones {
        map.entry(hash.clone()).or_insert_with(|| SyncedBookEntry {
            file_hash: hash,
            shelf_hidden_hlc: Hlc::from_legacy_ms(del_ts),
            ..Default::default()
        });
    }
    Ok(BooksCatalogDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        books: map,
    })
}

fn collect_local_book_notes(state: &SipState, book: &BookItem) -> BookNotesDomain {
    let mut bookmarks = BTreeMap::new();
    let mut chats = BTreeMap::new();
    let mut pdf_annotations = BTreeMap::new();
    let (draft_text, draft_ts, bm_tombstones, chat_tombstones) = {
        let db = state.book_db.lock();
        if let Ok(list) = db.list_bookmarks(&book.id) {
            for bm in list {
                let anchor = Some(CrossEngineBookAnchor {
                    fraction: bm.fraction,
                    page: if bm.page > 0 { Some(bm.page as u32) } else { None },
                    local_cfi: if bm.cfi.is_empty() { None } else { Some(bm.cfi.clone()) },
                    ..Default::default()
                });
                bookmarks.insert(
                    bm.id.clone(),
                    SyncedBookmark {
                        id: bm.id,
                        label: bm.label,
                        chapter: bm.chapter,
                        page: bm.page,
                        fraction: bm.fraction,
                        anchor,
                        created_at: bm.created_at,
                        updated_hlc: Hlc::from_legacy_ms(bm.created_at),
                        deleted_hlc: Hlc::zero(),
                    },
                );
            }
        }
        if let Ok(list) = db.list_chats(&book.id) {
            for ch in list {
                chats.insert(
                    ch.id.clone(),
                    SyncedBookChat {
                        id: ch.id,
                        title: ch.title,
                        turns: serde_json::to_value(&ch.turns)
                            .ok()
                            .and_then(|v| v.as_array().cloned())
                            .unwrap_or_default(),
                        updated_at: ch.updated_at,
                        updated_hlc: Hlc::from_legacy_ms(ch.updated_at),
                        deleted_hlc: Hlc::zero(),
                    },
                );
            }
        }
        let markup = db.get_pdf_markup(&book.id);
        if !markup.is_null() && markup.as_object().is_some_and(|o| !o.is_empty()) {
            let m_ts = book.meta_updated_at.max(book.last_read_at);
            pdf_annotations.insert(
                "markup".to_string(),
                Lww::new(markup, Hlc::from_legacy_ms(m_ts)),
            );
        }
        let (draft, dts) = db.get_draft_with_ts(&book.id);
        let bmt = db.list_tombstones("bookmark", Some(&book.file_hash)).unwrap_or_default();
        let cht = db.list_tombstones("chat", Some(&book.file_hash)).unwrap_or_default();
        (draft, dts, bmt, cht)
    };
    for (id, dts) in bm_tombstones {
        bookmarks
            .entry(id.clone())
            .and_modify(|bm| bm.deleted_hlc = Hlc::from_legacy_ms(dts))
            .or_insert_with(|| SyncedBookmark {
                id,
                deleted_hlc: Hlc::from_legacy_ms(dts),
                ..Default::default()
            });
    }
    for (id, dts) in chat_tombstones {
        chats
            .entry(id.clone())
            .and_modify(|c| c.deleted_hlc = Hlc::from_legacy_ms(dts))
            .or_insert_with(|| SyncedBookChat {
                id,
                deleted_hlc: Hlc::from_legacy_ms(dts),
                ..Default::default()
            });
    }
    let mut highlights = BTreeMap::new();
    let hl_tombstones = state
        .book_db
        .lock()
        .list_tombstones("highlight", Some(&book.file_hash))
        .unwrap_or_default();
    if let Ok(list) = state.rss_db.lock().list_highlights(Some("book"), Some(&book.id)) {
        for h in list {
            highlights.insert(h.id.clone(), highlight_item_to_synced(&h, &book.file_hash));
        }
    }
    for (id, dts) in hl_tombstones {
        highlights
            .entry(id.clone())
            .and_modify(|h| h.deleted_hlc = Hlc::from_legacy_ms(dts))
            .or_insert_with(|| SyncedHighlight {
                id,
                kind: "book".to_string(),
                target_key: book.file_hash.clone(),
                deleted_hlc: Hlc::from_legacy_ms(dts),
                ..Default::default()
            });
    }

    BookNotesDomain {
        version: PROTOCOL_VERSION,
        file_hash: book.file_hash.clone(),
        updated_hlc: Hlc::from_legacy_ms(book.last_read_at.max(draft_ts)),
        bookmarks,
        highlights,
        chats,
        draft_text: Lww::new(draft_text, Hlc::from_legacy_ms(draft_ts)),
        pdf_annotations,
    }
}

#[allow(clippy::too_many_arguments)]
async fn sync_v2_books(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local_catalog = collect_local_books_domain(state, clock)?;
    let mut merged = local_catalog.clone();
    let mut remote_seen = HashSet::new();

    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_BOOKS, peer_marks, force_scan) {
            continue;
        }
        if let Some(remote) =
            fetch_gz_domain::<BooksCatalogDomain>(client, &device_domain_path(pid, DOMAIN_BOOKS))
                .await?
        {
            for h in remote.books.keys() {
                remote_seen.insert(h.clone());
            }
            merged = merge_books_catalog(&merged, &remote);
        }
    }

    // Stream-upload new non-starter local books whose binary isn't on remote yet.
    let local_books = state.book_db.lock().list_books()?;
    let mut uploaded_any = false;
    for book in &local_books {
        if book.is_starter || book.file_hash.is_empty() || book.sync_status == "cloud_only" {
            continue;
        }
        let local_path = Path::new(&book.file_path);
        if !local_path.is_file() {
            continue;
        }
        let Some(entry) = merged.books.get(&book.file_hash).cloned() else {
            continue;
        };
        if !is_book_visible_on_shelf(&entry) {
            continue;
        }
        let target_remote = if !entry.remote_path.is_empty() {
            entry.remote_path.clone()
        } else {
            canonical_book_remote_path(
                if book.title.trim().is_empty() {
                    &book.file_name
                } else {
                    &book.title
                },
                &book.format,
                &book.file_hash,
            )
        };
        let exists_remote = client.resolve_remote_path_nfc(&target_remote).await.is_some();
        if !exists_remote {
            client
                .put_file_streaming(&target_remote, local_path, mime_for_format(&book.format))
                .await?;
            report.uploaded_books += 1;
            uploaded_any = true;
        }
        if book.remote_path != target_remote {
            let _ = state.book_db.lock().update_book_sync_fields(
                &book.id,
                "synced",
                &target_remote,
                None,
                None,
                None,
            );
        }
        if let Some(local_entry) = local_catalog.books.get_mut(&book.file_hash) {
            local_entry.remote_path = target_remote.clone();
        }
        if let Some(merged_entry) = merged.books.get_mut(&book.file_hash) {
            merged_entry.remote_path = target_remote;
        }

        // Upload cover blob if present and absent
        if let Some(ref cp) = book.cover_path {
            if let Ok(cover_bytes) = std::fs::read(cp) {
                if !cover_bytes.is_empty() {
                    let ext = Path::new(cp)
                        .extension()
                        .and_then(|s| s.to_str())
                        .unwrap_or("jpg");
                    let cpath = cover_blob_path(&book.file_hash, ext);
                    if client.head(&cpath).await.ok().flatten().is_none() {
                        let _ = client.put_bytes(&cpath, cover_bytes, "image/jpeg").await;
                    }
                }
            }
        }
    }

    // Apply merged remote catalog books locally (cloud-only discovery + metadata/progress merge)
    let covers_dir = state.book_db.lock().covers_dir();
    let _ = std::fs::create_dir_all(&covers_dir);
    for (hash, entry) in &merged.books {
        if !is_book_visible_on_shelf(entry) {
            let db = state.book_db.lock();
            if let Ok(Some(existing)) = db.find_by_hash(hash) {
                let _ = db.record_tombstone("book", hash, hash, entry.shelf_hidden_hlc.as_ms());
                let _ = db.delete_book_from_sync(&existing.id);
                report.updated_book_states += 1;
            }
            continue;
        }
        if entry.file_hash.is_empty() {
            continue;
        }
        let existing = state.book_db.lock().find_by_hash(hash)?;
        match existing {
            None => {
                if entry.is_starter || entry.remote_path.is_empty() {
                    continue;
                }
                let mut cover_path = None;
                if !entry.cover_ext.is_empty() {
                    let cpath = cover_blob_path(hash, &entry.cover_ext);
                    if let Ok(Some((cbytes, _))) = client.get_bytes(&cpath).await {
                        let dst = covers_dir.join(format!("{hash}.{}", entry.cover_ext));
                        if std::fs::write(&dst, &cbytes).is_ok() {
                            cover_path = Some(dst.to_string_lossy().to_string());
                        }
                    }
                }
                let new_book = BookItem {
                    id: format!("book-v2-{}", &hash[..12.min(hash.len())]),
                    file_path: String::new(),
                    file_name: if entry.file_name.is_empty() {
                        entry.remote_path.clone()
                    } else {
                        entry.file_name.clone()
                    },
                    format: if entry.format.is_empty() {
                        "epub".to_string()
                    } else {
                        entry.format.clone()
                    },
                    file_size: entry.file_size,
                    file_hash: hash.clone(),
                    title: if entry.title.is_empty() {
                        entry.remote_path.clone()
                    } else {
                        entry.title.clone()
                    },
                    author: entry.author.clone(),
                    language: entry.language.clone(),
                    cover_path,
                    status: if entry.status.is_empty() {
                        "unread".to_string()
                    } else {
                        entry.status.clone()
                    },
                    progress_fraction: entry.progress_fraction,
                    last_cfi: entry
                        .anchor
                        .as_ref()
                        .and_then(|a| a.local_cfi.clone())
                        .unwrap_or_default(),
                    last_page: entry.last_page.max(1),
                    total_pages: entry.total_pages,
                    current_chapter: entry.current_chapter.clone(),
                    reading_seconds: entry.reading_seconds,
                    is_starter: false,
                    starter_id: None,
                    linked_only: false,
                    source_tag: "webdav".to_string(),
                    added_at: entry.added_hlc.as_ms().max(ts as i64),
                    last_read_at: entry.last_read_at,
                    highlight_count: 0,
                    description: entry.description.clone(),
                    tags: entry.tags.clone(),
                    publisher: entry.publisher.clone(),
                    isbn: entry.isbn.clone(),
                    rating: entry.rating,
                    audio_path: String::new(),
                    sync_status: "cloud_only".to_string(),
                    remote_path: entry.remote_path.clone(),
                    meta_updated_at: entry.meta_hlc.as_ms(),
                    serial_meta: None,
                };
                state.book_db.lock().upsert_book(&new_book)?;
                report.cloud_added += 1;
            }
            Some(mut local_book) => {
                if !remote_seen.contains(hash) {
                    continue;
                }
                let mut changed = false;
                if entry.meta_hlc > Hlc::from_legacy_ms(local_book.meta_updated_at) {
                    local_book.title = entry.title.clone();
                    local_book.author = entry.author.clone();
                    local_book.language = entry.language.clone();
                    local_book.description = entry.description.clone();
                    local_book.tags = entry.tags.clone();
                    local_book.publisher = entry.publisher.clone();
                    local_book.isbn = entry.isbn.clone();
                    local_book.rating = entry.rating;
                    local_book.meta_updated_at = entry.meta_hlc.as_ms();
                    changed = true;
                }
                if entry.reading_seconds > local_book.reading_seconds {
                    local_book.reading_seconds = entry.reading_seconds;
                    changed = true;
                }
                if entry.progress_hlc > Hlc::from_legacy_ms(local_book.last_read_at) {
                    local_book.status = entry.status.clone();
                    local_book.progress_fraction = entry.progress_fraction;
                    local_book.last_page = entry.last_page.max(1);
                    local_book.total_pages = entry.total_pages.max(local_book.total_pages);
                    local_book.current_chapter = entry.current_chapter.clone();
                    local_book.last_read_at = entry.last_read_at;
                    if let Some(cfi) = entry.anchor.as_ref().and_then(|a| a.local_cfi.clone()) {
                        local_book.last_cfi = cfi;
                    }
                    changed = true;
                }
                if changed {
                    let _ = state.book_db.lock().apply_synced_book_state(&local_book);
                    report.updated_book_states += 1;
                }
            }
        }
    }

    // Per-book notes lazy sync (only fetch changed book_notes files from peers)
    let books_after = state.book_db.lock().list_books()?;
    for book in &books_after {
        if book.file_hash.is_empty() {
            continue;
        }
        let mut notes = collect_local_book_notes(state, book);
        let mut changed_from_peer = false;
        for (pid, manifest, _) in peer_manifests {
            let Some(rh) = manifest.book_note_hashes.get(&book.file_hash) else {
                continue;
            };
            let prev = peer_marks
                .get(pid)
                .and_then(|m| m.book_note_hashes.get(&book.file_hash));
            if !force_scan && prev.map(String::as_str) == Some(rh.as_str()) {
                continue;
            }
            let npath = device_book_notes_path(pid, &book.file_hash);
            if let Some(rnotes) = fetch_gz_domain::<BookNotesDomain>(client, &npath).await? {
                notes = merge_book_notes(&notes, &rnotes);
                changed_from_peer = true;
            }
        }
        if changed_from_peer {
            apply_book_notes_locally(state, book, &notes);
            report.updated_book_states += 1;
        }
        let has_content = !notes.bookmarks.is_empty()
            || !notes.highlights.is_empty()
            || !notes.chats.is_empty()
            || !notes.draft_text.value.is_empty()
            || !notes.pdf_annotations.is_empty();
        if has_content {
            let gz = encode_json_gz(&notes)?;
            let hash = sha256_hex(&gz);
            own_manifest
                .book_note_hashes
                .insert(book.file_hash.clone(), hash.clone());
            let cache_key = format!("book_note:{}", book.file_hash);
            if own_hashes.get(&cache_key).map(String::as_str) != Some(hash.as_str()) {
                client
                    .put_bytes(
                        &device_book_notes_path(device_id, &book.file_hash),
                        gz,
                        "application/gzip",
                    )
                    .await?;
                own_hashes.insert(cache_key, hash);
                uploaded_any = true;
            }
        }
    }

    let final_local = collect_local_books_domain(state, clock)?;
    let pushed = put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_BOOKS),
        &final_local,
        DOMAIN_BOOKS,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await?;
    Ok(uploaded_any || pushed)
}

fn apply_book_notes_locally(state: &SipState, book: &BookItem, notes: &BookNotesDomain) {
    {
        let db = state.book_db.lock();
        for bm in notes.bookmarks.values() {
            if !bm.deleted_hlc.is_zero() && bm.deleted_hlc >= bm.updated_hlc {
                let _ = db.record_tombstone("bookmark", &bm.id, &book.file_hash, bm.deleted_hlc.as_ms());
                let _ = db.delete_bookmark_from_sync(&bm.id);
                continue;
            }
            let cfi = bm
                .anchor
                .as_ref()
                .and_then(|a| a.local_cfi.clone())
                .unwrap_or_default();
            let _ = db.add_bookmark(&BookBookmark {
                id: bm.id.clone(),
                book_id: book.id.clone(),
                label: bm.label.clone(),
                cfi,
                page: bm.page.max(1),
                fraction: bm.fraction,
                chapter: bm.chapter.clone(),
                created_at: bm.created_at,
            });
        }
        for ch in notes.chats.values() {
            if !ch.deleted_hlc.is_zero() && ch.deleted_hlc >= ch.updated_hlc {
                let _ = db.record_tombstone("chat", &ch.id, &book.file_hash, ch.deleted_hlc.as_ms());
                let _ = db.delete_chat_from_sync(&ch.id);
                continue;
            }
            let turns = serde_json::from_value(Value::Array(ch.turns.clone())).unwrap_or_default();
            let _ = db.save_chat(&BookChatSession {
                id: ch.id.clone(),
                book_id: book.id.clone(),
                title: ch.title.clone(),
                turns,
                updated_at: ch.updated_at,
            });
        }
        let (_, cur_dts) = db.get_draft_with_ts(&book.id);
        if notes.draft_text.hlc.as_ms() > cur_dts {
            let _ = db.save_draft_with_ts(
                &book.id,
                &notes.draft_text.value,
                notes.draft_text.hlc.as_ms(),
            );
        }
        if let Some(markup) = notes.pdf_annotations.get("markup") {
            if !markup.value.is_null() {
                let _ = db.save_pdf_markup(&book.id, &markup.value);
            }
        }
    }
    let rss = state.rss_db.lock();
    for h in notes.highlights.values() {
        if !h.deleted_hlc.is_zero() && h.deleted_hlc >= h.updated_hlc {
            let _ = state.book_db.lock().record_tombstone(
                "highlight",
                &h.id,
                &book.file_hash,
                h.deleted_hlc.as_ms(),
            );
            let _ = rss.delete_highlight_raw(&h.id);
            continue;
        }
        let _ = rss.insert_highlight(&synced_to_highlight_item(h, "book", &book.id));
    }
}

// ── 2. Subscriptions & Lossless 2-Level Folders ──────────────────────────────

fn collect_local_subscriptions_domain(
    state: &SipState,
    clock: &HlcClock,
) -> Result<SubscriptionsDomain> {
    let db = state.rss_db.lock();
    let org_ts = db
        .get_kv("subscriptions_org_updated_at")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let org_hlc = Hlc::from_legacy_ms(org_ts);

    let mut feeds = BTreeMap::new();
    for f in db.list_personal_feeds()? {
        let key = canonical_feed_key(&f.url);
        let f_hlc = Hlc::from_legacy_ms(f.updated_at.max(f.created_at));
        feeds.insert(
            key.clone(),
            SyncedFeed {
                key,
                id: f.id,
                url: f.url,
                title: f.title,
                site_url: f.site_url.unwrap_or_default(),
                icon_url: f.avatar_url.unwrap_or_default(),
                kind: f.feed_kind,
                folder: f.group_name,
                fetch_mode: String::new(),
                auto_translate: false,
                created_at: f.created_at,
                updated_hlc: f_hlc.clone(),
                folder_hlc: f_hlc,
                deleted_hlc: Hlc::zero(),
            },
        );
    }
    for (url, del_ts) in db.list_sync_tombstones("feed_url") {
        let key = canonical_feed_key(&url);
        feeds
            .entry(key.clone())
            .and_modify(|f| {
                let dh = Hlc::from_legacy_ms(del_ts);
                if dh > f.deleted_hlc {
                    f.deleted_hlc = dh;
                }
            })
            .or_insert_with(|| SyncedFeed {
                key,
                url,
                deleted_hlc: Hlc::from_legacy_ms(del_ts),
                ..Default::default()
            });
    }

    let folder_list = db.list_feed_folders();
    let parents = db.get_feed_folder_parents();
    let del_folders = db.list_sync_tombstones("folder");
    let mut folders = BTreeMap::new();
    for (idx, name) in folder_list.iter().enumerate() {
        let parent = parents.get(name).cloned().filter(|p| !p.is_empty());
        folders.insert(
            name.clone(),
            SyncedFolder {
                name: name.clone(),
                parent,
                order: idx as i32,
                parent_hlc: org_hlc.clone(),
                order_hlc: org_hlc.clone(),
                updated_hlc: org_hlc.clone(),
                deleted_hlc: Hlc::zero(),
            },
        );
    }
    for (name, del_ts) in del_folders {
        if !folder_list.contains(&name) {
            folders.insert(
                name.clone(),
                SyncedFolder {
                    name,
                    deleted_hlc: Hlc::from_legacy_ms(del_ts),
                    ..Default::default()
                },
            );
        }
    }

    let mut qiaomu_overrides = BTreeMap::new();
    for o in db.list_qiaomu_source_overrides()? {
        qiaomu_overrides.insert(
            o.id.clone(),
            sip_sync_core::SyncedQiaomuOverride {
                id: o.id,
                subscribed: o.subscribed,
                alias: o.custom_name,
                folder: o.group_name,
                updated_hlc: Hlc::from_legacy_ms(o.updated_at),
                deleted_hlc: Hlc::zero(),
            },
        );
    }

    let media_show_groups = db
        .get_media_show_groups()
        .into_iter()
        .map(|(k, v)| (k, Lww::new(v, org_hlc.clone())))
        .collect();
    let media_show_names = db
        .get_media_show_names()
        .into_iter()
        .map(|(k, v)| (k, Lww::new(v, org_hlc.clone())))
        .collect();
    let subscription_order = db
        .get_subscription_order()
        .into_iter()
        .map(|(k, v)| (k, Lww::new(v, org_hlc.clone())))
        .collect();
    drop(db);

    // SubCast media shows
    let mut media_shows = BTreeMap::new();
    {
        let conn = state.subcast.db.lock();
        if let Ok(shows) = media_db::list_shows(&conn) {
            for s in shows {
                if s.id == media_model::SINGLE_SHOW_ID || s.feed_url.trim().is_empty() {
                    continue;
                }
                let key = canonical_feed_key(&s.feed_url);
                media_shows.insert(
                    key.clone(),
                    SyncedMediaShow {
                        key,
                        id: s.id,
                        feed_url: s.feed_url,
                        kind: s.kind,
                        title: s.title,
                        author: s.author.unwrap_or_default(),
                        cover: s.cover.unwrap_or_default(),
                        link: s.link.unwrap_or_default(),
                        alias: String::new(),
                        group_name: String::new(),
                        updated_hlc: Hlc::from_legacy_ms(s.updated_at),
                        deleted_hlc: Hlc::zero(),
                    },
                );
            }
        }
        if let Ok(subs) = media_db::list_sync_subs(&conn) {
            for sub in subs {
                if let Some(del_ts) = sub.deleted_at {
                    let key = canonical_feed_key(&sub.feed_url);
                    let dh = Hlc::from_legacy_ms(del_ts);
                    media_shows
                        .entry(key.clone())
                        .and_modify(|s| {
                            if dh > s.updated_hlc && dh > s.deleted_hlc {
                                s.deleted_hlc = dh.clone();
                            }
                        })
                        .or_insert_with(|| SyncedMediaShow {
                            key,
                            feed_url: sub.feed_url,
                            deleted_hlc: dh,
                            ..Default::default()
                        });
                }
            }
        }
    }

    Ok(SubscriptionsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        feeds,
        media_shows,
        qiaomu_overrides,
        folders,
        media_show_groups,
        media_show_names,
        subscription_order,
    })
}

#[allow(clippy::too_many_arguments)]
async fn sync_v2_subscriptions(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let local = collect_local_subscriptions_domain(state, clock)?;
    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_SUBSCRIPTIONS, peer_marks, force_scan) {
            continue;
        }
        if let Some(remote) = fetch_gz_domain::<SubscriptionsDomain>(
            client,
            &device_domain_path(pid, DOMAIN_SUBSCRIPTIONS),
        )
        .await?
        {
            merged = merge_subscriptions(&merged, &remote);
            got_remote = true;
        }
    }

    if got_remote {
        let mut applied = 0usize;
        {
            let db = state.rss_db.lock();
            for f in merged.feeds.values() {
                if !f.deleted_hlc.is_zero() && f.deleted_hlc >= f.updated_hlc {
                    let _ = db.record_sync_tombstone("feed_url", &f.url, f.deleted_hlc.as_ms());
                    continue;
                }
                if f.url.trim().is_empty() {
                    continue;
                }
                let local_existing = local.feeds.get(&f.key);
                if local_existing != Some(f) {
                    let pf = PersonalFeed {
                        id: if f.id.is_empty() {
                            format!("pf-{}", &sha256_hex(f.key.as_bytes())[..12])
                        } else {
                            f.id.clone()
                        },
                        title: if f.title.is_empty() {
                            f.url.clone()
                        } else {
                            f.title.clone()
                        },
                        url: f.url.clone(),
                        group_name: f.folder.clone(),
                        site_url: if f.site_url.is_empty() {
                            None
                        } else {
                            Some(f.site_url.clone())
                        },
                        updated_at: f.updated_hlc.as_ms().max(f.folder_hlc.as_ms()),
                        last_error: None,
                        unread_count: 0,
                        article_count: 0,
                        latest_published_ts: 0,
                        feed_kind: if f.kind.is_empty() {
                            "rss".to_string()
                        } else {
                            f.kind.clone()
                        },
                        platform: String::new(),
                        handle: String::new(),
                        avatar_url: if f.icon_url.is_empty() {
                            None
                        } else {
                            Some(f.icon_url.clone())
                        },
                        created_at: f.created_at,
                    };
                    let _ = db.upsert_personal_feed_raw(&pf);
                    applied += 1;
                }
            }

            // Apply lossless 2-level folder list + parent map
            let mut alive_folders: Vec<&SyncedFolder> = merged
                .folders
                .values()
                .filter(|f| is_folder_alive(f))
                .collect();
            alive_folders.sort_by_key(|f| (f.order, f.name.as_str()));
            let folder_names: Vec<String> = alive_folders.iter().map(|f| f.name.clone()).collect();
            let mut parents_map = BTreeMap::new();
            for f in &alive_folders {
                if let Some(ref p) = f.parent {
                    if !p.is_empty() {
                        parents_map.insert(f.name.clone(), p.clone());
                    }
                }
            }
            let parents_clean = crate::rss_db::sanitize_folder_parents(&folder_names, parents_map);
            if folder_names != db.list_feed_folders() {
                let _ = db.set_kv("feed_folders", &serde_json::to_string(&folder_names)?);
            }
            if parents_clean != db.get_feed_folder_parents() {
                let _ = db.set_kv(
                    "feed_folder_parents",
                    &serde_json::to_string(&parents_clean)?,
                );
            }
            for f in merged.folders.values() {
                if !is_folder_alive(f) {
                    let _ = db.record_sync_tombstone("folder", &f.name, f.deleted_hlc.as_ms());
                } else {
                    let _ = db.clear_sync_tombstone("folder", &f.name);
                }
            }

            let show_groups: BTreeMap<String, String> = merged
                .media_show_groups
                .iter()
                .map(|(k, v)| (k.clone(), v.value.clone()))
                .collect();
            let show_names: BTreeMap<String, String> = merged
                .media_show_names
                .iter()
                .map(|(k, v)| (k.clone(), v.value.clone()))
                .collect();
            let order_map: BTreeMap<String, Vec<String>> = merged
                .subscription_order
                .iter()
                .map(|(k, v)| (k.clone(), v.value.clone()))
                .collect();
            if show_groups != db.get_media_show_groups() {
                let _ = db.set_kv("media_show_groups", &serde_json::to_string(&show_groups)?);
            }
            if show_names != db.get_media_show_names() {
                let _ = db.set_kv("media_show_names", &serde_json::to_string(&show_names)?);
            }
            if order_map != db.get_subscription_order() {
                let _ = db.set_kv("subscription_order", &serde_json::to_string(&order_map)?);
            }

            for o in merged.qiaomu_overrides.values() {
                if o.deleted_hlc.is_zero() || o.updated_hlc > o.deleted_hlc {
                    let row = crate::rss_db::SyncedQiaomuOverride {
                        id: o.id.clone(),
                        subscribed: o.subscribed,
                        custom_name: o.alias.clone(),
                        group_name: o.folder.clone(),
                        updated_at: o.updated_hlc.as_ms(),
                    };
                    let _ = db.apply_qiaomu_source_override(&row);
                }
            }
        }

        // Apply media shows to subcast-core
        {
            let conn = state.subcast.db.lock();
            let existing_subs = media_db::list_sync_subs(&conn).unwrap_or_default();
            for s in merged.media_shows.values() {
                let matched_local = local
                    .media_shows
                    .get(&s.key)
                    .or_else(|| {
                        local
                            .media_shows
                            .values()
                            .find(|l| l.feed_url.trim().eq_ignore_ascii_case(s.feed_url.trim()))
                    });
                let local_upd = matched_local
                    .map(|l| l.updated_hlc.clone())
                    .unwrap_or_default();
                if !s.deleted_hlc.is_zero() && s.deleted_hlc >= s.updated_hlc {
                    if s.deleted_hlc > local_upd {
                        let target_url = matched_local
                            .map(|l| l.feed_url.as_str())
                            .or_else(|| {
                                existing_subs
                                    .iter()
                                    .find(|r| r.feed_url.trim().eq_ignore_ascii_case(s.feed_url.trim()))
                                    .map(|r| r.feed_url.as_str())
                            })
                            .unwrap_or(s.feed_url.as_str());
                        if !target_url.is_empty() {
                            let _ = conn.execute(
                                "DELETE FROM sync_subs WHERE LOWER(TRIM(feed_url)) = LOWER(TRIM(?1)) AND feed_url != ?1",
                                rusqlite::params![target_url],
                            );
                            let _ = media_db::upsert_sync_sub_raw(
                                &conn,
                                target_url,
                                Some(s.deleted_hlc.as_ms()),
                                s.updated_hlc.as_ms().max(s.deleted_hlc.as_ms()),
                            );
                        }
                    }
                    continue;
                }
                if matched_local.is_none() && local.media_shows.get(&s.key) != Some(s) && !s.feed_url.is_empty() {
                    let show = media_model::Show {
                        id: if s.id.is_empty() {
                            format!("show-{}", &sha1_hex(s.key.as_bytes())[..12])
                        } else {
                            s.id.clone()
                        },
                        kind: if s.kind.is_empty() {
                            "podcast".to_string()
                        } else {
                            s.kind.clone()
                        },
                        title: if s.title.is_empty() {
                            s.feed_url.clone()
                        } else {
                            s.title.clone()
                        },
                        author: if s.author.is_empty() {
                            None
                        } else {
                            Some(s.author.clone())
                        },
                        cover: if s.cover.is_empty() {
                            None
                        } else {
                            Some(s.cover.clone())
                        },
                        feed_url: s.feed_url.clone(),
                        link: if s.link.is_empty() {
                            None
                        } else {
                            Some(s.link.clone())
                        },
                        description: None,
                        updated_at: s.updated_hlc.as_ms(),
                        unplayed: 0,
                        new_count: 0,
                    };
                    let _ = media_db::upsert_show(&conn, &show);
                    applied += 1;
                }
            }
        }
        report.subscriptions_synced = applied;
    }

    let final_local = collect_local_subscriptions_domain(state, clock)?;
    let out_payload = merge_subscriptions(&merged, &final_local);
    put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_SUBSCRIPTIONS),
        &out_payload,
        DOMAIN_SUBSCRIPTIONS,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await
}

// ── 3. Reading & Playback State ──────────────────────────────────────────────

fn collect_local_reading_state(state: &SipState, clock: &HlcClock) -> Result<ReadingStateDomain> {
    let min_ts = (now_ms() as i64).saturating_sub(180 * 24 * 60 * 60 * 1000);
    let mut articles = BTreeMap::new();
    {
        let db = state.rss_db.lock();
        if let Ok(reads) = db.list_all_read_state_recent(min_ts, 20_000) {
            for (aid, rts) in reads {
                articles.insert(
                    aid.clone(),
                    SyncedArticleState {
                        key: aid,
                        is_read: true,
                        read_hlc: Hlc::from_legacy_ms(rts),
                        ..Default::default()
                    },
                );
            }
        }
        if let Ok(bms) = db.list_all_bookmarks_raw() {
            for (aid, sts, _) in bms {
                let entry = articles
                    .entry(aid.clone())
                    .or_insert_with(|| SyncedArticleState {
                        key: aid,
                        ..Default::default()
                    });
                entry.is_saved = true;
                entry.saved_hlc = Hlc::from_legacy_ms(sts);
            }
        }
        for (aid, del_ts) in db.list_sync_tombstones("bookmark") {
            let entry = articles
                .entry(aid.clone())
                .or_insert_with(|| SyncedArticleState {
                    key: aid,
                    ..Default::default()
                });
            let dh = Hlc::from_legacy_ms(del_ts);
            if dh > entry.saved_hlc {
                entry.is_saved = false;
                entry.saved_hlc = dh;
            }
        }
    }

    let mut episodes = BTreeMap::new();
    {
        let conn = state.subcast.db.lock();
        if let Ok(eps) = media_db::recent_episodes(&conn, 5000) {
            for ep in eps {
                if ep.progress <= 0.0 && ep.watched_override.is_none() {
                    continue;
                }
                if let Some(ep_key) = map_episode_key(&ep) {
                    episodes.insert(
                        ep_key.clone(),
                        SyncedEpisodeState {
                            ep_key,
                            progress_sec: ep.progress,
                            duration_sec: ep.duration.unwrap_or(0.0),
                            completed: ep.watched_override.as_deref() == Some("done"),
                            updated_hlc: Hlc::from_legacy_ms(ep.published.unwrap_or(1)),
                        },
                    );
                }
            }
        }
    }
    Ok(ReadingStateDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        articles,
        episodes,
    })
}

#[allow(clippy::too_many_arguments)]
async fn sync_v2_reading_state(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let local = collect_local_reading_state(state, clock)?;
    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_READING_STATE, peer_marks, force_scan) {
            continue;
        }
        if let Some(remote) = fetch_gz_domain::<ReadingStateDomain>(
            client,
            &device_domain_path(pid, DOMAIN_READING_STATE),
        )
        .await?
        {
            merged = merge_reading_state(&merged, &remote);
            got_remote = true;
        }
    }
    if got_remote {
        let mut applied = 0usize;
        let mut read_batch = Vec::new();
        {
            let db = state.rss_db.lock();
            for st in merged.articles.values() {
                if st.is_read && st.read_hlc.as_ms() > 0 {
                    read_batch.push((st.key.clone(), st.read_hlc.as_ms()));
                }
                let prev = local.articles.get(&st.key);
                if st.saved_hlc > prev.map(|p| p.saved_hlc.clone()).unwrap_or_default() {
                    if st.is_saved {
                        let _ = db.upsert_bookmark_raw(&st.key, st.saved_hlc.as_ms(), None);
                    } else {
                        let _ = db.delete_bookmark_raw(&st.key);
                    }
                    applied += 1;
                }
            }
            if !read_batch.is_empty() {
                applied += db.upsert_read_state_batch(&read_batch).unwrap_or(0);
            }
        }
        {
            let conn = state.subcast.db.lock();
            if let Ok(eps) = media_db::recent_episodes(&conn, 5000) {
                for ep in eps {
                    let Some(ek) = map_episode_key(&ep) else {
                        continue;
                    };
                    let Some(rem) = merged.episodes.get(&ek) else {
                        continue;
                    };
                    if rem.progress_sec > ep.progress + 1.0 {
                        let _ = media_db::set_progress(&conn, &ep.id, rem.progress_sec);
                        applied += 1;
                    }
                    if rem.completed && ep.watched_override.as_deref() != Some("done") {
                        let _ = media_db::set_watched(&conn, &ep.id, Some("done"));
                        applied += 1;
                    }
                }
            }
        }
        report.reading_state_synced = applied;
    }
    put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_READING_STATE),
        &merged,
        DOMAIN_READING_STATE,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await
}

// ── 4. Highlights ────────────────────────────────────────────────────────────

fn highlight_item_to_synced(h: &HighlightItem, target_key: &str) -> SyncedHighlight {
    let base_hlc = Hlc::from_legacy_ms(h.created_at);
    let color_hlc = Hlc::from_legacy_ms(h.color_updated_at.max(h.created_at));
    SyncedHighlight {
        id: h.id.clone(),
        kind: h.source_kind.clone(),
        target_key: if target_key.is_empty() {
            h.source_id.clone()
        } else {
            target_key.to_string()
        },
        source_title: h.source_title.clone(),
        source_author: h.source_author.clone(),
        quote_orig: h.quote_orig.clone(),
        quote_zh: h.quote_zh.clone(),
        note: h.note.clone(),
        note_hlc: base_hlc.clone(),
        color: h.color.clone(),
        color_hlc,
        style: String::new(),
        style_hlc: base_hlc.clone(),
        tags: h.tags.clone(),
        tags_hlc: base_hlc.clone(),
        cue_start_sec: h.timestamp_sec,
        cue_end_sec: None,
        anchor: parse_anchor_json(&h.anchor_json),
        created_at: h.created_at,
        updated_hlc: base_hlc,
        deleted_hlc: Hlc::zero(),
    }
}

fn synced_to_highlight_item(h: &SyncedHighlight, kind_override: &str, source_id_override: &str) -> HighlightItem {
    let anchor_json = h
        .anchor
        .as_ref()
        .and_then(|a| serde_json::to_string(a).ok())
        .unwrap_or_default();
    HighlightItem {
        id: h.id.clone(),
        source_kind: if kind_override.is_empty() {
            h.kind.clone()
        } else {
            kind_override.to_string()
        },
        source_id: if source_id_override.is_empty() {
            h.target_key.clone()
        } else {
            source_id_override.to_string()
        },
        source_title: h.source_title.clone(),
        source_author: h.source_author.clone(),
        source_url: String::new(),
        quote_orig: h.quote_orig.clone(),
        quote_zh: h.quote_zh.clone(),
        note: h.note.clone(),
        time_label: h
            .cue_start_sec
            .map(|s| format!("{}:{:02}", (s as i64) / 60, (s as i64) % 60))
            .unwrap_or_default(),
        timestamp_sec: h.cue_start_sec,
        created_at: h.created_at,
        color: h.color.clone(),
        tags: h.tags.clone(),
        anchor_json,
        position_order: 0.0,
        external_id: String::new(),
        color_updated_at: h.color_hlc.as_ms(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn sync_v2_highlights(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local = HighlightsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        items: BTreeMap::new(),
    };
    {
        let db = state.rss_db.lock();
        if let Ok(list) = db.list_all_non_book_highlights() {
            for h in list {
                local
                    .items
                    .insert(h.id.clone(), highlight_item_to_synced(&h, &h.source_id));
            }
        }
        for (id, del_ts) in db.list_sync_tombstones("highlight") {
            local
                .items
                .entry(id.clone())
                .and_modify(|h| h.deleted_hlc = Hlc::from_legacy_ms(del_ts))
                .or_insert_with(|| SyncedHighlight {
                    id,
                    deleted_hlc: Hlc::from_legacy_ms(del_ts),
                    ..Default::default()
                });
        }
    }

    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_HIGHLIGHTS, peer_marks, force_scan) {
            continue;
        }
        if let Some(remote) = fetch_gz_domain::<HighlightsDomain>(
            client,
            &device_domain_path(pid, DOMAIN_HIGHLIGHTS),
        )
        .await?
        {
            merged = merge_highlights(&merged, &remote);
            got_remote = true;
        }
    }
    if got_remote {
        let mut applied = 0usize;
        let db = state.rss_db.lock();
        for h in merged.items.values() {
            if !h.deleted_hlc.is_zero() && h.deleted_hlc >= h.updated_hlc {
                let _ = db.record_sync_tombstone("highlight", &h.id, h.deleted_hlc.as_ms());
                let _ = db.delete_highlight_raw(&h.id);
                applied += 1;
                continue;
            }
            if local.items.get(&h.id) != Some(h) && !h.quote_orig.is_empty() {
                let _ = db.insert_highlight(&synced_to_highlight_item(h, "", ""));
                applied += 1;
            }
        }
        report.highlights_synced = applied;
    }
    put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_HIGHLIGHTS),
        &merged,
        DOMAIN_HIGHLIGHTS,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await
}

// ── 5. Vocabulary ────────────────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
async fn sync_v2_vocab(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local = VocabDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        words: BTreeMap::new(),
        known_words: BTreeMap::new(),
    };
    {
        if let Ok(vbook) = vocab::load_book(&state.subcast) {
            for w in vbook.words.into_values() {
                let key = w.word.trim().to_ascii_lowercase();
                if key.is_empty() {
                    continue;
                }
                let fsrs_json = serde_json::to_value(&w).unwrap_or(Value::Null);
                let act = w.card.last_review.unwrap_or(w.contexts.first().map(|c| c.added).unwrap_or(0));
                local.words.insert(
                    key,
                    SyncedVocabWord {
                        word: w.word,
                        meaning: w.meaning,
                        context: w.contexts.first().map(|c| c.sentence.clone()).unwrap_or(w.sentence),
                        source_key: w.contexts.first().map(|c| c.episode_id.clone()).unwrap_or(w.episode_id),
                        source_title: w.contexts.first().and_then(|c| c.show_title.clone()).unwrap_or_default(),
                        reps: i64::from(w.card.reps),
                        last_review_at: w.card.last_review.unwrap_or(0),
                        fsrs_json,
                        updated_hlc: Hlc::from_legacy_ms(act),
                        deleted_hlc: Hlc::zero(),
                    },
                );
            }
        }
    }
    {
        let db = state.rss_db.lock();
        if let Ok(known) = db.list_all_known_words_raw() {
            for (lemma, cts) in known {
                local
                    .known_words
                    .insert(lemma.to_ascii_lowercase(), Lww::new(true, Hlc::from_legacy_ms(cts)));
            }
        }
    }

    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_VOCAB, peer_marks, force_scan) {
            continue;
        }
        if let Some(remote) =
            fetch_gz_domain::<VocabDomain>(client, &device_domain_path(pid, DOMAIN_VOCAB)).await?
        {
            merged = merge_vocab(&merged, &remote);
            got_remote = true;
        }
    }
    if got_remote {
        let mut applied = 0usize;
        {
            let mut to_upsert: Vec<vocab::Word> = Vec::new();
            for (k, sw) in &merged.words {
                if !sw.deleted_hlc.is_zero() && sw.deleted_hlc >= sw.updated_hlc {
                    continue;
                }
                if local.words.get(k) != Some(sw) {
                    if let Ok(mut w) = serde_json::from_value::<vocab::Word>(sw.fsrs_json.clone()) {
                        if w.word.is_empty() {
                            w.word = sw.word.clone();
                        }
                        to_upsert.push(w);
                    }
                }
            }
            if !to_upsert.is_empty() {
                let count = to_upsert.len();
                let _ = vocab::mutate_book(&state.subcast, |book| {
                    for w in to_upsert {
                        book.words.insert(w.id.clone(), w);
                    }
                    Ok(())
                });
                applied += count;
            }
        }
        {
            let db = state.rss_db.lock();
            for (lemma, lww) in &merged.known_words {
                if lww.value && local.known_words.get(lemma) != Some(lww) {
                    let _ = db.upsert_known_word_raw(lemma, lww.hlc.as_ms());
                    applied += 1;
                }
            }
        }
        report.vocab_synced = applied;
    }
    put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_VOCAB),
        &merged,
        DOMAIN_VOCAB,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await
}

// ── 6. Transcripts / Subtitles (Dual-Track Blobs) ────────────────────────────

#[allow(clippy::too_many_arguments)]
async fn sync_v2_transcripts(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local_index = TranscriptsIndexDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        entries: BTreeMap::new(),
    };
    let mut local_ep_by_key: HashMap<String, media_model::Episode> = HashMap::new();
    let mut local_blobs: HashMap<String, TranscriptBlob> = HashMap::new();

    {
        let conn = state.subcast.db.lock();
        let eps = media_db::list_episodes(&conn, None, 5000).unwrap_or_default();
        for ep in eps {
            let Some(ep_key) = map_episode_key(&ep) else {
                continue;
            };
            local_ep_by_key.insert(ep_key.clone(), ep.clone());
            let Some(tr) = media_db::get_transcript(&conn, &ep.id).ok().flatten() else {
                continue;
            };
            if tr.segments.is_empty() {
                continue;
            }
            let zh_raw = media_db::get_blob(&conn, &ep.id, "zh").ok().flatten();
            let mut translations = BTreeMap::new();
            let mut translation_langs = BTreeMap::new();
            let tr_hlc = Hlc::from_legacy_ms(ep.published.unwrap_or(1));
            if let Some(ref raw) = zh_raw {
                let items: Vec<String> = serde_json::from_str::<Vec<String>>(raw)
                    .or_else(|_| {
                        serde_json::from_str::<Value>(raw).map(|v| {
                            v["items"]
                                .as_array()
                                .map(|arr| {
                                    arr.iter()
                                        .map(|x| x.as_str().unwrap_or("").to_string())
                                        .collect()
                                })
                                .unwrap_or_default()
                        })
                    })
                    .unwrap_or_default();
                if !items.is_empty() {
                    translations.insert(
                        "zh-CN".to_string(),
                        TranscriptTranslationTrack {
                            lang: "zh-CN".to_string(),
                            items,
                            edited_by_user: false,
                            model_tier: 1,
                            updated_hlc: tr_hlc.clone(),
                        },
                    );
                    translation_langs.insert("zh-CN".to_string(), tr_hlc.clone());
                }
            }
            let tier = match tr.source.as_str() {
                "user" | "manual" => 4,
                "rss" | "official" | "youtube" => 3,
                "cloud" | "whisper" | "cohere" => 2,
                _ => 1,
            };
            let track_id = format!("t{}", &sha1_hex(tr.source.as_bytes())[..8]);
            let blob = TranscriptBlob {
                version: PROTOCOL_VERSION,
                ep_key: ep_key.clone(),
                track_id: track_id.clone(),
                language: tr.language.clone(),
                source: tr.source.clone(),
                edited_by_user: tier == 4,
                model_tier: tier,
                updated_hlc: tr_hlc.clone(),
                cues: tr
                    .segments
                    .iter()
                    .map(|s| TranscriptCue {
                        start: s.start,
                        end: s.end,
                        text: s.text.clone(),
                        speaker: s.speaker.clone(),
                    })
                    .collect(),
                translations,
            };
            let bpath = transcript_blob_path(&ep_key, &track_id);
            let gz = encode_json_gz(&blob)?;
            let bhash = sha256_hex(&gz);
            local_index.entries.insert(
                ep_key.clone(),
                SyncedTranscriptRef {
                    ep_key: ep_key.clone(),
                    title: ep.title,
                    show_title: ep.show_title.unwrap_or_default(),
                    media_url: ep.audio_url.unwrap_or_default(),
                    duration_sec: ep.duration.unwrap_or(0.0),
                    track_id,
                    blob_path: bpath,
                    blob_hash: bhash,
                    language: tr.language,
                    source: tr.source,
                    cue_count: tr.segments.len(),
                    has_zh: zh_raw.is_some(),
                    edited_by_user: tier == 4,
                    model_tier: tier,
                    updated_hlc: tr_hlc,
                    translation_langs,
                },
            );
            local_blobs.insert(ep_key, blob);
        }
    }

    // Upload changed local transcript blobs
    let mut uploaded_blob = false;
    for (ep_key, tref) in &local_index.entries {
        let cache_key = format!("tr_blob:{ep_key}");
        if own_hashes.get(&cache_key).map(String::as_str) == Some(tref.blob_hash.as_str()) {
            continue;
        }
        if let Some(blob) = local_blobs.get(ep_key) {
            let gz = encode_json_gz(blob)?;
            client
                .put_bytes(&tref.blob_path, gz, "application/gzip")
                .await?;
            own_hashes.insert(cache_key, tref.blob_hash.clone());
            uploaded_blob = true;
        }
    }

    // Merge remote transcript indexes and pull missing/better blobs
    let mut merged_index = local_index.clone();
    let mut remote_candidates: Vec<SyncedTranscriptRef> = Vec::new();
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_TRANSCRIPTS_INDEX, peer_marks, force_scan)
        {
            continue;
        }
        if let Some(remote) = fetch_gz_domain::<TranscriptsIndexDomain>(
            client,
            &device_domain_path(pid, DOMAIN_TRANSCRIPTS_INDEX),
        )
        .await?
        {
            for r in remote.entries.values() {
                remote_candidates.push(r.clone());
            }
            merged_index = merge_transcripts_index(&merged_index, &remote);
        }
    }

    let mut applied = 0usize;
    for rref in remote_candidates {
        let local_ref = local_index.entries.get(&rref.ep_key);
        let need_pull = match local_ref {
            None => true,
            Some(lr) => {
                should_replace_transcript_ref(lr, &rref) || (rref.has_zh && !lr.has_zh)
            }
        };
        if !need_pull || rref.blob_path.is_empty() {
            continue;
        }
        let Some(rblob) = fetch_gz_domain::<TranscriptBlob>(client, &rref.blob_path).await? else {
            continue;
        };
        let final_blob = if let Some(lblob) = local_blobs.get(&rref.ep_key) {
            merge_transcript_blobs(lblob, &rblob)
        } else {
            rblob
        };
        if final_blob.cues.is_empty() {
            continue;
        }
        let ep_id = if let Some(ep) = local_ep_by_key.get(&rref.ep_key) {
            ep.id.clone()
        } else {
            continue;
        };
        let tr = media_model::Transcript {
            episode_id: ep_id.clone(),
            source: if final_blob.source.is_empty() {
                "cloud".to_string()
            } else {
                final_blob.source.clone()
            },
            language: if final_blob.language.is_empty() {
                "auto".to_string()
            } else {
                final_blob.language.clone()
            },
            segments: final_blob
                .cues
                .iter()
                .map(|c| media_model::Segment {
                    start: c.start,
                    end: c.end,
                    text: c.text.clone(),
                    words: None,
                    speaker: c.speaker.clone(),
                })
                .collect(),
        };
        let conn = state.subcast.db.lock();
        if media_db::save_transcript(&conn, &tr).is_ok() {
            if let Some(zh) = final_blob.translations.get("zh-CN") {
                if !zh.items.is_empty() {
                    if let Ok(zh_json) = serde_json::to_string(&zh.items) {
                        let _ = media_db::set_blob(&conn, &ep_id, "zh", &zh_json);
                    }
                }
            }
            applied += 1;
        }
    }
    report.transcripts_synced = applied;

    // Persist merged index so transcripts for episodes not yet fetched locally can be pulled later.
    if !merged_index.entries.is_empty() {
        if let Ok(raw) = serde_json::to_string(&merged_index) {
            let _ = state.rss_db.lock().set_kv(KV_REMOTE_TRANSCRIPTS, &raw);
        }
    }

    let pushed_idx = put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_TRANSCRIPTS_INDEX),
        &merged_index,
        DOMAIN_TRANSCRIPTS_INDEX,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await?;
    Ok(uploaded_blob || pushed_idx)
}

// ── 7. Clips / Private Full-Text Articles ────────────────────────────────────

#[allow(clippy::too_many_arguments)]
async fn sync_v2_clips(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local_index = ClipsIndexDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        entries: BTreeMap::new(),
    };
    let mut blobs_to_upload: Vec<(SyncedClipRef, ClipBlob)> = Vec::new();
    {
        let db = state.rss_db.lock();
        if let Ok(bms) = db.list_all_bookmarks_raw() {
            for (aid, saved_at, _) in bms.into_iter().take(300) {
                let Ok(Some(art)) = db.get_article(&aid) else {
                    continue;
                };
                let html = art.content_html.clone().unwrap_or_default();
                let md = art.rewrite_body.clone().unwrap_or_default();
                if html.trim().is_empty() && md.trim().is_empty() {
                    continue;
                }
                let key = if !art.link.trim().is_empty() {
                    canonical_feed_key(&art.link)
                } else {
                    art.id.clone()
                };
                let content_hash = sha256_hex(format!("{html}\n{md}").as_bytes());
                let bpath = clip_blob_path(&content_hash);
                let cref = SyncedClipRef {
                    key: key.clone(),
                    url: art.link.clone(),
                    title: art.title.clone(),
                    source_name: art.source_name.clone(),
                    published_at: art.published_ts,
                    content_hash: content_hash.clone(),
                    blob_path: bpath,
                    summary: art.summary.clone(),
                    updated_hlc: Hlc::from_legacy_ms(saved_at.max(art.published_ts)),
                    deleted_hlc: Hlc::zero(),
                };
                let blob = ClipBlob {
                    version: PROTOCOL_VERSION,
                    key: key.clone(),
                    url: art.link,
                    title: art.title,
                    author: String::new(),
                    source_name: art.source_name,
                    published_at: art.published_ts,
                    summary: art.summary,
                    markdown: md,
                    html,
                    cover_url: art.image.unwrap_or_default(),
                    updated_hlc: cref.updated_hlc.clone(),
                };
                local_index.entries.insert(key, cref.clone());
                blobs_to_upload.push((cref, blob));
            }
        }
    }

    let mut uploaded_blob = false;
    for (cref, blob) in blobs_to_upload {
        let cache_key = format!("clip_blob:{}", cref.content_hash);
        if own_hashes.get(&cache_key).map(String::as_str) == Some(cref.content_hash.as_str()) {
            continue;
        }
        let gz = encode_json_gz(&blob)?;
        client
            .put_bytes(&cref.blob_path, gz, "application/gzip")
            .await?;
        own_hashes.insert(cache_key, cref.content_hash);
        uploaded_blob = true;
    }

    let mut merged_index = local_index.clone();
    let mut pulled = 0usize;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_CLIPS_INDEX, peer_marks, force_scan) {
            continue;
        }
        if let Some(remote) = fetch_gz_domain::<ClipsIndexDomain>(
            client,
            &device_domain_path(pid, DOMAIN_CLIPS_INDEX),
        )
        .await?
        {
            for r in remote.entries.values() {
                if !r.deleted_hlc.is_zero() && r.deleted_hlc >= r.updated_hlc {
                    continue;
                }
                if local_index.entries.contains_key(&r.key) || r.blob_path.is_empty() {
                    continue;
                }
                if let Some(blob) = fetch_gz_domain::<ClipBlob>(client, &r.blob_path).await? {
                    let aid = format!("clip-{}", &sha256_hex(blob.key.as_bytes())[..12]);
                    let has_rewrite = !blob.markdown.is_empty();
                    let art = RssArticle {
                        id: aid.clone(),
                        source_id: "local:clips".to_string(),
                        source_name: if blob.source_name.is_empty() {
                            "剪藏".to_string()
                        } else {
                            blob.source_name
                        },
                        origin: "personal".to_string(),
                        title: blob.title,
                        title_zh: None,
                        summary: blob.summary,
                        link: blob.url,
                        image: if blob.cover_url.is_empty() {
                            None
                        } else {
                            Some(blob.cover_url)
                        },
                        audio_url: None,
                        video_url: None,
                        published: None,
                        published_ts: blob.published_at,
                        content_html: if blob.html.is_empty() {
                            None
                        } else {
                            Some(blob.html)
                        },
                        rewrite_title: None,
                        rewrite_body: if has_rewrite {
                            Some(blob.markdown)
                        } else {
                            None
                        },
                        translation_md: None,
                        is_read: false,
                        is_bookmarked: true,
                        has_rewrite,
                        has_translation: false,
                        local_path: None,
                        labels: Vec::new(),
                        doc_note: None,
                        triage_status: String::new(),
                        reading_minutes: 1,
                        highlight_count: 0,
                        social_meta_json: None,
                    };
                    let mut db = state.rss_db.lock();
                    let _ = db.upsert_articles(&[art]);
                    let _ = db.upsert_bookmark_raw(&aid, blob.updated_hlc.as_ms(), None);
                    pulled += 1;
                }
            }
            merged_index = merge_clips_index(&merged_index, &remote);
        }
    }
    report.clips_synced = pulled;

    let pushed_idx = put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_CLIPS_INDEX),
        &merged_index,
        DOMAIN_CLIPS_INDEX,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await?;
    Ok(uploaded_blob || pushed_idx)
}

// ── 8. AI Reading Memory ─────────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
async fn sync_v2_memory(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let local = {
        let db = state.rss_db.lock();
        let md = db.get_sip_settings().ai_memory_markdown;
        let mts = db
            .get_kv("ai_memory_updated_at")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        MemoryDomain {
            version: PROTOCOL_VERSION,
            updated_hlc: clock.last(),
            memory_md: Lww::new(md, Hlc::from_legacy_ms(mts)),
            entries: BTreeMap::new(),
        }
    };
    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_MEMORY, peer_marks, force_scan) {
            continue;
        }
        if let Some(remote) =
            fetch_gz_domain::<MemoryDomain>(client, &device_domain_path(pid, DOMAIN_MEMORY)).await?
        {
            merged = merge_memory(&merged, &remote);
            got_remote = true;
        }
    }
    if got_remote && merged.memory_md.value != local.memory_md.value {
        let db = state.rss_db.lock();
        let mut s = db.get_sip_settings();
        s.ai_memory_markdown = merged.memory_md.value.clone();
        let _ = db.save_sip_settings(&s);
        let _ = db.set_kv("ai_memory_updated_at", &merged.memory_md.hlc.as_ms().to_string());
        report.memory_synced = true;
    }
    put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_MEMORY),
        &merged,
        DOMAIN_MEMORY,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await
}

// ── 9. Settings & Non-Local AI Config ────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
async fn sync_v2_settings(
    state: &SipState,
    client: &SyncTransport,
    device_id: &str,
    clock: &mut HlcClock,
    peer_manifests: &[(String, DeviceManifest, Option<String>)],
    peer_marks: &BTreeMap<String, PeerMark>,
    own_hashes: &mut BTreeMap<String, String>,
    own_manifest: &mut DeviceManifest,
    sync_app_settings: bool,
    sync_ai_cfg: bool,
    _ts: u64,
    force_scan: bool,
    report: &mut SyncV2Report,
) -> Result<bool> {
    let mut local = SettingsDomain {
        version: PROTOCOL_VERSION,
        updated_hlc: clock.last(),
        app_settings: BTreeMap::new(),
        ai_config: BTreeMap::new(),
    };
    if sync_app_settings {
        let db = state.rss_db.lock();
        let settings = db.get_sip_settings();
        let sts = db
            .get_kv("sip_settings_updated_at")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let shlc = Hlc::from_legacy_ms(sts);
        if let Ok(Value::Object(map)) = serde_json::to_value(&settings) {
            for &k in SYNCED_SETTINGS_ALLOWLIST {
                if let Some(v) = map.get(k) {
                    local
                        .app_settings
                        .insert(k.to_string(), Lww::new(v.clone(), shlc.clone()));
                }
            }
        }
    }
    if sync_ai_cfg {
        let stored = media_ops::get_settings(&state.subcast).unwrap_or(Value::Null);
        let shared = subcast_core::ai_sync::shared_settings(&stored);
        let ai_ts = state
            .rss_db
            .lock()
            .get_kv("sync_v2_ai_config_updated_at")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let ai_hlc = Hlc::from_legacy_ms(ai_ts);
        for (k, v) in shared {
            if k == "providers" {
                if let Some(obj) = v.as_object() {
                    let filtered: serde_json::Map<String, Value> = obj
                        .iter()
                        .filter(|(id, def)| !is_local_only_provider(id, Some(def)))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect();
                    local
                        .ai_config
                        .insert(k, Lww::new(Value::Object(filtered), ai_hlc.clone()));
                }
            } else {
                local.ai_config.insert(k, Lww::new(v, ai_hlc.clone()));
            }
        }
    }

    let mut merged = local.clone();
    let mut got_remote = false;
    for (pid, manifest, _) in peer_manifests {
        if !domain_changed_on_peer(pid, manifest, DOMAIN_SETTINGS, peer_marks, force_scan) {
            continue;
        }
        if let Some(remote) =
            fetch_gz_domain::<SettingsDomain>(client, &device_domain_path(pid, DOMAIN_SETTINGS))
                .await?
        {
            merged = merge_settings(&merged, &remote);
            got_remote = true;
        }
    }

    if got_remote {
        if sync_app_settings {
            let db = state.rss_db.lock();
            let current = db.get_sip_settings();
            if let Ok(Value::Object(mut map)) = serde_json::to_value(&current) {
                let mut changed = false;
                let mut max_ts = 0i64;
                for &k in SYNCED_SETTINGS_ALLOWLIST {
                    if let Some(lww) = merged.app_settings.get(k) {
                        if map.get(k) != Some(&lww.value) {
                            map.insert(k.to_string(), lww.value.clone());
                            changed = true;
                            max_ts = max_ts.max(lww.hlc.as_ms());
                        }
                    }
                }
                if changed {
                    if let Ok(updated) = serde_json::from_value(Value::Object(map)) {
                        let _ = db.save_sip_settings(&updated);
                        let _ = db.set_kv("sip_settings_updated_at", &max_ts.to_string());
                        report.settings_synced = true;
                    }
                }
            }
        }
        if sync_ai_cfg && !merged.ai_config.is_empty() {
            let mut stored = media_ops::get_settings(&state.subcast).unwrap_or_else(|_| json!({}));
            if let Some(obj) = stored.as_object_mut() {
                let mut changed = false;
                let mut max_ts = 0i64;
                for (k, lww) in &merged.ai_config {
                    if k == "providers" {
                        if let Some(rem_p) = lww.value.as_object() {
                            let cur_p = obj
                                .entry("providers".to_string())
                                .or_insert_with(|| json!({}));
                            if let Some(cur_obj) = cur_p.as_object_mut() {
                                for (pid, pdef) in rem_p {
                                    if !is_local_only_provider(pid, Some(pdef))
                                        && cur_obj.get(pid) != Some(pdef)
                                    {
                                        cur_obj.insert(pid.clone(), pdef.clone());
                                        changed = true;
                                        max_ts = max_ts.max(lww.hlc.as_ms());
                                    }
                                }
                            }
                        }
                    } else if obj.get(k) != Some(&lww.value) {
                        obj.insert(k.clone(), lww.value.clone());
                        changed = true;
                        max_ts = max_ts.max(lww.hlc.as_ms());
                    }
                }
                if changed {
                    let raw = serde_json::to_string(&stored)?;
                    let _ = media_db::set_setting(&state.subcast.db.lock(), "app", &raw);
                    let _ = state
                        .rss_db
                        .lock()
                        .set_kv("sync_v2_ai_config_updated_at", &max_ts.to_string());
                    report.ai_config_synced = true;
                }
            }
        }
    }

    put_gz_if_changed(
        client,
        &device_domain_path(device_id, DOMAIN_SETTINGS),
        &merged,
        DOMAIN_SETTINGS,
        own_hashes,
        &mut own_manifest.domain_hashes,
    )
    .await
}

// ── 10. Encrypted API Key Migration (`_sip/v2/keys/*.age`) ───────────────────

fn collect_syncable_desktop_keys(state: &SipState) -> Vec<KeyBundleEntry> {
    let guard = state.local_keys.lock();
    let mut entries: Vec<KeyBundleEntry> = guard
        .iter()
        .filter(|(k, v)| is_syncable_key_account(k) && !v.trim().is_empty())
        .map(|(k, v)| KeyBundleEntry {
            account: k.clone(),
            endpoint: String::new(),
            value: v.trim().to_string(),
        })
        .collect();
    entries.sort_by(|a, b| a.account.cmp(&b.account));
    entries
}

pub fn webdav_keys_preview(state: &SipState) -> Result<Value> {
    let entries = collect_syncable_desktop_keys(state);
    let accounts: Vec<String> = entries.iter().map(|e| e.account.clone()).collect();
    Ok(json!({ "count": entries.len(), "accounts": accounts }))
}

pub async fn webdav_keys_save(state: &SipState, passphrase: &str) -> Result<Value> {
    let entries = collect_syncable_desktop_keys(state);
    ensure!(!entries.is_empty(), "没有可备份的模型密钥");
    let ts = now_ms();
    let id = generate_bundle_id(ts)?;
    let bundle = KeyBundlePayload {
        format: KEY_BUNDLE_FORMAT.to_string(),
        created_at: ts as i64,
        entries,
    };
    let sealed = seal_key_bundle(&bundle, passphrase)?;
    let (cfg, password) = {
        let db = state.book_db.lock();
        (load_config(&db), get_password(state))
    };
    let client = build_transport(&cfg, &password)?;
    let _ = client.ensure_root_dir().await;
    client.ensure_dir(V2_KEYS_DIR).await?;
    let rel = key_bundle_path(&id);
    client
        .put_bytes(&rel, sealed, "application/octet-stream")
        .await?;
    Ok(json!({
        "id": id,
        "count": bundle.entries.len(),
        "createdAt": bundle.created_at,
        "path": rel,
    }))
}

pub async fn webdav_keys_list(state: &SipState) -> Result<Value> {
    let (cfg, password) = {
        let db = state.book_db.lock();
        (load_config(&db), get_password(state))
    };
    let client = build_transport(&cfg, &password)?;
    let mut files = Vec::new();
    for (dir, suffix, legacy) in [
        (V2_KEYS_DIR, ".age", false),
        (LEGACY_KEYS_DIR, ".bin", true),
    ] {
        let Ok(entries) = client.propfind(dir, "1").await else {
            continue;
        };
        for e in entries {
            if e.is_dir {
                continue;
            }
            let Some(id) = e.name.strip_suffix(suffix) else {
                continue;
            };
            if !is_valid_device_id(id) {
                continue;
            }
            let time = i64::from_str_radix(&id[..12], 16).unwrap_or(0);
            files.push(json!({
                "id": id,
                "time": time,
                "legacy": legacy,
            }));
        }
    }
    files.sort_by_key(|v| std::cmp::Reverse(v["time"].as_i64().unwrap_or(0)));
    Ok(json!({ "files": files }))
}

pub async fn webdav_keys_restore(
    state: &SipState,
    bundle_id: &str,
    passphrase: &str,
    legacy: bool,
) -> Result<Value> {
    ensure!(is_valid_device_id(bundle_id), "无效的密钥备份编号");
    let (cfg, password) = {
        let db = state.book_db.lock();
        (load_config(&db), get_password(state))
    };
    let client = build_transport(&cfg, &password)?;
    let rel = if legacy {
        format!("{LEGACY_KEYS_DIR}/{bundle_id}.bin")
    } else {
        key_bundle_path(bundle_id)
    };
    let Some((bytes, _)) = client.get_bytes(&rel).await? else {
        return Err(anyhow!("找不到该密钥备份文件"));
    };
    let bundle = unseal_key_bundle(&bytes, passphrase)?;
    let mut added = 0usize;
    let mut skipped = 0usize;
    let mut updates: Vec<(String, String)> = Vec::new();
    {
        let existing = state.local_keys.lock();
        for e in &bundle.entries {
            if !is_syncable_key_account(&e.account) {
                skipped += 1;
                continue;
            }
            let already = existing
                .get(&e.account)
                .is_some_and(|v| !v.trim().is_empty());
            if already {
                skipped += 1;
            } else {
                updates.push((e.account.clone(), e.value.clone()));
                added += 1;
            }
        }
    }
    if !updates.is_empty() {
        let refs: Vec<(&str, &str)> = updates
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        state.set_local_api_keys(&refs)?;
    }
    Ok(json!({ "added": added, "skipped": skipped }))
}

/// Download a book binary with streaming + NFC filename fallback (used by both v1 and v2 books).
pub async fn download_book_streaming_nfc(
    state: &SipState,
    client: &SyncTransport,
    book: &BookItem,
) -> Result<BookItem> {
    let resolved = client
        .resolve_remote_path_nfc(&book.remote_path)
        .await
        .ok_or_else(|| anyhow!("WebDAV 上找不到原件：{}", book.remote_path))?;
    let books_dir = state.book_db.lock().books_dir();
    std::fs::create_dir_all(&books_dir)?;
    let hint_hash = if book.file_hash.is_empty() {
        "tmp000000"
    } else {
        book.file_hash.as_str()
    };
    let tmp_target = books_dir.join(format!(".sip_dl_{}.{}", &hint_hash[..8.min(hint_hash.len())], book.format));
    let fetched = client.get_file_streaming(&resolved, &tmp_target).await?;
    if fetched.is_none() {
        return Err(anyhow!("WebDAV 上找不到原件：{}", book.remote_path));
    }
    let bytes = std::fs::read(&tmp_target)?;
    let hash = sha256_bytes(&bytes);
    let file_size = bytes.len() as i64;
    drop(bytes);

    let target = choose_local_book_path(&books_dir, &book.file_name, &book.format, &hash);
    if target != tmp_target {
        std::fs::rename(&tmp_target, &target)?;
    }
    let target_str = target.to_string_lossy().to_string();

    let db = state.book_db.lock();
    if book.file_hash.is_empty() {
        if let Some(existing) = db.find_by_hash(&hash)? {
            if existing.id != book.id {
                db.update_book_sync_fields(
                    &existing.id,
                    "synced",
                    &resolved,
                    Some(&target_str),
                    Some(&hash),
                    Some(file_size),
                )?;
                let _ = db.delete_book_from_sync(&book.id);
                db.mark_sync_dirty();
                return db
                    .get_book(&existing.id)?
                    .ok_or_else(|| anyhow!("同步后读取书籍失败"));
            }
        }
    }
    db.update_book_sync_fields(
        &book.id,
        "synced",
        &resolved,
        Some(&target_str),
        Some(&hash),
        Some(file_size),
    )?;
    if book.file_hash.is_empty() {
        db.mark_sync_dirty();
    }
    db.get_book(&book.id)?
        .ok_or_else(|| anyhow!("下载后读取书籍失败"))
}
