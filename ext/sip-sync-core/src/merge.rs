//! [INPUT]: Two domain snapshots (local and remote) with HLC metadata.
//! [OUTPUT]: Commutative, associative, idempotent deterministic mergers for every sip-sync-v2 domain.
//! [POS]: Core CRDT/LWW-Element-Set semantic merge engine shared identically by desktop and mobile.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::hlc::{merge_lww, Hlc};
use crate::schema::*;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

fn max_hlc(a: &Hlc, b: &Hlc) -> Hlc {
    if b > a {
        b.clone()
    } else {
        a.clone()
    }
}

// ── 1. Books Catalog & Notes ─────────────────────────────────────────────────

pub fn merge_book_entry(a: &SyncedBookEntry, b: &SyncedBookEntry) -> SyncedBookEntry {
    let mut out = a.clone();
    if out.file_hash.is_empty() {
        out.file_hash = b.file_hash.clone();
    }
    // Preserve first non-empty immutable remote_path (prefer non-empty older/canonical path cleanly)
    if out.remote_path.is_empty() {
        out.remote_path = b.remote_path.clone();
    } else if !b.remote_path.is_empty() && b.added_hlc < out.added_hlc && !b.added_hlc.is_zero() {
        out.remote_path = b.remote_path.clone();
    }
    if out.file_name.is_empty() {
        out.file_name = b.file_name.clone();
    }
    if out.format.is_empty() {
        out.format = b.format.clone();
    }
    if out.file_size <= 0 {
        out.file_size = b.file_size;
    }
    if out.cover_hash.is_empty() && !b.cover_hash.is_empty() {
        out.cover_hash = b.cover_hash.clone();
        out.cover_ext = b.cover_ext.clone();
    }
    out.is_starter = out.is_starter || b.is_starter;
    out.added_hlc = max_hlc(&out.added_hlc, &b.added_hlc);
    out.shelf_hidden_hlc = max_hlc(&out.shelf_hidden_hlc, &b.shelf_hidden_hlc);
    out.blob_purged_hlc = max_hlc(&out.blob_purged_hlc, &b.blob_purged_hlc);

    // Metadata fields follow meta_hlc
    if b.meta_hlc > out.meta_hlc {
        out.title = b.title.clone();
        out.author = b.author.clone();
        out.language = b.language.clone();
        out.description = b.description.clone();
        out.tags = b.tags.clone();
        out.publisher = b.publisher.clone();
        out.isbn = b.isbn.clone();
        out.rating = b.rating;
        out.meta_hlc = b.meta_hlc.clone();
    } else if b.meta_hlc == out.meta_hlc {
        if out.title.is_empty() {
            out.title = b.title.clone();
        }
        if out.author.is_empty() {
            out.author = b.author.clone();
        }
        if out.tags.is_empty() {
            out.tags = b.tags.clone();
        }
    }

    // Progress fields follow progress_hlc (reading_seconds is monotonic max)
    out.reading_seconds = out.reading_seconds.max(b.reading_seconds);
    out.last_read_at = out.last_read_at.max(b.last_read_at);
    if b.progress_hlc > out.progress_hlc {
        out.status = b.status.clone();
        out.progress_fraction = b.progress_fraction;
        out.last_page = b.last_page;
        out.total_pages = b.total_pages.max(out.total_pages);
        out.current_chapter = b.current_chapter.clone();
        out.anchor = b.anchor.clone();
        out.progress_hlc = b.progress_hlc.clone();
    } else if out.anchor.is_none() && b.anchor.is_some() {
        out.anchor = b.anchor.clone();
    }
    out
}

pub fn merge_books_catalog(a: &BooksCatalogDomain, b: &BooksCatalogDomain) -> BooksCatalogDomain {
    let mut books = a.books.clone();
    for (hash, entry) in &b.books {
        books
            .entry(hash.clone())
            .and_modify(|existing| *existing = merge_book_entry(existing, entry))
            .or_insert_with(|| entry.clone());
    }
    BooksCatalogDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        books,
    }
}

pub fn is_book_visible_on_shelf(entry: &SyncedBookEntry) -> bool {
    let deleted = max_hlc(&entry.shelf_hidden_hlc, &entry.blob_purged_hlc);
    if deleted.is_zero() {
        return true;
    }
    entry.added_hlc > deleted || entry.progress_hlc > deleted
}

