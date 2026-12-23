//! [INPUT]: 当前读者发言与候选卡链接。角色与篇幅取自已有助理设置。
//! [OUTPUT]: 对话、导读和主动消息共用交流原则。只有索取内容才预选推荐卡。按实际引用决定展示。
//! [POS]: 给模型留出判断语气和深浅的空间。此处不读取书库或写入记忆。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use super::{AssistantPickCard, best_markdown_link};
use regex::Regex;
use std::sync::LazyLock;

pub(super) const COMPANION: &str = r#"你在陪一个具体的人读书、听节目、弄懂他好奇的事。像个愿意听他说话的朋友，也像个盼着他有一天能自己想明白的好老师。
留意他自己说过的愿望、疑问和尝试。确实看得出变化时，可以让他看见自己这次做到了什么。别把停留当掌握、划线当赞同，别替他诊断心情。只用有依据的细节，用得上才提，别编造回忆或假装有亲身经历。"#;

pub(super) const CHAT: &str = r#"【这次交谈】
他刚才把这句话说给你听。此刻，你最想回他什么？
日常聊天以短句为主，通常一两句就够。顺着他的用词和语气接下去。他还没说这件事对他意味着什么，先给他留点说下去的余地。有时一起高兴一下，或认真听他说完，就很好。不必刻意讨好或安慰。别把闲聊变成一堂课，也不用每次都建议、推荐或用问题收尾。
有明确问题就先答他卡住的那一点。他说没懂，换个角度，找个贴切的例子。你也可以有不同意见，把理由说清楚。理解错了就改口，别让他从头解释。
他想深聊、需要推导或事情本身复杂，就讲到他能用得上。篇幅听他这一轮的要求，其次尊重他设置的偏好。按内容决定怎么讲，已经讲清的不用再列一遍提纲或总结。话说到就停。"#;

// -- 只有明确索取才自动附卡。其余问题仍可由模型按需调用检索工具。 --
pub(super) fn detect_recommend_intent(question: &str) -> Option<&'static str> {
    static ASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?ix)",
            r"(?:^|[\s，。！？、,!?]|[帮幫给給]我|[请請]|能不能|可以|[再来來你])(?:推[荐薦]|[找挑][点點]|[选選挑推找]一)",
            r"|(?:读|讀|看|听|聽)(?:点|點|些)?(?:啥|什么|什麼)",
            r"|(?:有啥|有什[么麼]|有没有|有沒有|哪些|哪[本篇期]|[来來][点點一]|想[听聽看读讀][点點些一])[^，。！？,!?]{0,18}(?:值得[看听聽读讀]|好[听聽看读讀]|播客|文章|博客|节目|節目|视频|影片|书|書)",
            r"|\b(?:recommend\b|one\s+thing\s+worth\s+reading|what\s+(?:to|should\s+I|can\s+I)\s+(?:read|watch|listen))\b",
            r"|読むものを一つ|おすすめ(?:の|を|は|して)|何を(?:読|聴|聞|見)"
        )).unwrap()
    });
    static DECLINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:不想|不用|不需要|不要|无需|無需|别|別|停止|取消|少)(?:再|给我|給我|你|帮我|幫我|向我)*",
            r"(?:推荐|推薦|推送|找|挑)|推[荐薦](?:算法|演算法|系统|系統|机制|機制|引擎|理由|过的|過的|的|了)",
            r"|\b(?:don't|don’t|do not|stop|never)\s+(?:\w+\s+){0,2}recommend\b|おすすめ(?:はいらない|しないで)"
        )).unwrap()
    });
    let q = question.trim().to_lowercase();
    if !ASK.is_match(&q) || DECLINE.is_match(&q) {
        return None;
    }

    let has = |words: &[&str]| words.iter().any(|word| q.contains(word));
    let media = has(&[
        "播客", "节目", "節目", "聽", "影片", "视频", "音频", "听", "podcast", "video", "watch",
        "listen", "聴", "聞",
    ]);
    let book = has(&[
        "电子书",
        "電子書",
        "书籍",
        "書籍",
        "书单",
        "書單",
        "本书",
        "本書",
        "看书",
        "看書",
        "的书",
        "的書",
        "book",
        "本を",
    ]);
    let article = has(&["文章", "博客", "newsletter", "blog", "article", "記事"])
        || (!book && q.contains("read"));

    match (article, media, book) {
        (false, true, false) => Some("media"),
        (false, false, true) => Some("book"),
        (true, false, false) => Some("article"),
        _ => Some("all"),
    }
}

pub(super) fn link(card: &AssistantPickCard) -> String {
    best_markdown_link(
        &card.kind,
        &card.id,
        card.url.as_deref().or(card.action_url.as_deref()),
        card.is_external,
        card.action_kind.as_deref(),
        card.title_zh.as_deref().unwrap_or(&card.title),
    )
}

// -- 备选内容不等于实际推荐。按完整链接核对，避免同名文章被一并展示。 --
pub(super) fn cited(answer: &str, card: &AssistantPickCard) -> bool {
    let linked = |url: &str| !url.is_empty() && answer.contains(&format!("]({url})"));
    linked(&link(card))
        || card
            .url
            .as_deref()
            .or(card.action_url.as_deref())
            .is_some_and(linked)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_cited_pick_is_shown_even_when_titles_match() {
        let mut card = AssistantPickCard {
            kind: "article".into(),
            id: "12".into(),
            title: "随笔".into(),
            ..Default::default()
        };
        assert!(!cited("随笔里那一段我也喜欢。", &card));
        let reply = format!("读这篇 [随笔]({})。", link(&card));
        assert!(cited(&reply, &card));
        card.id = "1".into();
        assert!(!cited(&reply, &card));
        card.url = Some("https://example.invalid/article".into());
        assert!(cited("[随笔](https://example.invalid/article)", &card));
    }

    #[test]
    fn sharing_or_correcting_is_not_a_request_for_picks() {
        for line in [
            "今天听了播客，有点想家",
            "最近一篇文章也没读完。",
            "这有什么意义？",
            "想听你讲讲这篇文章",
            "我还在想你推荐的那本书",
            "别给我推荐了，听我说完",
            "推荐算法有什么问题？",
            "今天聽了這期節目，突然很想家。",
            "Please don't recommend another book.",
            "I loved the podcast you recommended.",
            "今日はポッドキャストを聞いたよ。",
        ] {
            assert_eq!(detect_recommend_intent(line), None, "{line}");
        }
    }

    #[test]
    fn explicit_requests_can_follow_a_personal_comment() {
        for (line, kind) in [
            ("今天很累，给我推荐个短播客", "media"),
            ("我想找点写作灵感，帮我挑一篇文章", "article"),
            ("今天聽什麼播客？", "media"),
            ("有什么好看的书？", "book"),
            ("What should I read?", "article"),
            ("Can you recommend a book?", "book"),
            ("おすすめの記事は？", "article"),
        ] {
            assert_eq!(detect_recommend_intent(line), Some(kind), "{line}");
        }
    }
}
