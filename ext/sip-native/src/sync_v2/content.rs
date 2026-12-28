//! [INPUT]: 上层提供本机数据库与同步传输层。协议来自 sip-sync-core。
//! [OUTPUT]: 仅接收时跳过上传。双语字幕和剪藏正文。
//! [POS]: 索引只引用对应目录的内容。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::*;

// ── 6. Transcripts / Subtitles (Dual-Track Blobs) ────────────────────────────

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_v2_transcripts(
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
        if client.receive_only(){break}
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
        if !need_pull || !is_v2_blob_path(&rref.blob_path) || !rref.blob_path.starts_with("_sip/v2/blobs/transcripts/") {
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
pub(super) async fn sync_v2_clips(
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
        if client.receive_only(){break}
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
                if local_index.entries.contains_key(&r.key) || !is_v2_blob_path(&r.blob_path) || !r.blob_path.starts_with("_sip/v2/blobs/clips/") {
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
