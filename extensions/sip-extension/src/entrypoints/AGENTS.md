# extensions/sip-extension/src/entrypoints/
> L2 | Parent: ../../AGENTS.md

background.ts: YouTube 剪藏校验来源后按单集导入。关闭自动转写。统一经 runtimeRouter.ts 分发独立模式与 Sip 桥接请求，支持 OAuth、独立模型测试与模型列表拉取（`SIP_FETCH_STANDALONE_MODELS`）、多配置云端 ASR 增删（`SIP_CLOUD_ASR_DELETE`）、离线同步、离线词典统计与安全抓图通道。管理 Chrome 侧栏麦克风授权弹窗（`SIP_REQUEST_MIC_PERMISSION` / `SIP_MIC_PERMISSION_RESULT` / `SIP_OPEN_MIC_SETTINGS` / `SIP_OPEN_OPTIONS_MEDIA`）并在关闭时广播取消。接受弹窗与设置页发起的本机语音模型安装。从来源标签或本扩展侧栏按编号打开练习。分开提交批注和划线译文。在浏览器命令回调内打开 Chrome 侧栏，支持 Alt+Q 与选区卡快速追问（`SIP_ASK_SELECTION` / `SIP_TAKE_PENDING_QUOTE` 透传译文、来源引擎与问题）及 Alt+T 选区优先翻译。提供 SIP_AI_CATALOG、SIP_VOCAB_SPEAK 与网页划线自动带入笔记通道。伴读抽屉和剪藏回执各自跟随原标签。分开处理剪藏写入和打开。
content.ts: YouTube 播放页单独标记视频，切页更新控制栏。向后台传递已选正文和可确认的署名与首发时间。按来源页读取选文并定位已存划线。核对原标签和地址后启动语音。划词操作条默认关闭，支持切换操作条或即刻译，并响应 Alt+T / Alt+Q / Alt+Enter 与伴读引用。按站点和页面偏好挂载悬浮球。仅本页隐藏在刷新后失效。提取网页原文和视频上下文。为选区卡读取独立引擎。划线保存后同步推送给伴读侧栏与抽屉。划线、伴读和剪藏回执跟随来源页。
yt-bootstrap.content.ts: 在播放器启动前向页面上下文加载字幕脚本。
popup/index.html: 工具栏挂载点。
popup/style.css: 声音设置使用折叠分组。排列首屏操作和折叠分组。
popup/main.ts: 展开本机语音时读取模型。文件转写使用独立扩展页。工具栏弹窗。首屏展示当前页操作。按需展开网页工具、翻译设置或视频字幕。网页工具提供悬浮球开关和站点恢复。按屏幕倍率显示品牌标识、连接状态和阅读设置。保留打开弹窗时的标签编号供伴读和剪藏使用。
sidepanel/index.html: Chrome 侧栏挂载点。
sidepanel/style.css: 侧栏固定视口高度。
sidepanel/main.ts: Chrome 侧边栏。核对活动标签与地址后恢复网页伴读会话，并消费待带入划线和待引用选文。选文和原句定位限定在原标签。
mic-permission/: 独立麦克风授权弹窗页面（index.html / style.css / main.ts），解决 Chrome 侧栏无法弹出 getUserMedia 授权框问题；授权后自动关闭并聚焦原窗口。
options/index.html: 完整设置页挂载点（`open_in_tab = true`）。
options/style.css: 参考乔木剪藏双栏布局 × 素白极简视觉体系（思源黑体默认、零左竖线）。
options/main.ts: 区分整体缩放和播放器逐行字号。与伴读侧栏共用排版控件和预览。独立扩展设置页控制器，按双栏布局管理本机连接与可编辑三连击快捷键（默认 t/b/s/h）、AI 伴读三分页（模型与 CLI 弹窗配置及模型拉取 / 6 场景路由分配 / 角色与排版）、四块弹窗式 ASR 语音识别管理（本机 Sip 模型 + 推荐/已添加云端多配置）与浏览器麦克风授权状态、网站规则、翻译划词与导入导出。

[PROTOCOL]: Update this header on change, then check AGENTS.md
