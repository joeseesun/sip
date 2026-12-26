# extensions/sip-extension/src/lib/
> L2 | Parent: ../../AGENTS.md

voiceClient.ts: 读取模型偏好，按静音切分采样，维护字幕绝对时间并导出 SRT。
voiceSettings.ts: 展开时读取本机模型与进度。用户确认后下载。
voicePanel.ts: 在来源页控制播放和转写。独立扩展页读取用户选取的文件。
localMic.ts: 录音结束后交给本机识别，支持实时音量电平与原始 DOMException 回调。取消或切页时释放设备与音频节点。
micPermission.ts: 统一检测浏览器与系统级麦克风权限状态，分类错误并给出侧栏授权弹窗、Chrome 设置或系统隐私页等就近修复动作。
types.ts: 声明字幕样式与时间。声明伴读排版和语音偏好。声明默认关闭的网页悬浮球和划词操作条、选区追问交接载荷、正文上下文和桥接响应。外部编号标识网页划线。
storage.ts: 向已打开的伴读界面广播偏好变更。串行合并浏览器本地设置。忽略旧版自动保存的悬浮球默认值并规范划词操作条模式。统一运行时消息发送。
sipBridge.ts: 握手支持 scopedClipV1 才传已选范围。语音请求限回环地址，不跟随重定向。跨标签合并同题请求，取消未提交的旧请求。核对练习能力和回执编号。按旧值更新划线译文。配对和认证 Sip 回环服务，调用学习与剪藏接口。剪藏按文章编号打开。
domainRules.ts: 规范域名并匹配站点开关。
bilingualPage.ts: 找出可译原文，优先翻译视口内段落。校验导航和原文变化后再写回译文。
clipMetadata.ts: 校验文章网址和首发标记。多篇同页时排除其他署名。
bilingualExporter.ts: 标记正文范围。保留代码行。整页补全裸代码。MathML 优先保留 TeX 原式。双语朗读按段读取已有译文。提取原文供剪藏和伴读。打印与 EPUB 可保留双语。
translationLine.ts: 逐段提交译文，保留原文和译文的对应快照。缺译保留原文并提供重试。
translationCache.ts: 按文本、语言、引擎和翻译偏好复用内存与 IndexedDB 结果。
standaloneTranslate.ts: 独立 Google 翻译客户端和响应解析。扩展运行时未接入。
inputTranslator.ts: 在可编辑字段识别三次空格。按输入语言请求翻译后替换文本。
imageOverlay.ts: 在图片旁显示后台解读结果，提供复制和保存笔记。
selectionAnchor.ts: 用原文选区钩住重复引文。把同段译文选区还原为整段原文锚点。
inlineTtsPlayer.ts: 选区卡内联朗读控制器。优先本机 Sip TTS，不可用时无缝回退浏览器 speechSynthesis，提供播放/暂停/进度/停止而不弹出悬浮窗。
selectionEngineChoice.ts: 支持 Bob 式多引擎并行勾选与持久化。对比避开本次引擎和实际来源。只有显式保存会改划词默认。
selectionPopover.ts: 渲染陪读蛙式「AI 问答 / 翻译」可选操作条（默认关闭）。支持固定图钉原位复用、头部拖拽定位、防滚动穿透、iframe 失焦关闭、单行折叠原文、Bob 式多引擎勾选并行翻译与选用、卡片内联朗读与快速追问直达侧栏/抽屉并带入当前译文与来源。
selectionPopoverModel.ts: 统一选区查询、多引擎并行槽位、内联朗读状态、追问载荷回调和可用译文。记录固定、拖拽、原文展开、引擎菜单、追问草稿和练习回执。计算卡片位置和稳定划线编号。
selectionPopoverView.ts: 无蓝框暖白纸面卡片。原文默认单行可点击展开。提供内联朗读条、多引擎并行对照堆叠卡片与复选引擎菜单，以及底部「快速追问」输入框。重绘保留焦点与滚动。
highlightPractice.ts: 选区和已存划线共用「考考我」。同一张卡片合并重复点击，离开后丢弃迟到回执。
selectionSavedEdits.ts: 对比选择和手动改译都按已存值核对。批注独立写入，回执保留未提交的修改。练习以已保存的划线为准。
webHighlighter.ts: 恢复并定位网页原文划线。在批注卡校订译文或练习原句。重排、滚动和换页时重算可见位置。
vocabHighlighter.ts: 在原文中匹配已存词形和短语，精确读取命中位置的语境。
difficultAnnotator.ts: 按难度扫描原文并展示词汇提示。
companionStudy.ts: 按页面和有序引文组隔离追问。临时选文只留在会话。已存划线按编号回跳或交给桌面出题。
companionSessions.ts: 按网页地址保留导读、译文卡片、对话与草稿。追问时把带入的译文轮次作为历史上下文。请求和笔记写回各自来源。
companionPresentation.ts: 输入框按内容增高。聚焦时显示细边与阴影。提供素白极简+橙色主提交伴读样式（零特异性 `:where()` 重置、无左竖线、无重复 Logo、幽灵风格模型切换胶囊）、标题清洗、阅读向动态提示词、真实助理头像渲染、线性 SVG 图标，以及对齐 Sip 主端的 Word Atlas / 本机英文 TTS 单实例互斥发音。
companionVoice.ts: 默认本机听写。Chrome 侧栏自动引导一次独立窗口授权并在允许后无缝开始录音，提供实时电平与就近修复按钮。显式选择浏览器模式后另行确认。兼容多行 textarea 回车发送与 Shift+Enter 换行，语音按钮紧挨发送键左侧，临时句仅预览，最终句只回填原草稿。
companionMarkdown.ts: 用 markdown-it 按顶层块渲染。拒绝 HTML 和非 HTTP(S) 链接。短代码结束后用 highlight.js 着色。
companionReading.ts: 伴读和字幕共用文楷加载器。共用排版控件。按需载入文楷。滑动期间就地预览。保留阅读位置并同步设置。
companionReadingStyles.ts: 统一侧栏和抽屉的 Markdown 层级、表格滚动与代码换行。设置页复用控件样式。
companionBrainUI.ts: 伴读设置展示排版与全局指令。原位展开输入框并保留选区。侧栏和抽屉共用素白极简常驻 3 Tab（AI 助手 / 笔记 / 学英语）伴读界面。支持 AI 回答 Markdown 渲染、选文译文卡片与快速追问直达 AI 助手（发送后消费引用并智能滚底）、同步 Sip 本机 CLI 与云端模型、`/` 提示词、`@` 记忆引用、过滤闪电关联自引用、单行轻提示、顶栏用 Lucide Scissors 剪藏当前页、网页划线自动切笔记 Tab 并聚焦发布、中文页随时查词与美/英单词发音。
companionDrawer.ts: 封闭影子树隔离听写和草稿。支持带选文引用打开并传递选文和定位回调。会话跨抽屉开关恢复并跟随当前地址。
clipReceipt.ts: YouTube 剪藏仅凭单集编号确认成功。ClipDocument 携带可选的正文范围和首发时间。合并来源页的剪藏请求。回执按保存编号打开，失败在原页重试。
knowledgeSpotlight.ts: 在网页内检索 Sip 知识库并展示按类型筛选的结果。
sipMark.ts: 按显示尺寸生成同一折带 S。工具栏导出与网页入口共用。
floatingPill.ts: 显示阅读入口和快捷菜单。展开隐藏选项后，按本页、此站或所有网站请求隐藏。卸载时移除监听。剪藏交给来源页回执。
readability.ts: 估算阅读量，识别 PDF 与 arXiv 入口。
pdfBanner.ts: 在网页显示 PDF 导入入口，交给后台打开。
youtubeTimeline.ts: 依词级时间和停顿切短句。用二分查找切换字幕。按视频编号和时间对齐译轨。
youtubeControls.ts: 挂载 YouTube 控制栏按钮和设置面板。拖动保存相对位置。双语字号单独预览。
youtubeSubtitles.ts: YouTube 的设置与字幕文字分开挂载。本机结果优先于迟到的站点字幕。把 YouTube、B 站和 Netflix 的播放器事件接入双语字幕、时间轴与学习操作。
videoCaptionFormats.ts: 保留词级时间和查词截图。解析 JSON3、XML、VTT、TTML 和 B 站字幕。提供轨道选择规则。
videoSubtitleStyles.ts: 分隔 YouTube 的字幕、拖动区和控制栏。定义视频字幕浮层、平台原始字幕显隐和学习控件样式。
captionMerger.ts: 合并相邻字幕碎片，从字幕词汇里挑选练习词。
videoTranscriptPanel.ts: 展示和筛选字幕，调用播放器定位并交给原位查词。
youtubeFallback.ts: 读取和兜底展开 YouTube 自渲染转写面板（兼容新版 PAmodern_transcript_view）。
bilibiliCaptions.ts: 可靠抓取 B 站字幕轨道，拦截旧版 player/v2?bvid 串台响应。
mediaProbe.ts: 识别小宇宙、TED、YouTube/B 站及通用网页直链音视频资源。
chatImages.ts: 提取正文图片并执行等比压缩与超长图重叠切分（1280×1600）。
tripleKey.ts: 可选单手三连击快捷键（默认关闭，默认 t/b/s/h 避开乔木剪藏 a/e/q/i），支持单键校验与自定义，排除输入框与 IME 组合态。
standalone/: 独立运行核心层（providers 支持 fetchedModels / oauth / llmClient 支持多协议拉取模型列表 / dict / localStore / markdownClip / cloudAsr 支持多配置增删并兼容旧版 / runtimeRouter 支持按场景路由），无 Sip 时按 OAuth → 主流 API → 折叠本机模型 → 显式授权免费翻译/离线词典/Markdown 剪藏优雅降级。

[PROTOCOL]: Update this header on change, then check AGENTS.md
