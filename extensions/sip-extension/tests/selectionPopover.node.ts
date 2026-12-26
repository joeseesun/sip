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
    () => ({ translateEngine: engine, selectionTranslateEngine: null }),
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

test("lookupCardView renders clean popover without redundant default bar and exposes engine menu trigger", () => {
  const choice = makeChoice("microsoft");
  const opts: PopoverOpenOptions = {
    text: "A clear record makes the change easier to follow",
    sentence: "A clear record makes the change easier to follow when revising.",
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
  const trigger = document.querySelector("[data-act='toggle-engine-menu']");
  assert.ok(trigger);
  assert.match(trigger.textContent || "", /微软翻译/);
  assert.equal(document.querySelector("[role='menu']"), null);

  const openView = lookupCardView(
    opts,
    data,
    {
      loading: false,
      engineMenuOpen: true,
      compareOpen: true,
      compareEngine: "google",
      compareResult: { ok: true, engine: "google", translation: "清楚记录更便于跟踪变更。" },
    },
    choice,
  );
  const openDoc = parseHTML(`<div>${openView.html}</div>`).document;
  assert.ok(openDoc.querySelector("[role='menu']"));
  assert.ok(openView.html.includes("用这版"));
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
