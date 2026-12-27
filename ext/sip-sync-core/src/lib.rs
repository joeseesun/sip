//! [INPUT]: Pure-Rust submodules implementing sip-sync-v2 clocks, paths, anchors, schemas, merges, and encrypted key bundles.
//! [OUTPUT]: Unified public API for both desktop (ext/sip-native) and mobile (ext/sip-pocket).
//! [POS]: Root module of sip-sync-core.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

pub mod anchor;
pub mod crypto;
pub mod hlc;
pub mod merge;
pub mod paths;
pub mod schema;

pub use anchor::*;
pub use crypto::*;
pub use hlc::*;
pub use merge::*;
pub use paths::*;
pub use schema::*;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hlc_tick_and_observe_are_strictly_monotonic() {
        let mut a = HlcClock::new("aaaa");
        let mut b = HlcClock::new("bbbb");

        let t1 = a.tick(1000);
        let t2 = a.tick(999); // clock moved backwards
        assert!(t2 > t1);
        assert_eq!(t2.wall_ms, 1000);
        assert_eq!(t2.counter, 1);

        let r1 = b.observe(&t2, 500);
        assert!(r1 > t2);
        let t3 = a.observe(&r1, 1000);
        assert!(t3 > r1);
    }

    #[test]
    fn nfc_and_canonical_book_paths_handle_cjk_and_reserved_names() {
        let sha = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        let nfd = "e\u{0301}clair";
        let nfc = "\u{00e9}clair";
        assert!(remote_paths_equal_nfc(
            &format!("{nfd}__abcdef01.epub"),
            &format!("{nfc}__abcdef01.epub")
        ));

        let p1 = canonical_book_remote_path("百年孤独: 测试?.epub", "epub", sha);
        assert_eq!(p1, "百年孤独_测试__abcdef01.epub");

        let p2 = canonical_book_remote_path("CON.pdf", "pdf", sha);
        assert_eq!(p2, "book__abcdef01.pdf");

        assert!(validate_rel_path("../secret").is_err());
        assert!(validate_rel_path("/abs/path").is_err());
        assert!(validate_rel_path("a%2fb").is_err());
        assert!(validate_rel_path("_sip/v2/devices/0123456789abcdef0123456789abcdef/manifest.json").is_ok());
    }

    #[test]
    fn epub_cjk_anchor_exact_and_fuzzy_match() {
        let text = "春江潮水连海平，海上明月共潮生。滟滟随波千万里，何处春江无月明。";
        let span = locate_quote_in_text(text, "海上明月共潮生", "连海平，", "。滟滟");
        assert!(span.is_some());
        let (s, e) = span.unwrap();
        let extracted: String = text.chars().skip(s).take(e - s).collect();
        assert_eq!(extracted, "海上明月共潮生");

        // Slightly edited text should still match via CJK bigram/trigram fallback
        let fuzzy = locate_quote_in_text(text, "海上明月供潮生。", "", "");
        assert!(fuzzy.is_some());
    }

    #[test]
    fn two_level_folders_survive_mobile_leaf_edit() {
        let dev_mac = "11111111111111111111111111111111";
        let dev_ios = "22222222222222222222222222222222";

        let mut mac = SubscriptionsDomain::default();
        mac.folders.insert(
            "Tech".into(),
            SyncedFolder {
                name: "Tech".into(),
                parent: None,
                order: 0,
                order_hlc: Hlc::new(100, 0, dev_mac),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );
        mac.folders.insert(
            "AI".into(),
            SyncedFolder {
                name: "AI".into(),
                parent: Some("Tech".into()),
                order: 1,
                parent_hlc: Hlc::new(100, 0, dev_mac),
                order_hlc: Hlc::new(100, 0, dev_mac),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );
        mac.feeds.insert(
            canonical_feed_key("https://example.com/feed.xml"),
            SyncedFeed {
                key: canonical_feed_key("https://example.com/feed.xml"),
                url: "https://example.com/feed.xml".into(),
                title: "Example".into(),
                folder: "Tech".into(),
                folder_hlc: Hlc::new(100, 0, dev_mac),
                updated_hlc: Hlc::new(100, 0, dev_mac),
                ..Default::default()
            },
        );

        // Mobile updates the feed's leaf folder to "AI" and adds a new top-level folder "Reading"
        // without knowing about folder parents at all.
        let mut ios = SubscriptionsDomain::default();
        ios.folders.insert(
            "AI".into(),
            SyncedFolder {
                name: "AI".into(),
                parent: None, // single-level client leaves parent unset with zero parent_hlc
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );
        ios.folders.insert(
            "Reading".into(),
            SyncedFolder {
                name: "Reading".into(),
                parent: None,
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );
        ios.feeds.insert(
            canonical_feed_key("https://example.com/feed.xml"),
            SyncedFeed {
                key: canonical_feed_key("https://example.com/feed.xml"),
                url: "https://example.com/feed.xml".into(),
                title: "Example".into(),
                folder: "AI".into(),
                folder_hlc: Hlc::new(200, 0, dev_ios),
                updated_hlc: Hlc::new(200, 0, dev_ios),
                ..Default::default()
            },
        );

        let merged_ab = merge_subscriptions(&mac, &ios);
        let merged_ba = merge_subscriptions(&ios, &mac);
        assert_eq!(merged_ab, merged_ba);
        assert_eq!(
            merged_ab.folders.get("AI").unwrap().parent.as_deref(),
            Some("Tech")
        );
        assert!(merged_ab.folders.contains_key("Reading"));
        assert_eq!(
            merged_ab
                .feeds
                .get(&canonical_feed_key("https://example.com/feed.xml"))
                .unwrap()
                .folder,
            "AI"
        );
    }

    #[test]
    fn book_delete_and_revive_and_dual_track_transcript_merge() {
        let mut a = BooksCatalogDomain::default();
        a.books.insert(
            "h1".into(),
            SyncedBookEntry {
                file_hash: "h1".into(),
                remote_path: "Book__h1.epub".into(),
                added_hlc: Hlc::new(100, 0, "a"),
                shelf_hidden_hlc: Hlc::new(200, 0, "a"),
                ..Default::default()
            },
        );
        let mut b = BooksCatalogDomain::default();
        b.books.insert(
            "h1".into(),
            SyncedBookEntry {
                file_hash: "h1".into(),
                remote_path: "Book__h1.epub".into(),
                added_hlc: Hlc::new(300, 0, "b"), // re-imported later -> revives!
                ..Default::default()
            },
        );
        let merged = merge_books_catalog(&a, &b);
        assert!(is_book_visible_on_shelf(merged.books.get("h1").unwrap()));

        // Dual-track transcript: Mac produces original cues, iPhone adds zh translation
        let t_mac = TranscriptBlob {
            ep_key: "audio:123".into(),
            language: "en".into(),
            model_tier: 2,
            updated_hlc: Hlc::new(100, 0, "mac"),
            cues: vec![TranscriptCue {
                start: 0.0,
                end: 2.0,
                text: "Hello world".into(),
                speaker: None,
            }],
            ..Default::default()
        };
        let mut t_ios = TranscriptBlob {
            ep_key: "audio:123".into(),
            updated_hlc: Hlc::new(200, 0, "ios"),
            ..Default::default()
        };
        t_ios.translations.insert(
            "zh-CN".into(),
            TranscriptTranslationTrack {
                lang: "zh-CN".into(),
                items: vec!["你好世界".into()],
                model_tier: 1,
                updated_hlc: Hlc::new(200, 0, "ios"),
                ..Default::default()
            },
        );
        let mt = merge_transcript_blobs(&t_mac, &t_ios);
        assert_eq!(mt.cues.len(), 1);
        assert_eq!(mt.translations["zh-CN"].items, vec!["你好世界"]);
    }

    #[test]
    fn key_bundle_roundtrip_and_filtering() {
        assert!(!is_syncable_key_account("sync.webdav"));
        assert!(!is_syncable_key_account("opencode-session"));
        assert!(!is_syncable_key_account("cloud.openai"));
        assert!(is_syncable_key_account("openai"));
        assert!(is_syncable_key_account("deepseek"));

        let bundle = KeyBundlePayload {
            format: KEY_BUNDLE_FORMAT.into(),
            created_at: 1_700_000_000_000,
            entries: vec![KeyBundleEntry {
                account: "openai".into(),
                endpoint: "https://api.openai.com/v1".into(),
                value: "sk-test-1234567890".into(),
            }],
        };
        let sealed = seal_key_bundle(&bundle, "correct-horse-battery").unwrap();
        assert!(unseal_key_bundle(&sealed, "wrong-passphrase-123").is_err());
        let opened = unseal_key_bundle(&sealed, "correct-horse-battery").unwrap();
        assert_eq!(opened, bundle);
    }

    #[test]
    fn gz_roundtrip_and_settings_local_filter() {
        let mut s = SettingsDomain::default();
        s.app_settings.insert(
            "subtitleMode".into(),
            Lww::new(json!("bilingual"), Hlc::new(10, 0, "a")),
        );
        let gz = encode_json_gz(&s).unwrap();
        let decoded: SettingsDomain = decode_json_gz(&gz, MAX_DECOMPRESSED_BYTES).unwrap();
        assert_eq!(decoded, s);

        assert!(is_local_only_provider("cli-claude", None));
        assert!(is_local_only_provider("agent:codex", None));
        assert!(is_local_only_provider(
            "ollama",
            Some(&json!({"baseUrl": "http://127.0.0.1:11434/v1"}))
        ));
        assert!(!is_local_only_provider(
            "openai",
            Some(&json!({"baseUrl": "https://api.openai.com/v1"}))
        ));
    }
}
