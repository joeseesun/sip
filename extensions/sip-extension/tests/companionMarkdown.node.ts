/**
 * [INPUT]: 模拟 AI 返回的 Markdown 文本（含标题、列表、代码块、表格、引用、链接、XSS 负载与 `<think>` 标签）。
 * [OUTPUT]: 验证伴读 Markdown 渲染输出正确的语义标签、转义 HTML 与危险协议，并正确归一化 `• ` 符号和折叠 `<think>`。
 * [POS]: 零依赖安全 Markdown 渲染器的单元测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import test from "node:test";
import { renderCompanionMarkdown, splitThinkContent } from "../src/lib/companionMarkdown.ts";

test("splitThinkContent 提取闭合与未闭合的思考块", () => {
  const closed = splitThinkContent("<think>先理清语境</think>**译法拆解**\n正文");
  assert.equal(closed.think, "先理清语境");
  assert.equal(closed.answer, "**译法拆解**\n正文");

  const open = splitThinkContent("前置正文<think>未闭合思考");
  assert.equal(open.think, "未闭合思考");
  assert.equal(open.answer, "前置正文");
});

test("渲染加粗、行内代码、列表、• 项目符号归一化与标题", () => {
  const md = [
    "### 为什么这样翻",
    "",
    "**译法拆解**",
    "- **workstream**: 指`工作流`",
    "• 保留 *语境* 含义",
    "  - 嵌套子项 ~~旧译法~~",
  ].join("\n");
  const html = renderCompanionMarkdown(md);
  assert.match(html, /<h3>为什么这样翻<\/h3>/);
  assert.match(html, /<strong>译法拆解<\/strong>/);
  assert.match(html, /<strong>workstream<\/strong>: 指<code>工作流<\/code>/);
  assert.match(html, /保留 <em>语境<\/em> 含义/);
  assert.match(html, /<ul>.*<ul><li>嵌套子项 <del>旧译法<\/del><\/li><\/ul>.*<\/ul>/);
});

test("围栏代码块转义 HTML 并带复制按钮，危险链接被拒绝", () => {
  const md = [
    "```html",
    "<script>alert(1)</script>",
    "```",
    "",
    "安全链接：[Sip](https://sip.qiaomu.ai) 与危险：[点击](javascript:alert(1))",
  ].join("\n");
  const html = renderCompanionMarkdown(md);
  assert.match(html, /class="cb-md-codewrap"/);
  assert.match(html, /data-copy-code="1"/);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script>"));
  assert.match(html, /<a href="https:\/\/sip\.qiaomu\.ai" target="_blank" rel="noopener noreferrer">Sip<\/a>/);
  assert.ok(!html.includes('href="javascript:'));
});

test("支持 GFM 表格、引用块和思考过程折叠", () => {
  const md = [
    "<think>分析句型</think>",
    "> 这是一段引用",
    "",
    "| 英文 | 中文 |",
    "| --- | --- |",
    "| workstream | 工作流 |",
  ].join("\n");
  const html = renderCompanionMarkdown(md);
  assert.match(html, /<details class="cb-think"><summary>思考过程<\/summary>/);
  assert.match(html, /<blockquote><p>这是一段引用<\/p><\/blockquote>/);
  assert.match(html, /<table><thead><tr><th>英文<\/th><th>中文<\/th><\/tr><\/thead><tbody><tr><td>workstream<\/td><td>工作流<\/td><\/tr><\/tbody><\/table>/);
});
