/**
 * [INPUT]: 真实主界面与进程内独立会话。
 * [OUTPUT]: 验证小歪入口、推荐依据、分析确认、摘录请求与保存前后 Markdown、草稿隔离和常用助理返回。
 * [POS]: 无需外部模型，覆盖普通助理未完成首次引导的情况。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";
import { shot, visible } from "./AssistantStudyChecks";

test("小歪单击打开独立对话，切换时保留草稿", async () => {
  using app = await open("./Xiaowai.tsx", {platform:"macos",locale:"zh-CN",width:1320,height:840});
  await app.waitFor("id:sidebar-xiaowai");
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-panel");
  expect(app.shows("id:assistant-onboarding-card")).toBe(false);
  await app.waitFor("id:xiaowai-why");
  expect(app.shows("id:xiaowai-evidence")).toBe(false);
  expect(app.shows("id:xiaowai-disclosure")).toBe(false);
  for (const [id, label] of [["read","打开原文"],["check-source","分析这段"],["why","为什么推荐"],["ignore","忽略这篇"]]) {
    expect(app.accessibility("id:xiaowai-"+id)?.label).toBe(label);
  }
  await shot(app, "xiaowai-reading");
  await app.press("id:xiaowai-why");
  await app.waitFor("id:xiaowai-evidence");
  await shot(app, "xiaowai-match");
  await app.press("id:xiaowai-check-source");
  await app.waitFor("id:xiaowai-disclosure");
  expect(app.shows("id:xiaowai-evidence")).toBe(false);
  await app.press("id:xiaowai-back");
  await app.waitFor("id:xiaowai-check-source");
  expect(app.storage()["analysis"]).toBe(undefined);
  await app.press("id:xiaowai-check-source");
  await app.waitFor("id:xiaowai-confirm");
  await app.press("id:xiaowai-confirm");
  await app.waitFor("id:xiaowai-answer");
  const sent = JSON.parse(app.storage()["payload"]!);
  expect(sent.context).toBe("观测记录显示，沿海湿地恢复后，越冬候鸟的种类逐年增加。");
  expect(sent.articleId).toBe(undefined);
  expect(app.shows("text:- [观测记录](sip://open/media/bird123)")).toBe(true);
  expect(app.storage()["analysis"]).toContain("哪些有依据，哪些是推测");
  await app.press("id:xiaowai-workers");
  expect(app.shows("id:chat-md-table-grid")).toBe(false);
  expect(app.shows("id:chat-md-table-compact")).toBe(false);
  await app.press("id:xiaowai-save");
  await app.waitUntil(() => app.shows("id:chat-md-table-grid") || app.shows("id:chat-md-table-compact"));
  expect(app.shows("text:斑头雁")).toBe(true);
  expect(app.shows("id:xiaowai-task")).toBe(false);
  await app.type("id:ai-composer-input", "核实这篇的证据");
  await app.waitFor("id:xiaowai-delegate");
  await shot(app, "xiaowai");
  await app.press("id:sidebar-assistant-btn");
  await app.waitUntil(() => !app.shows("id:xiaowai-panel"));
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-panel");
  expect(app.value("id:ai-composer-input")).toBe("核实这篇的证据");
  await app.setViewport(460,670);
  await shot(app, "xiaowai-compact");
  await app.press("id:assistant-header-persona-btn");
  await app.waitUntil(() => !app.shows("id:xiaowai-panel"));
});

test("小歪只有标题时不重复摘录，忽略文章不触发分析", async () => {
  using app = await open("./Xiaowai.tsx", {platform:"macos",locale:"zh-CN",width:1320,height:840,storage:{titleOnly:"1"}});
  await app.waitFor("id:sidebar-xiaowai");
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-read");
  for (const id of ["excerpt","check-source","why"]) expect(app.shows("id:xiaowai-"+id)).toBe(false);
  await app.press("id:xiaowai-ignore");
  await app.waitFor("id:xiaowai-check");
  expect(app.shows("id:xiaowai-item")).toBe(false);
  expect(app.storage()["analysis"]).toBe(undefined);
});

test("小歪英文窄窗可查看和取消摘录分析", async () => {
  using app = await open("./Xiaowai.tsx", {platform:"macos",locale:"en",width:1280,height:840});
  await app.waitFor("id:sidebar-xiaowai");
  await app.press("id:sidebar-xiaowai");
  await app.waitFor("id:xiaowai-check-source");
  await app.setViewport(460,670);
  await app.waitUntil(() => !!visible(app,"xiaowai-ignore"));
  expect(app.accessibility("id:xiaowai-check-source")?.label).toBe("Analyze excerpt");
  await app.press("id:xiaowai-check-source");
  await app.waitUntil(() => !!visible(app,"xiaowai-back"));
  for (const id of ["confirm","back","disclosure"]) {
    const frame = visible(app,"xiaowai-"+id)!;
    expect(frame).toBeTruthy();
    expect(frame.x + frame.width).toBeLessThanOrEqual(460.5);
  }
  await shot(app,"xiaowai-analysis");
  await app.press("id:xiaowai-back");
  await app.waitFor("id:xiaowai-read");
  expect(app.storage()["analysis"]).toBe(undefined);
});
