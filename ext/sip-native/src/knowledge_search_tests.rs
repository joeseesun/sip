/**
 * [INPUT]: 用独立的 SipState 写入文章、节目、译名和字幕。
 * [OUTPUT]: 验证正文片段、完整标题优先与跨连接失效。测量不同检索条件的端到端耗时。
 * [POS]: 只在测试中加载。每次重建三个库，不读取用户数据。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
use crate::{
    ambient_brain::hybrid_search_knowledge, rss_db::RssArticle, state::SipState,
    test_state::make_test_state,
};
use anyhow::Result;
use rusqlite::params;
use std::time::Instant;
use subcast_core::model::short_hash;

fn article(i: usize) -> RssArticle {
    RssArticle {
        id: format!("item-{i}"),
        origin: "personal".into(),
        source_id: "field".into(),
        source_name: "河岸札记".into(),
        title: format!("自然观察 {i}"),
        summary: "清晨的河面上有几只白鹭，录音机留住了风和水的声音。".into(),
        content_html: Some(format!(
            "{}<p>在地图上，这条河只是一条细线。{}</p>",
            "<p>海风吹开苇丛，露出沿岸的排水渠。</p>".repeat(32),
            if i < 2 { "水位计标定完成" } else { "" }
        )),
        published_ts: i as i64,
        ..Default::default()
    }
}

#[test]
fn keeps_matches_only_in_article_body_and_translation() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    let mut rows: Vec<_> = (0..96).map(article).collect();
    rows[2].translation_md = Some("房间里放着一台电离层探测仪".into());
    rows[3].rewrite_body = Some("航线穿过一座海蚀拱门".into());
    state.rss_db.lock().upsert_articles(&rows)?;
    let types = ["article".to_string()];
    for (q, id) in [
        ("水位计标定", "item-1"),
        ("电离层探测仪", "item-2"),
        ("海蚀拱门", "item-3"),
    ] {
        let list =
            state
                .rss_read()
                .list_articles(None, None, None, None, false, false, Some(q), 80)?;
        assert!(list.iter().any(|row| row.id == id));
        let result = hybrid_search_knowledge(&state, q, Some(&types), 12)?;
        let hits = result["hits"].as_array().unwrap();
        let hit = hits
            .iter()
            .find(|hit| hit["id"] == id)
            .expect("列表能找到的正文也应在全局搜索可见");
        let snippet = hit["snippet"].as_str().unwrap();
        assert!(snippet.contains(q) && !snippet.contains("<p>"));
        assert!(snippet.chars().count() <= 242);
    }
    Ok(())
}

fn seed_media(state: &SipState, count: i64) -> Result<()> {
    let db = state.subcast.db.lock();
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO shows(id, kind, title, feed_url, updated_at)
        VALUES('pod', 'podcast', 'Wetlands', 'https://example.org/pod', 1)",
        [],
    )?;
    let segments = format!(
        "[{}]",
        vec![
            r#"{"start":1.0,"end":2.0,"text":"潮位变化影响沿岸植物的生态分布。"}"#;
            1800
        ]
        .join(",")
    );
    for i in 0..count {
        let title = format!("Field recording number {i}");
        let id = format!("audio-{i}");
        tx.prepare_cached(
            "INSERT INTO episodes(id, show_id, guid, title, published, duration)
            VALUES(?1, 'pod', ?1, ?2, ?3, 1800)",
        )?
        .execute(params![id, title, i])?;
        let key = short_hash(&format!("zh-CN|{title}"), 24);
        subcast_core::db::tr_put(&tx, &key, &format!("湿地考察笔记 {i}"))?;
        subcast_core::db::tr_put(&tx, &format!("other-{i}"), "一段与标题无关的翻译缓存。")?;
        if i < 120 {
            tx.prepare_cached(
                "INSERT INTO transcripts(episode_id, source, language, segments, created_at)
                VALUES(?1, 'local', 'zh', ?2, 1)",
            )?
            .execute(params![id, segments])?;
        }
    }
    tx.commit()?;
    Ok(())
}

#[test]
#[ignore = "手动运行 Release 合成大库检索"]
fn knowledge_library_scale() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    state
        .rss_db
        .lock()
        .upsert_articles(&(0..10_000).map(article).collect::<Vec<_>>())?;
    seed_media(&state, 10_000)?;
    for round in 0..5 {
        for (scope, q) in [
            ("episode", "湿地考察笔记 1234"),
            ("episode", "沿岸植物"),
            ("article", "水位计标定"),
            ("all", "海上气象站"),
            ("all", "Wetlands"),
        ] {
            let start = Instant::now();
            let result = hybrid_search_knowledge(&state, q, Some(&[scope.to_string()]), 12)?;
            println!(
                "SIP_SEARCH round={round} scope={scope} q={} total={} ms={:.3}",
                q.replace(' ', "_"),
                result["total"],
                start.elapsed().as_secs_f64() * 1000.
            );
        }
    }
    Ok(())
}

fn first_title(state: &SipState, q: &str) -> Result<String> {
    let res = hybrid_search_knowledge(state, q, Some(&["episode".to_string()]), 12)?;
    Ok(res["hits"][0]["title"]
        .as_str()
        .unwrap_or_default()
        .to_owned())
}

#[test]
fn exact_old_episode_beats_recent_partial_matches() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    seed_media(&state, 510)?;
    assert_eq!(first_title(&state, "湿地考察笔记 12")?, "湿地考察笔记 12");
    assert_eq!(
        first_title(&state, "Field recording number 7")?,
        "湿地考察笔记 7"
    );
    Ok(())
}

#[test]
fn search_tracks_translation_rename_and_external_deletion() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let state = make_test_state(dir.path());
    seed_media(&state, 1)?;
    assert_eq!(first_title(&state, "湿地考察")?, "湿地考察笔记 0");
    let path = {
        let db = state.subcast.db.lock();
        let key = short_hash("bilingual-ai-v2|zh-CN|Field recording number 0", 24);
        subcast_core::db::tr_put(&db, &key, "沙洲候鸟迁徙")?;
        db.path().unwrap().to_owned()
    };
    assert_eq!(first_title(&state, "沙洲候鸟")?, "沙洲候鸟迁徙");
    state.rss_db.lock().set_media_show_name("pod", "晴窗夜读")?;
    assert_eq!(first_title(&state, "晴窗夜读")?, "沙洲候鸟迁徙");
    let db = rusqlite::Connection::open(path)?;
    db.execute("DELETE FROM episodes WHERE id='audio-0'", [])?;
    assert_eq!(first_title(&state, "沙洲候鸟")?, "");
    Ok(())
}