pub fn merge_highlight(a: &SyncedHighlight, b: &SyncedHighlight) -> SyncedHighlight {
    let base = if b.updated_hlc > a.updated_hlc { b } else { a };
    let other = if b.updated_hlc > a.updated_hlc { a } else { b };
    let mut out = base.clone();
    if out.quote_orig.is_empty() {
        out.quote_orig = other.quote_orig.clone();
    }
    if out.quote_zh.is_empty() {
        out.quote_zh = other.quote_zh.clone();
    }
    if out.anchor.is_none() {
        out.anchor = other.anchor.clone();
    }
    if out.cue_start_sec.is_none() {
        out.cue_start_sec = other.cue_start_sec;
        out.cue_end_sec = other.cue_end_sec;
    }
    if b.note_hlc > a.note_hlc {
        out.note = b.note.clone();
        out.note_hlc = b.note_hlc.clone();
    } else {
        out.note = a.note.clone();
        out.note_hlc = a.note_hlc.clone();
    }
    if b.color_hlc > a.color_hlc {
        out.color = b.color.clone();
        out.color_hlc = b.color_hlc.clone();
    } else {
        out.color = a.color.clone();
        out.color_hlc = a.color_hlc.clone();
    }
    if b.style_hlc > a.style_hlc {
        out.style = b.style.clone();
        out.style_hlc = b.style_hlc.clone();
    } else {
        out.style = a.style.clone();
        out.style_hlc = a.style_hlc.clone();
    }
    if b.tags_hlc > a.tags_hlc {
        out.tags = b.tags.clone();
        out.tags_hlc = b.tags_hlc.clone();
    } else {
        out.tags = a.tags.clone();
        out.tags_hlc = a.tags_hlc.clone();
    }
    out.created_at = match (a.created_at, b.created_at) {
        (0, x) | (x, 0) => x,
        (x, y) => x.min(y),
    };
    out.updated_hlc = max_hlc(&a.updated_hlc, &b.updated_hlc);
    out.deleted_hlc = max_hlc(&a.deleted_hlc, &b.deleted_hlc);
    out
}

