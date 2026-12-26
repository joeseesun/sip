/**
 * [INPUT]: AssistantStudy 提供两段对话、绘图请求和延迟麦克风回执。
 * [OUTPUT]: 验证上文绘图、历史切回、拒绝跨会话取材和首次允许后自动录音。
 * [POS]: 覆盖学习助理的原生输入和请求边界。测试不调用外部模型。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import { assistantImageSource } from "../src/utils/assistantImage";
import { requestStudy, shot, fits } from "./AssistantStudyChecks";

const options = { platform: "macos", width: 820, height: 740, locale: "zh-CN", storage: { "assistant.scenario": "session-image" } } as const;
const text = "做成一个图片展示吧";

test("省略的主题只取最近回答，选文优先，长文保留结论", () => {
  const messages = [
    { role: "assistant" as const, id: "a0", content: "不应泄露的旧主题", createdAt: 1 },
    { role: "user" as const, id: "q", content: "讨论的主题", createdAt: 2 },
    { role: "assistant" as const, id: "a", content: "<think>隐私</think>首段" + "中".repeat(3500) + "最后的结论", createdAt: 3 },
  ];
  for (const prompt of [text, "做一个图片展示吧", "把上面的做成图片", "用一张图展示", "做成一張圖", "把这个做成图", "做成一张图，16:9", "画一张信息图", "Turn this into an image", "この内容を画像にして"]) {
    const source = assistantImageSource(prompt, null, messages, false) || "";
    expect(source).toContain("讨论的主题");
    expect(source).toContain("首段");
    expect(source).toContain("最后的结论");
    expect(source.includes("隐私") || source.includes("旧主题")).toBe(false);
    expect(source.length < 2400).toBe(true);
  }
  for (const prompt of ["画一只猫", "画一张这个城市的图片", "Draw an image of this cat", "做一个小狗的图片", "如何把上面的做成图片？", "不要把上面做成图片", "把上面做成流程图", "总结一下"]) {
    expect(assistantImageSource(prompt, null, messages, false)).toBeUndefined();
  }
  expect(assistantImageSource(text, null, [], false)).toBe(null);
  const selection = assistantImageSource(text, "只画选中句子", messages, false)!;
  expect(selection).toContain("只画选中句子");
  expect(selection.includes("最后的结论")).toBe(false);
});

test("原句进入生图接口，气泡沿用用户短句", async () => {
  using app = await open("./AssistantStudy.tsx", options);
  await requestStudy(app, text);
  await app.waitUntil(() => !!app.storage()["session.append"]);
  expect(app.storage()["session.image"]).toContain("算法筛选了极端样本");
  expect(app.storage()["session.image"]).toContain("为什么情绪更容易传播");
  expect(app.storage()["session.append"]).toBe("main/" + text);
  expect(app.storage()["assistant.questionCount"]).toBeUndefined();
});

test("新对话不继承旧主题，恢复历史时找回原草稿", async () => {
  using app = await open("./AssistantStudy.tsx", options);
  await app.waitFor("id:ai-composer-input");
  await app.type("id:ai-composer-input", "先保留");
  await app.press("id:assistant-new-chat");
  await app.waitUntil(() => app.storage()["session.switch"] === "main/" && !app.value("id:ai-composer-input"));
  await app.setViewport(366, 740);
  fits(app, "new-chat", 366);
  fits(app, "chat-history", 366);
  await requestStudy(app, text);
  await app.wait(100);
  expect(app.storage()["session.image"]).toBeUndefined();
  expect(app.value("id:ai-composer-input")).toBe(text);
  await app.clear("id:ai-composer-input");
  expect(app.value("id:ai-composer-input")).toBe("");
  await app.press("id:assistant-chat-history");
  await app.waitFor("id:assistant-session-main");
  await shot(app, "session-history");
  await app.press("id:assistant-session-main");
  await app.waitUntil(() => app.value("id:ai-composer-input") === "先保留");
  expect(app.texts().join("")).toContain("算法筛选了极端样本");
});

test("首次授权回执自动衔接录音，点击完成只转写到草稿", async () => {
  using app = await open("./AssistantStudy.tsx", { ...options, storage: { "voice.mode": "late-open" } });
  await app.waitFor("id:ai-voice-mic");
  await app.press("id:ai-voice-mic");
  await app.waitUntil(() => !!app.storage()["voice.token"]);
  await app.waitFor("id:ai-voice-opening");
  await app.press("id:voice-deliver");
  await app.waitFor("id:ai-voice-recording");
  expect(app.shows("id:ai-voice-error")).toBe(false);
  await app.press("id:ai-voice-mic");
  await app.waitUntil(() => app.value("id:ai-composer-input") === "主动复述");
  expect(app.storage()["voice.finished"]).toBe(app.storage()["voice.token"]);
  expect(app.storage()["assistant.questionCount"]).toBeUndefined();
});

test("发送前显示素材来源，取消本次绘图后只走文字问答", async () => {
  using app = await open("./AssistantStudy.tsx", options);
  await app.waitFor("id:ai-composer-input");
  await app.type("id:ai-composer-input", text);
  await app.waitFor("id:ai-composer-opt-in-draw");
  expect(app.texts().join("")).toContain("用上一条回答画图");
  await shot(app, "image-source");
  await app.press("id:ai-composer-opt-in-draw");
  await app.press("id:ai-composer-send");
  await app.waitUntil(() => app.storage()["assistant.question"] === text);
  expect(app.storage()["session.image"]).toBeUndefined();
});
