/**
 * [INPUT]: selectionPopoverModel / selectionPopoverView / selectionEngineChoice 与 linkedom。
 * [OUTPUT]: 校验选区卡几何定位、稳定划线 ID、短词识别、对比译文交换条件与精简模板结构。
 * [POS]: 毫秒级 Node 单测，无需启动 Chromium。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { SelectionEngineChoice } from "../src/lib/selectionEngineChoice.ts";
import {
  computePopoverPosition,
  currentTranslation,
  isShortEnglishTerm,
  makeHighlightExternalId,
  type CardUiState,
  type PopoverOpenOptions,
} from "../src/lib/selectionPopoverModel.ts";
import { lookupCardView, translatedCardHtml } from "../src/lib/selectionPopoverView.ts";
import type { LookupResponse } from "../src/lib/types.ts";

function makeChoice(engine: "auto" | "google" | "microsoft" | "bilibili" | "ai" = "microsoft") {
  const choice = new SelectionEngineChoice(
    () => ({ translateEngine: engine, selectionTranslateEngine: null, selectionEngines: null }),
    async () => {},
  );
  choice.begin();
  return choice;
}

function fakeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON() {
      return this;
    },
  } as DOMRect;
}

test("computePopoverPosition stays within viewport and flips above when tight below", () => {
  const below = computePopoverPosition(
    { left: 40, top: 80, right: 160, bottom: 100, width: 120, height: 20 },
    { width: 320, height: 180 },
    { width: 800, height: 600 },
  );
  assert.equal(below.placement, "below");
  assert.equal(below.top, 110);
  assert.equal(below.left, 40);

  const above = computePopoverPosition(
    { left: 700, top: 520, right: 790, bottom: 540, width: 90, height: 20 },
    { width: 320, height: 180 },
    { width: 800, height: 600 },
  );
  assert.equal(above.placement, "above");
  assert.ok(above.left + 320 <= 800 - 10);
  assert.ok(above.top >= 10 && above.top < 520);
});

test("makeHighlightExternalId is stable across whitespace/hash and differentiates context", () => {
  const a = makeHighlightExternalId("https://example.com/p#sec1", "Hello   World", "pre", "suf");
  const b = makeHighlightExternalId("https://example.com/p/", "hello world", "pre", "suf");
  const c = makeHighlightExternalId("https://example.com/p/", "hello world", "other", "suf");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.startsWith("ext-hl:"));
});

test("isShortEnglishTerm classifies words vs sentences", () => {
  assert.equal(isShortEnglishTerm("resilient"), true);
  assert.equal(isShortEnglishTerm("feedback loop"), true);
  assert.equal(isShortEnglishTerm("A clear record makes the change easier to follow."), false);
  assert.equal(isShortEnglishTerm("中文短语"), false);
});

test("currentTranslation falls back to compareResult when primary lookup fails", () => {
  const state: CardUiState = {
    loading: false,
    compareResult: { ok: true, engine: "google", translation: "对比译文" },
  };
  assert.equal(currentTranslation({ ok: false, error: "fail" }, state), "对比译文");
  assert.equal(currentTranslation({ ok: false, error: "fail" }, { ...state, loading: true }), "");
});

test("lookupCardView renders 1-line collapsible original, Bob-style checkbox multi-engine stack, and inline TTS bar", () => {
  const choice = makeChoice("microsoft");
  const opts: PopoverOpenOptions = {
    text: "A clear record makes the change easier to follow when revising complex drafts.",
    sentence: "A clear record makes the change easier to follow when revising complex drafts.",
    rect: fakeRect(20, 40, 200, 22),
    sourceKind: "web",
    sourceUrl: "https://example.com/article",
    sourceTitle: "Article",
  };
  const data: LookupResponse = {
    ok: true,
    mode: "translate",
    engine: "microsoft",
    engineLabel: "微软翻译",
    translation: "清晰的记录有助于理解变化。",
  };
  const view = lookupCardView(opts, data, { loading: false, engineMenuOpen: false }, choice);
  const { document } = parseHTML(`<div>${view.html}</div>`);
  assert.ok(!view.html.includes("划词默认"));
  assert.ok(!view.html.includes("设为默认"));
  // 单行可折叠原文条默认收起
  const origBtn = document.querySelector("[data-act='toggle-orig']");
  assert.ok(origBtn);
  assert.equal(origBtn.getAttribute("aria-expanded"), "false");
  assert.ok(!origBtn.classList.contains("expanded"));
  // 引擎菜单触发器与复选框
  const trigger = document.querySelector("[data-act='toggle-engine-menu']");
  assert.ok(trigger);
  assert.match(trigger.textContent || "", /微软翻译/);
  assert.equal(document.querySelector("[role='menu']"), null);
  assert.equal(document.querySelector("[data-act='compare']"), null);

  // 展开原文 + 勾选两个引擎并行翻译 + 内联朗读条
  choice.toggleEngine("google");
  const openView = lookupCardView(
    opts,
    data,
    {
      loading: false,
      origExpanded: true,
      engineMenuOpen: true,
      preferredEngine: "microsoft",
      engineResults: {
        microsoft: { engine: "microsoft", loading: false, data },
        google: {
          engine: "google",
          loading: false,
          data: { ok: true, engine: "google", engineLabel: "谷歌翻译", translation: "清楚记录更便于跟踪变更。" },
        },
      },
      tts: { status: "playing", mode: "local", currentIndex: 1, total: 2, modelLabel: "Kokoro" },
    },
    choice,
  );
  const openDoc = parseHTML(`<div>${openView.html}</div>`).document;
  assert.equal(openDoc.querySelector("[data-act='toggle-orig']")?.getAttribute("aria-expanded"), "true");
  assert.ok(openDoc.querySelector("[role='menu']"));
  const checks = openDoc.querySelectorAll("[role='menuitemcheckbox'][aria-checked='true']");
  assert.equal(checks.length, 2);
  assert.equal(openDoc.querySelectorAll("[data-engine-block]").length, 2);
  assert.ok(openDoc.querySelector("[data-adopt-engine='google']"));
  assert.ok(openDoc.querySelector("[data-copy-engine='google']"));
  assert.ok(openDoc.querySelector(".tts-bar"));
  assert.match(openDoc.querySelector(".tts-bar")?.textContent || "", /Kokoro · 1\/2/);
  assert.ok(openDoc.querySelector("[data-act='tts-toggle-pause']"));
  assert.ok(openDoc.querySelector("[data-act='tts-stop']"));
});

test("translatedCardHtml preserves status text and bilingual save action", () => {
  const html = translatedCardHtml(
    { loading: false, statusText: "已保存整段双语" },
    {
      kind: "paragraph",
      selected: "原链接保留",
      original: "This article preserves its native reference link.",
      translation: "首段完成，原链接保留。",
      prefix: "",
      suffix: "",
      isCurrent: () => true,
      revealOriginal: () => {},
    },
  );
  const { document } = parseHTML(`<div>${html}</div>`);
  assert.equal(document.querySelector("[role='status']")?.textContent, "已保存整段双语");
  assert.match(html, /保存整段双语|已保存整段双语/);
});