pub fn merge_book_notes(a: &BookNotesDomain, b: &BookNotesDomain) -> BookNotesDomain {
    let mut bookmarks = a.bookmarks.clone();
    for (id, bm) in &b.bookmarks {
        bookmarks
            .entry(id.clone())
            .and_modify(|ex| {
                let mut merged = if bm.updated_hlc > ex.updated_hlc {
                    bm.clone()
                } else {
                    ex.clone()
                };
                if merged.anchor.is_none() {
                    merged.anchor = ex.anchor.clone().or_else(|| bm.anchor.clone());
                }
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &bm.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &bm.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| bm.clone());
    }

    let mut highlights = a.highlights.clone();
    for (id, hl) in &b.highlights {
        highlights
            .entry(id.clone())
            .and_modify(|ex| *ex = merge_highlight(ex, hl))
            .or_insert_with(|| hl.clone());
    }

    let mut chats = a.chats.clone();
    for (id, ch) in &b.chats {
        chats
            .entry(id.clone())
            .and_modify(|ex| {
                let mut merged = if ch.updated_hlc > ex.updated_hlc
                    || (ch.updated_hlc == ex.updated_hlc && ch.turns.len() > ex.turns.len())
                {
                    ch.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &ch.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &ch.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| ch.clone());
    }

    let mut pdf_annotations = a.pdf_annotations.clone();
    for (k, v) in &b.pdf_annotations {
        pdf_annotations
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    BookNotesDomain {
        version: a.version.max(b.version),
        file_hash: if !a.file_hash.is_empty() {
            a.file_hash.clone()
        } else {
            b.file_hash.clone()
        },
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        bookmarks,
        highlights,
        chats,
        draft_text: merge_lww(&a.draft_text, &b.draft_text),
        pdf_annotations,
    }
}

// ── 2. Subscriptions & Lossless 2-Level Folders ──────────────────────────────

pub fn is_folder_alive(f: &SyncedFolder) -> bool {
    f.deleted_hlc.is_zero() || f.updated_hlc > f.deleted_hlc
}

/// Sanitize folder hierarchy: strictly at most 2 levels, no self-parent, no dangling parent, no cycles.
pub fn sanitize_folders(folders: &mut BTreeMap<String, SyncedFolder>) {
    let alive: HashSet<String> = folders
        .iter()
        .filter(|(_, f)| is_folder_alive(f))
        .map(|(k, _)| k.clone())
        .collect();
    let parents_snapshot: BTreeMap<String, Option<String>> = folders
        .iter()
        .map(|(k, f)| (k.clone(), f.parent.clone()))
        .collect();

    for (name, folder) in folders.iter_mut() {
        let Some(ref p) = folder.parent else {
            continue;
        };
        if p.is_empty() || p == name || !alive.contains(p) {
            folder.parent = None;
            continue;
        }
        // Strictly cap at 2 levels: if parent itself has a valid parent, promote current to root.
        if let Some(Some(grandparent)) = parents_snapshot.get(p) {
            if !grandparent.is_empty() && grandparent != p && alive.contains(grandparent) {
                folder.parent = None;
            }
        }
    }
}

pub fn merge_subscriptions(a: &SubscriptionsDomain, b: &SubscriptionsDomain) -> SubscriptionsDomain {
    let mut feeds = a.feeds.clone();
    for (k, incoming) in &b.feeds {
        feeds
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                if incoming.folder_hlc > ex.folder_hlc {
                    merged.folder = incoming.folder.clone();
                    merged.folder_hlc = incoming.folder_hlc.clone();
                } else {
                    merged.folder = ex.folder.clone();
                    merged.folder_hlc = ex.folder_hlc.clone();
                }
                if merged.url.is_empty() {
                    merged.url = ex.url.clone();
                }
                if merged.id.is_empty() {
                    merged.id = ex.id.clone();
                }
                if merged.title.is_empty() {
                    merged.title = if !ex.title.is_empty() {
                        ex.title.clone()
                    } else {
                        incoming.title.clone()
                    };
                }
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    let mut media_shows = a.media_shows.clone();
    for (k, incoming) in &b.media_shows {
        media_shows
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    let mut qiaomu_overrides = a.qiaomu_overrides.clone();
    for (k, incoming) in &b.qiaomu_overrides {
        qiaomu_overrides
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    // Lossless folder merge: parent_hlc and order_hlc are tracked independently so a
    // single-level mobile device creating/touching a folder never wipes desktop parent links.
    let mut folders = a.folders.clone();
    for (name, incoming) in &b.folders {
        folders
            .entry(name.clone())
            .and_modify(|ex| {
                let (parent, parent_hlc) = if incoming.parent_hlc > ex.parent_hlc {
                    (incoming.parent.clone(), incoming.parent_hlc.clone())
                } else {
                    (ex.parent.clone(), ex.parent_hlc.clone())
                };
                let (order, order_hlc) = if incoming.order_hlc > ex.order_hlc {
                    (incoming.order, incoming.order_hlc.clone())
                } else {
                    (ex.order, ex.order_hlc.clone())
                };
                *ex = SyncedFolder {
                    name: name.clone(),
                    parent,
                    order,
                    parent_hlc,
                    order_hlc,
                    updated_hlc: max_hlc(&ex.updated_hlc, &incoming.updated_hlc),
                    deleted_hlc: max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc),
                };
            })
            .or_insert_with(|| incoming.clone());
    }
    sanitize_folders(&mut folders);

    let mut media_show_groups = a.media_show_groups.clone();
    for (k, v) in &b.media_show_groups {
        media_show_groups
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut media_show_names = a.media_show_names.clone();
    for (k, v) in &b.media_show_names {
        media_show_names
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut subscription_order = a.subscription_order.clone();
    for (k, v) in &b.subscription_order {
        subscription_order
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    SubscriptionsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        feeds,
        media_shows,
        qiaomu_overrides,
        folders,
        media_show_groups,
        media_show_names,
        subscription_order,
    }
}

// ── 3. Reading & Playback State ──────────────────────────────────────────────

pub fn merge_reading_state(a: &ReadingStateDomain, b: &ReadingStateDomain) -> ReadingStateDomain {
    let mut articles = a.articles.clone();
    for (k, incoming) in &b.articles {
        articles
            .entry(k.clone())
            .and_modify(|ex| {
                if incoming.read_hlc > ex.read_hlc {
                    ex.is_read = incoming.is_read;
                    ex.read_hlc = incoming.read_hlc.clone();
                }
                if incoming.saved_hlc > ex.saved_hlc {
                    ex.is_saved = incoming.is_saved;
                    ex.saved_hlc = incoming.saved_hlc.clone();
                }
                if incoming.progress_hlc > ex.progress_hlc {
                    ex.progress_fraction = incoming.progress_fraction;
                    ex.progress_hlc = incoming.progress_hlc.clone();
                }
                if ex.title.is_empty() {
                    ex.title = incoming.title.clone();
                }
                if ex.source_title.is_empty() {
                    ex.source_title = incoming.source_title.clone();
                }
                if ex.url.is_empty() {
                    ex.url = incoming.url.clone();
                }
            })
            .or_insert_with(|| incoming.clone());
    }

    let mut episodes = a.episodes.clone();
    for (k, incoming) in &b.episodes {
        episodes
            .entry(k.clone())
            .and_modify(|ex| {
                if incoming.updated_hlc > ex.updated_hlc {
                    ex.progress_sec = incoming.progress_sec;
                    ex.duration_sec = incoming.duration_sec.max(ex.duration_sec);
                    ex.completed = incoming.completed;
                    ex.updated_hlc = incoming.updated_hlc.clone();
                } else {
                    ex.duration_sec = ex.duration_sec.max(incoming.duration_sec);
                }
            })
            .or_insert_with(|| incoming.clone());
    }

    ReadingStateDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        articles,
        episodes,
    }
}

// ── 4. Cross-Modal Highlights ────────────────────────────────────────────────

pub fn merge_highlights(a: &HighlightsDomain, b: &HighlightsDomain) -> HighlightsDomain {
    let mut items = a.items.clone();
    for (id, hl) in &b.items {
        items
            .entry(id.clone())
            .and_modify(|ex| *ex = merge_highlight(ex, hl))
            .or_insert_with(|| hl.clone());
    }
    HighlightsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        items,
    }
}

// ── 5. Vocabulary ────────────────────────────────────────────────────────────

pub fn merge_vocab(a: &VocabDomain, b: &VocabDomain) -> VocabDomain {
    let mut words = a.words.clone();
    for (k, incoming) in &b.words {
        words
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.last_review_at > ex.last_review_at
                    || (incoming.last_review_at == ex.last_review_at
                        && incoming.updated_hlc > ex.updated_hlc)
                {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                if merged.meaning.is_empty() {
                    merged.meaning = if !ex.meaning.is_empty() {
                        ex.meaning.clone()
                    } else {
                        incoming.meaning.clone()
                    };
                }
                if merged.context.is_empty() {
                    merged.context = if !ex.context.is_empty() {
                        ex.context.clone()
                    } else {
                        incoming.context.clone()
                    };
                }
                merged.reps = ex.reps.max(incoming.reps);
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }

    let mut known_words = a.known_words.clone();
    for (k, v) in &b.known_words {
        known_words
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    VocabDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        words,
        known_words,
    }
}

// ── 6. Transcripts Index & Dual-Track Blobs ──────────────────────────────────

fn transcript_rank<'a>(
    edited: bool,
    tier: u8,
    hlc: &'a Hlc,
) -> (u8, u8, &'a Hlc) {
    (u8::from(edited), tier, hlc)
}

pub fn should_replace_transcript_ref(
    existing: &SyncedTranscriptRef,
    candidate: &SyncedTranscriptRef,
) -> bool {
    transcript_rank(
        candidate.edited_by_user,
        candidate.model_tier,
        &candidate.updated_hlc,
    ) > transcript_rank(
        existing.edited_by_user,
        existing.model_tier,
        &existing.updated_hlc,
    )
}

pub fn merge_transcripts_index(
    a: &TranscriptsIndexDomain,
    b: &TranscriptsIndexDomain,
) -> TranscriptsIndexDomain {
    let mut entries = a.entries.clone();
    for (ep_key, incoming) in &b.entries {
        entries
            .entry(ep_key.clone())
            .and_modify(|ex| {
                let mut merged = if should_replace_transcript_ref(ex, incoming) {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                // Merge translation_langs map independently so zh translation from one device
                // and original transcript from another both survive.
                merged.has_zh = ex.has_zh || incoming.has_zh;
                for (lang, hlc) in &ex.translation_langs {
                    merged
                        .translation_langs
                        .entry(lang.clone())
                        .and_modify(|cur| *cur = max_hlc(cur, hlc))
                        .or_insert_with(|| hlc.clone());
                }
                for (lang, hlc) in &incoming.translation_langs {
                    merged
                        .translation_langs
                        .entry(lang.clone())
                        .and_modify(|cur| *cur = max_hlc(cur, hlc))
                        .or_insert_with(|| hlc.clone());
                }
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }
    TranscriptsIndexDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        entries,
    }
}

pub fn merge_transcript_blobs(a: &TranscriptBlob, b: &TranscriptBlob) -> TranscriptBlob {
    let pick_b = transcript_rank(b.edited_by_user, b.model_tier, &b.updated_hlc)
        > transcript_rank(a.edited_by_user, a.model_tier, &a.updated_hlc);
    let mut out = if pick_b { b.clone() } else { a.clone() };
    let other = if pick_b { a } else { b };
    if out.cues.is_empty() && !other.cues.is_empty() {
        out.cues = other.cues.clone();
        out.language = other.language.clone();
        out.source = other.source.clone();
    }
    // Merge per-language translation tracks independently.
    for (lang, track) in &other.translations {
        out.translations
            .entry(lang.clone())
            .and_modify(|cur| {
                if transcript_rank(track.edited_by_user, track.model_tier, &track.updated_hlc)
                    > transcript_rank(cur.edited_by_user, cur.model_tier, &cur.updated_hlc)
                    || (cur.items.is_empty() && !track.items.is_empty())
                {
                    *cur = track.clone();
                }
            })
            .or_insert_with(|| track.clone());
    }
    out
}

// ── 7. Clips Index ───────────────────────────────────────────────────────────

pub fn merge_clips_index(a: &ClipsIndexDomain, b: &ClipsIndexDomain) -> ClipsIndexDomain {
    let mut entries = a.entries.clone();
    for (k, incoming) in &b.entries {
        entries
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }
    ClipsIndexDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        entries,
    }
}

// ── 8. Memory ────────────────────────────────────────────────────────────────

pub fn merge_memory(a: &MemoryDomain, b: &MemoryDomain) -> MemoryDomain {
    let mut entries = a.entries.clone();
    for (k, incoming) in &b.entries {
        entries
            .entry(k.clone())
            .and_modify(|ex| {
                let mut merged = if incoming.updated_hlc > ex.updated_hlc {
                    incoming.clone()
                } else {
                    ex.clone()
                };
                merged.updated_hlc = max_hlc(&ex.updated_hlc, &incoming.updated_hlc);
                merged.deleted_hlc = max_hlc(&ex.deleted_hlc, &incoming.deleted_hlc);
                *ex = merged;
            })
            .or_insert_with(|| incoming.clone());
    }
    MemoryDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        memory_md: merge_lww(&a.memory_md, &b.memory_md),
        entries,
    }
}

// ── 9. Settings & Non-Local AI Config ────────────────────────────────────────

pub fn is_local_only_provider(id: &str, def: Option<&Value>) -> bool {
    if id.starts_with("agent:") || id.starts_with("cli-") {
        return true;
    }
    let Some(obj) = def.and_then(Value::as_object) else {
        return false;
    };
    if obj.get("protocol").and_then(Value::as_str) == Some("cli")
        || obj.get("group").and_then(Value::as_str) == Some("local")
    {
        return true;
    }
    let url = obj
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    ["://localhost", "://127.0.0.1", "://0.0.0.0", "://[::1]"]
        .iter()
        .any(|h| url.contains(h))
}

pub fn merge_settings(a: &SettingsDomain, b: &SettingsDomain) -> SettingsDomain {
    let mut app_settings = a.app_settings.clone();
    for (k, v) in &b.app_settings {
        app_settings
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    let mut ai_config = a.ai_config.clone();
    for (k, v) in &b.ai_config {
        ai_config
            .entry(k.clone())
            .and_modify(|ex| *ex = merge_lww(ex, v))
            .or_insert_with(|| v.clone());
    }

    SettingsDomain {
        version: a.version.max(b.version),
        updated_hlc: max_hlc(&a.updated_hlc, &b.updated_hlc),
        app_settings,
        ai_config,
    }
}
