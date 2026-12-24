# ext/sip-native/src/book_source/
> L2 | Parent: ../AGENTS.md

Legado 3.0（XIU2/Yuedu 兼容）本地自治书源解析引擎。不预置任何第三方小说站规则。

- `schema.rs`: Legado 3.0 JSON 结构、嗅探器、`url,{UrlOption}` 切分、`exploreUrl` 双格式解析。
- `db.rs`: `legado_sources`、`legado_books`、`legado_chapters`、`legado_cookies`、`legado_purify_rules` SQLite CRUD。
- `net.rs`: 全链路 SSRF 防护、`concurrentRate` 按源限流器、`encoding_rs::GB18030` 双向编解码、隔离 CookieJar、WAF/人机验证识别与 GitHub 订阅镜像回退。
- `rule_engine.rs`: 多态 `EvalPayload` 五层混合规则管道（Default / CSS / HTML5ever XPath / JSONPath 裸字段提升 / 正则 / 组合符 / `{{}}` / `@js:`）。
- `js_sandbox.rs`: `trait LegadoJsSandbox` + 纯 Rust `boa_engine` 沙箱（`JS_VM_SEMAPHORE(8)` + `spawn_blocking` 零死锁 `java.ajax()` 桥接、循环/递归上限、伪 `androidId`）。
- `solidify.rs`: 正文净化、流式/打包共用同构 `render_canonical_chapter_xhtml`、章号归一化模糊匹配、零偏移 Spine EPUB 3 固化器。
- `mod.rs`: 全部 `/books/sources/*` RPC 编排、防剧透 AI 伴读上下文、缓存章节检索与单元测试。

[PROTOCOL]: Update this header on change, then check AGENTS.md
