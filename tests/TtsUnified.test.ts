/**
 * [INPUT]: depends on expect, test from "nsh/test", ttsText, and ttsCatalog
 * [OUTPUT]: 校验推荐、已安装、折叠与跨模型试听。核对 NeuTTS 下载后启用、显式选择和首次切换。 核对 DeepSeek 复用、音色、开通链接和推荐顺序。验证短句原文与语音分离、双语选择与高亮开关。 核对手机端同款 M5 预设顺序与分段。verifies Markdown/HTML speech cleaning, adaptive engine chunking, fingerprint progress resume, recent-8 deduplication, word-timing estimation, and voice label formatting
 * [POS]: Automated regression suite guarding Sip's unified read-aloud TTS architecture
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { asrKeyUrl, modelKeyUrl } from "../src/utils/providerKeys";
import { speechPlan, speechCut } from "../src/utils/speechPlan"
import { expect, open, test } from "nsh/test";
import {
  cleanTtsChoice, ttsRecommendation, ttsVoiceId,
  formatTtsVoiceLabel,
  normalizeRecentChoices,
  prependRecentChoice,
  TTS_VOICE_CATALOG,
  getTtsModelOptions,
  TTS_PREVIEW_EN,
  TTS_PREVIEW_ZH,
  ttsPreviewTextForVoice,
} from "../src/utils/ttsCatalog";
import {
  articleSpeechBlocks, chunkingForEngine,
  cleanHtmlForSpeech,
  cleanMarkdownForSpeech,
  estimateWordMarks,
  extractArticleSpeechSentences,
  getSavedTtsIndex,
  markIndexAtTime,
  rememberTtsProgress,
  speechFingerprint,
  splitSpeechSentences,
} from "../src/utils/ttsText";

test("cleanMarkdownForSpeech strips frontmatter, code, math, comments, URLs, and keeps link labels", () => {
  const md = [
    "---",
    "title: Secret Meta",
    "---",
    "# 标题一",
    "这是[乔木博客](https://blog.qiaomu.ai)和[[内部笔记|别名]]的内容。",
    "行内公式 $E = mc^2$ 不应读出。",
    "```ts",
    "const hidden = 42;",
    "```",
    "%% 隐藏注释 %%",
    "访问 https://example.com/foo 查看。",
    "| 列一 | 列二 |",
    "| --- | --- |",
    "| 苹果 | 香蕉 |",
  ].join("\n");

  const cleaned = cleanMarkdownForSpeech(md);
  expect(cleaned).not.toContain("Secret Meta");
  expect(cleaned).not.toContain("hidden = 42");
  expect(cleaned).not.toContain("mc^2");
  expect(cleaned).not.toContain("隐藏注释");
  expect(cleaned).not.toContain("https://");
  expect(cleaned).toContain("标题一");
  expect(cleaned).toContain("乔木博客");
  expect(cleaned).toContain("别名");
  expect(cleaned).toContain("苹果，香蕉");
});

test("cleanHtmlForSpeech strips scripts/styles/pre/URLs and preserves block breaks", () => {
  const html = `
    <style>.a { color: red; }</style>
    <p>第一段话 &amp; 测试。</p>
    <pre>code_block()</pre>
    <p>第二段话 https://example.com 结束。</p>
  `;
  const cleaned = cleanHtmlForSpeech(html);
  expect(cleaned).not.toContain("color: red");
  expect(cleaned).not.toContain("code_block");
  expect(cleaned).not.toContain("https://");
  expect(cleaned).toContain("第一段话 & 测试。");
  expect(cleaned).toContain("第二段话");
});

test("adaptive chunking splits local model into shorter clauses and cloud into full sentences", () => {
  const text =
    "这是一段很长的中文句子，包含多个逗号分句，用来验证本机离线模型是否会被拆成更短的分句，从而降低首字延迟。";
  const localChunks = splitSpeechSentences(text, chunkingForEngine("local"));
  const edgeChunks = splitSpeechSentences(text, chunkingForEngine("edge"));
  expect(localChunks.length).toBeGreaterThan(edgeChunks.length);
  expect(localChunks.every((c) => c.length <= 40)).toBe(true);
  expect(edgeChunks.length).toBe(1);
});

test("extractArticleSpeechSentences handles long articles beyond 900 chars without truncation", () => {
  const body = Array.from(
    { length: 40 },
    (_, i) => `<p>这是第 ${i + 1} 段用于验证全文完整朗读不被截断的测试内容。</p>`
  ).join("");
  const sentences = extractArticleSpeechSentences(body, {
    isHtml: true,
    title: "长文测试",
    engine: "edge",
  });
  expect(sentences[0]).toBe("长文测试");
  expect(sentences.length).toBe(41);
  expect(sentences[40]).toContain("第 40 段");
});

test("speechFingerprint + progress resume matches exact content and resets when ended", () => {
  const fp = speechFingerprint("句子一\n句子二\n句子三");
  rememberTtsProgress("test:doc1", fp, 2, false);
  expect(getSavedTtsIndex("test:doc1", fp, 3)).toBe(2);
  expect(getSavedTtsIndex("test:doc1", speechFingerprint("已修改内容"), 3)).toBe(0);
  rememberTtsProgress("test:doc1", fp, 0, true);
  expect(getSavedTtsIndex("test:doc1", fp, 3)).toBe(0);
});

test("estimateWordMarks spreads duration across CJK/Latin tokens and binary searches accurately", () => {
  const marks = estimateWordMarks("细品慢读，Hello world。", 4.0);
  expect(marks.length).toBeGreaterThan(4);
  expect(marks[0].from).toBe(0);
  expect(Math.abs(marks[marks.length - 1].to - 4.0)).toBeLessThan(0.001);
  expect(markIndexAtTime(marks, 0.01)).toBe(0);
  expect(markIndexAtTime(marks, 3.99)).toBe(marks.length - 1);
});

test("ttsCatalog deduplicates and caps recent choices at 8 without credentials", () => {
  let list: unknown[] = [];
  for (let i = 0; i < 10; i++) {
    const res = prependRecentChoice(list, {
      engine: "edge",
      voice: `voice-${i}`,
    });
    list = res.list;
  }
  const normalized = normalizeRecentChoices(list);
  expect(normalized.length).toBe(8);
  expect(normalized[0].voice).toBe("voice-9");
  expect(cleanTtsChoice({ engine: "openai", voice: "coral", key: "sk-secret" })).toEqual({
    engine: "openai",
    voice: "coral",
  });
});

test("formatTtsVoiceLabel reflects actual voice instead of hardcoded label", () => {
  expect(formatTtsVoiceLabel("edge", "zh-CN-YunxiNeural")).toBe("Edge · 云希");
  expect(formatTtsVoiceLabel("edge", "zh-CN-XiaoxiaoNeural")).toBe("Edge · 晓晓");
  expect(formatTtsVoiceLabel("doubao", "zh_female_vv_uranus_bigtts")).toBe("豆包 · Vivi 2.0");
});

test("ttsPreviewTextForVoice picks concise Chinese or English sample text by voice", () => {
  expect(ttsPreviewTextForVoice("doubao", "zh_female_xiaohe_uranus_bigtts")).toBe(TTS_PREVIEW_ZH);
  expect(ttsPreviewTextForVoice("edge", "zh-CN-YunxiNeural")).toBe(TTS_PREVIEW_ZH);
  expect(ttsPreviewTextForVoice("edge", "en-US-AriaNeural")).toBe(TTS_PREVIEW_EN);
  expect(ttsPreviewTextForVoice("elevenlabs", "JBFqnCBsd6RMkjVDRZzb")).toBe(TTS_PREVIEW_EN);
});

test("旧模型下载和取消不改写当前朗读偏好", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-local-more");
  await app.press("id:tts-local-more");
  await app.press("id:tts-local-melo");
  await app.waitFor("text:task:start/melo/1");
  await app.press("id:tts-local-more");
  await app.press("id:tts-local-melo");
  await app.waitFor("text:task:cancel/melo/0");
  expect(app.shows("text:saved:edge/zh-CN-YunxiNeural")).toBe(true);
  expect(app.shows("id:tts-local-melo")).toBe(false);
});

test("只展开轻量模型和已下载项，切换时保存模型与对应音色", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:tts-engine-neutts");
  expect(app.shows("id:tts-local-pokka")).toBe(true);
  expect(app.shows("id:tts-local-kokoro")).toBe(true);
  expect(app.shows("id:tts-local-melo")).toBe(false);
  await app.press("id:tts-local-more");
  await app.waitFor("id:tts-local-melo");
  await app.press("id:tts-local-more");
  await app.press("id:tts-local-pokka");
  await app.waitFor("text:model:pokka");
  await app.waitFor("text:saved:local/auto");
  await app.press("id:tts-voice-chip-en-us-m");
  await app.waitFor("text:preview:local/en-us-m");
  await app.waitFor("text:saved:local/en-us-m");
  await app.press("id:tts-local-kokoro");
  await app.waitFor("text:model:kokoro");
  await app.waitFor("text:saved:local/zf_001");
  expect(app.shows("id:tts-voice-chip-auto")).toBe(false);
  expect(app.shows("id:tts-voice-chip-zm_009")).toBe(true);
});

test("NeuTTS 首次下载，校验后自动保存 Wei", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:missing");
  await app.press("id:missing");
  await app.waitFor("id:neu-download");
  await app.press("id:neu-download");
  await app.waitFor("text:saved:neutts/wei");
  await app.waitFor("id:tts-engine-neutts");
});

test("NeuTTS 校验失败保留原引擎，重试成功再启用", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("id:missing");
  await app.press("id:missing");
  await app.press("id:damaged");
  await app.press("id:neu-download");
  await app.waitFor("text:安装失败，请检查网络和存储空间后重试");
  await app.waitFor("text:saved:edge/zh-CN-YunxiNeural");
  await app.press("id:damaged");
  await app.press("id:neu-download");
  await app.waitFor("text:saved:neutts/wei");
});

test("NeuTTS 本机可用时排首位。保留显式选择，切换时使用独立音色", async () => {
  expect(ttsRecommendation("neutts") < ttsRecommendation("deepseek")).toBe(true);
  expect(TTS_VOICE_CATALOG.neutts.voices.map(v => v.id)).toEqual(["wei", "mei", "hao"]);
  expect(ttsVoiceId("neutts", "joe")).toBe("wei");
  expect(getTtsModelOptions("neutts", "").length).toBe(0);
  expect(chunkingForEngine("neutts").maxLength).toBe(62);
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("text:saved:edge/zh-CN-YunxiNeural");
  await app.press("id:tts-engine-neutts");
  await app.waitFor("text:saved:neutts/wei");
  for (const id of ["wei", "mei", "hao"]) {
    await app.press("id:tts-voice-chip-" + id);
    await app.waitFor("text:preview:neutts/" + id);
    await app.waitFor("text:saved:neutts/" + id);
  }
});

test("M5 使用手机端五个预设，不把版本号暴露成模型选项", () => {
  const voices = TTS_VOICE_CATALOG.m5.voices;
  expect(voices.map(v => v.id).join(",")).toBe("joe,yun,night,yuan,qing");
  expect(voices[0].label).toBe("向阳乔木");
  expect(new Set(voices.map(v => v.label)).size).toBe(5);
  expect(getTtsModelOptions("m5", "0718f4d8").length).toBe(0);
  expect(ttsPreviewTextForVoice("m5", "joe")).toBe("傍晚，雨停了。我沿着河边的小路，走进一家旧书店。");
  expect(chunkingForEngine("m5").maxLength).toBe(62);
  expect(chunkingForEngine("m5").clauses).toBe(true);
});

test("Mac 已有设置保持原样，手动选择 M5 后逐个试听并保存五个音色", async () => {
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.waitFor("text:saved:edge/zh-CN-YunxiNeural");
  await app.press("id:speech-highlight");
  await app.waitFor("text:highlight:false");
  await app.press("id:speech-highlight");
  await app.waitFor("text:highlight:true");
  await app.press("id:tts-engine-m5");
  await app.waitFor("text:saved:m5/joe");
  expect(app.shows("text:自定义音色 ID")).toBe(false);
  for (const id of ["joe", "yun", "night", "yuan", "qing"]) {
    await app.press("id:tts-voice-chip-" + id);
    await app.waitFor("text:preview:m5/" + id);
    await app.waitFor("text:saved:m5/" + id);
  }
});

test('中文语境按含义读数字，英文、日文和地址保持原样', () => {
  for (const [raw,spoken] of [
    ['今天读了128页。','今天读了一百二十八页。'],
    ['2026年增长12.5%。','二零二六年增长百分之十二点五。'],
    ['金额1,299元。','金额一千二百九十九元。'],
    ['从2026-12-28开始。','从二零二六年十二月二十八日开始。'],
    ['版本v1.2.3','版本一点二点三'],
    ['价格￥34.50。','价格三十四点五零元。'],
    ['电话138-1234-5678','电话一三八一二三四五六七八'],
    ['验证码001208','验证码零零一二零八'],
    ['早上08:05，体重62kg。','早上八点零五分，体重六十二千克。'],
    ['读了１０００１页。','读了一万零一页。'],
    ['访问https://example.org/a1','访问https://example.org/a1'],
    ['The total is 12.5%.','The total is 12.5%.'],
    ['これは第3章です。','これは第3章です。'],
  ]) for (const engine of ["system","m5","edge","local","openai"]) expect(speechPlan(raw,engine).spoken).toBe(spoken)
  expect(speechPlan('读PDF文件。','m5').spoken).toBe('读 P D F，文件。')
  expect(speechPlan('读PDF文件。').spoken).toBe('读 PDF 文件。')
  expect(speechPlan('用GitHub查看README。','m5').spoken).toBe('用 GitHub 查看 Read Me。')
  expect(speechPlan('苹果发布了M5芯片。','m5').spoken).toBe('苹果发布了 M，五芯片。')
  expect(speechPlan('用AI工具','system').spoken).toBe('用 A I 工具')
  expect(speechCut('甲乙丙12.5%增长',5)).toBe(3)
  expect(speechCut('甲乙GitHub平台',5)).toBe(2)
  expect(speechCut('甲乙𠮷山',3)).toBe(2)
  expect(speechCut('第一句。第二句。',96)).toBe(4)
})

test("双语按段号匹配重复原文，缺译文不向语音服务发送原文", () => {
  const blocks = ["Hello there.", "Missing.", "Hello there."].map(plainText=>({kind:"paragraph",plainText,translatable:true}));
  const zh = articleSpeechBlocks(blocks,{"Hello there.":"你好。再见。"},true,"edge");
  expect(zh.missing).toBe(1);
  expect(zh.rows.map(r=>r.block)).toEqual([0,0,2,2]);
  expect(zh.rows.map(r=>r.text).join("")).toBe("你好。再见。你好。再见。");
  expect(articleSpeechBlocks(blocks,{},false,"m5").rows.map(r=>r.text)).toEqual(blocks.map(b=>b.plainText));
  expect(splitSpeechSentences("价格1,299元，增长12.5%。",chunkingForEngine("m5"))).toEqual(["价格1,299元，","增长12.5%。"]);
});

test("云端推荐顺序、配置入口和 DeepSeek 音色", async () => {
  expect(["m5", "doubao", "edge", "deepseek"].sort((a,b) => ttsRecommendation(a) - ttsRecommendation(b)))
    .toEqual(["deepseek", "doubao", "m5", "edge"]);
  for (const id of ["deepseek", "doubao", "mimo", "openai", "qwen", "siliconflow", "minimax", "elevenlabs"]) {
    expect(TTS_VOICE_CATALOG[id].keyUrl?.startsWith("https://")).toBe(true);
    expect(TTS_VOICE_CATALOG[id].docsUrl?.startsWith("https://")).toBe(true);
  }
  const official = "https://api.deepseek.com/v1";
  expect(modelKeyUrl("deepseek", official, official)).toBe(TTS_VOICE_CATALOG.deepseek.keyUrl);
  expect(modelKeyUrl("deepseek", "https://relay.example/v1", official)).toBe(undefined);
  expect(asrKeyUrl("doubao")).toBe(TTS_VOICE_CATALOG.doubao.keyUrl);
  expect(ttsVoiceId("deepseek", "Tide")).toBe("tide");
  expect(ttsVoiceId("deepseek", "zh-CN-YunxiNeural")).toBe("stella");
  expect(TTS_VOICE_CATALOG.deepseek.voices.map(v => v.id)).toEqual(["stella","tide"]);
  using app = await open("./M5Voices.tsx", { locale: "zh-CN" });
  await app.press("id:tts-engine-deepseek");
  await app.waitFor("text:复用转写密钥");
  await app.waitFor("id:tts-get-key");
  await app.waitFor("id:tts-docs");
  await app.press("id:tts-switch-key");
  await app.waitFor("text:正在使用朗读专用密钥");
  await app.press("id:tts-switch-key");
  await app.waitFor("text:复用转写密钥");
  expect(app.shows("text:自定义音色 ID")).toBe(false);
  for (const id of ["tide", "stella"]) {
    await app.press("id:tts-voice-chip-" + id);
    await app.waitFor("text:preview:deepseek/" + id);
    await app.waitFor("text:saved:deepseek/" + id);
  }
});

test("自定义协议切换驱动模型目录、连接测试与保存回读", async () => {
  using app = await open("./CustomProvider.tsx", { locale: "zh-CN", height: 2900 });
  await app.press("id:ai-provider-custom");
  await app.press("id:settings-tab-anthropic");
  await app.press("text:拉取模型列表");
  await app.waitFor("text:catalog:anthropic");
  await app.press("id:ai-test-provider");
  await app.waitFor("text:test:anthropic");
  await app.waitFor("text:saved:anthropic");
  await app.press("id:settings-tab-openai");
  await app.press("id:ai-test-provider");
  await app.waitFor("text:test:openai");
  await app.waitFor("text:saved:openai");
});
