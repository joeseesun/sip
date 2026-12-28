/**
 * [INPUT]: 真实主界面，进程内会话和固定的候鸟示例。
 * [OUTPUT]: 模拟缺失摘录，模拟 Markdown 回执与本地存入对话，不改其他整机测试使用的会话索引。
 * [POS]: 小歪原生窗口测试。模型回执仅在本地生成。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { mount, Storage } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { activeAssistantPersona, assistantConfig, assistantSessions } from "../src/store/assistant";
import { SipShell } from "../src/components/SipShell";

const sample = {
  id: "wetland", articleId: "wetland", title: "沿海湿地的冬天，候鸟回来了吗？",
  quote: "观测记录显示，沿海湿地恢复后，越冬候鸟的种类逐年增加。",
  reason: "延伸阅读 · 沿海湿地", signals: ["搜索 · 沿海湿地"],
};
sipApi.getAssistantState = async () => ({
  config: { ...assistantConfig(), quietHoursStart: 0, quietHoursEnd: 0 },
  sessions: assistantSessions(), activePersona: activeAssistantPersona(),
  presets: [], messages: [], unreadCount: 0, nextStep: null,
});
sipApi.switchAssistantSession = async (from, target) => ({
  ok: from === assistantSessions().active,
  sessions: { active: target, others: [], returnSession: target === "0" ? from : undefined },
  messages: [],
});
let dismissed = false;
sipApi.xiaowaiWatch = async input => {
  if (input.action === "dismiss") dismissed = true;
  const article = await Storage.getItem("titleOnly") ? {...sample, quote:sample.title, signals:[]} : sample;
  return { item: input.action === "peek" && !dismissed ? article : null, searches: ["沿海湿地"] };
};
sipApi.xiaowaiTeam = async input => {
  await Storage.setItem("analysis", input.question);
  await Storage.setItem("payload", JSON.stringify(input));
  return {
    answer: input.context === sample.quote ? "- [观测记录](sip://open/media/bird123)" : "仅收到问题",
    workers: [{personaId:"shiba-editor",name:"柴主编",answer:"| 观测年份 | 鸟种 |\n| --- | --- |\n| 2025 | 斑头雁 |"},
      {personaId:"capybara-zen",name:"卡皮巴拉",answer:"再看统计口径。"}],
  };
};
sipApi.appendAssistantTurn = async request => ({
  ok: true, messages: [
    { id:"u1", role:"user", content:request.userContent, createdAt:Date.now() },
    { id:"a1", role:"assistant", content:request.assistantContent, createdAt:Date.now()+1 },
  ]
});
mount(() => <Window id="main" title="小歪"><SipShell /></Window>);
