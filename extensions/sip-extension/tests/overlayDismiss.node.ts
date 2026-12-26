/**
 * [INPUT]: 使用 linkedom 构造最小 DOM 与模拟 ShadowRoot，驱动各类浮层控制器。
 * [OUTPUT]: 验证知识检索、译图卡片、悬浮球菜单、划线批注与选区触发胶囊的点击外部、捕获阶段注册与 Esc 关闭行为。
 * [POS]: 扩展浮层关闭逻辑回归测试，无需启动浏览器。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { FloatingPill } from "../src/lib/floatingPill.ts";
import { ImageOverlay } from "../src/lib/imageOverlay.ts";
import { KnowledgeSpotlight } from "../src/lib/knowledgeSpotlight.ts";
import { SelectionEngineChoice } from "../src/lib/selectionEngineChoice.ts";
import { SelectionPopover } from "../src/lib/selectionPopover.ts";
import { DEFAULT_EXT_SETTINGS } from "../src/lib/types.ts";
import { WebHighlighter } from "../src/lib/webHighlighter.ts";

function setupDom(t: TestContext) {
  const { document, window } = parseHTML("<html><head></head><body><button id='page-btn'>stop</button></body></html>");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
  Object.defineProperty(window, "requestAnimationFrame", { configurable: true, value: () => 1 });
  Object.defineProperty(window, "cancelAnimationFrame", { configurable: true, value: () => {} });

  const capturedListeners: Array<{ type: string; capture: boolean }> = [];
  const origDocAdd = document.addEventListener.bind(document);
  document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    capturedListeners.push({ type, capture });
    return origDocAdd(type, listener, options);
  }) as typeof document.addEventListener;

  const shadows = new WeakMap<Element, ShadowRoot>();
  const proto = Object.getPrototypeOf(document.createElement("div"));
  const origAttach = proto.attachShadow;
  t.mock.method(proto, "attachShadow", function (this: HTMLElement, opts: ShadowRootInit) {
    const sr = origAttach.call(this, opts) as ShadowRoot;
    shadows.set(this, sr);
    return sr;
  });
  const bind = (key: string, value: unknown) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, key, prev);
      else Reflect.deleteProperty(globalThis, key);
    });
    Object.defineProperty(globalThis, key, { configurable: true, value });
  };
  bind("document", document);
  bind("window", window);
  bind("location", { href: "https://example.invalid/article", hostname: "example.invalid" });
  bind("MutationObserver", class {
    observe() {}
    disconnect() {}
  });
  bind("browser", {
    runtime: {
      sendMessage: async () => ({ ok: false, error: "offline" }),
    },
  });

  const makeKey = (key: string) =>
    Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), {
      key,
      isComposing: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
    });

  return {
    document,
    window,
    capturedListeners,
    makeKey,
    shadowOf: (el: Element | null) => (el ? shadows.get(el) ?? null : null),
  };
}

test("KnowledgeSpotlight 点击面板内（含事件重定向到 host）不关闭，点遮罩或按 Esc 可关闭", (t) => {
  const { document, window, capturedListeners, makeKey, shadowOf } = setupDom(t);
  const spot = new KnowledgeSpotlight();
  spot.open();
  try {
    assert.ok(capturedListeners.some((l) => l.type === "keydown" && l.capture));

    const host = document.getElementById("sip-ext-spotlight-host");
    assert.ok(host);
    const shadow = shadowOf(host);
    assert.ok(shadow);
    const panel = shadow.querySelector(".panel");
    assert.ok(panel);

    // 模拟 Shadow DOM Retargeting：ev.target 为 host，但 composedPath() 包含 panel
    const insideEv = new window.Event("mousedown", { bubbles: true, cancelable: true });
    Object.defineProperty(insideEv, "composedPath", { value: () => [panel, shadow, host, document.body, document, window] });
    host.dispatchEvent(insideEv);
    assert.ok(document.getElementById("sip-ext-spotlight-host"), "panel click must not close spotlight");

    // 焦点不在搜索框（如切到筛选芯片）时按 Esc 也能关闭
    const chip = shadow.querySelector<HTMLButtonElement>("[data-filter='article']")!;
    chip.focus();
    document.dispatchEvent(makeKey("Escape"));
    assert.equal(document.getElementById("sip-ext-spotlight-host"), null);

    // 重新打开后点击遮罩（composedPath 不包含 panel）可关闭
    spot.open();
    const host2 = document.getElementById("sip-ext-spotlight-host")!;
    const outsideEv = new window.Event("mousedown", { bubbles: true, cancelable: true });
    Object.defineProperty(outsideEv, "composedPath", { value: () => [host2, document.body, document, window] });
    host2.dispatchEvent(outsideEv);
    assert.equal(document.getElementById("sip-ext-spotlight-host"), null);
  } finally {
    spot.close();
  }
});

test("ImageOverlay 结果卡片以捕获阶段监听外部点击与 Esc，点击内部保持打开", async (t) => {
  const { document, window, capturedListeners, makeKey } = setupDom(t);
  const overlay = new ImageOverlay();
  assert.ok(capturedListeners.some((l) => l.type === "mousedown" && l.capture));
  assert.ok(capturedListeners.some((l) => l.type === "keydown" && l.capture));

  await overlay.translateImageUrl("https://example.invalid/pic.png");
  const host = document.getElementById("sip-ext-img-result-host");
  assert.ok(host);

  // 点击内部保持打开
  const insideEv = new window.Event("mousedown", { bubbles: true, cancelable: true });
  Object.defineProperty(insideEv, "composedPath", { value: () => [host, document.body, document, window] });
  host.dispatchEvent(insideEv);
  assert.ok(document.getElementById("sip-ext-img-result-host"));

  // 点击外部关闭
  document.body.dispatchEvent(new window.Event("mousedown", { bubbles: true, cancelable: true }));
  assert.equal(Boolean(document.getElementById("sip-ext-img-result-host")), false);

  // 重新打开后按 Esc 关闭
  await overlay.translateImageUrl("https://example.invalid/pic.png");
  assert.ok(document.getElementById("sip-ext-img-result-host"));
  document.dispatchEvent(makeKey("Escape"));
  assert.equal(Boolean(document.getElementById("sip-ext-img-result-host")), false);
});

test("FloatingPill 与 WebHighlighter 注册捕获阶段外部点击监听并正确关闭", (t) => {
  const { document, window, capturedListeners, makeKey, shadowOf } = setupDom(t);

  const pill = new FloatingPill({
    getState: () => ({ active: false, displayMode: "bilingual", highlights: [] }),
    onSetMode: () => {},
    onOpenCompanion: () => {},
    onClipPage: async () => ({ ok: true }),
    onHide: async () => {},
    onTopChange: () => {},
  });
  t.after(() => pill.unmount());
  pill.mount(42);
  assert.ok(capturedListeners.some((l) => l.type === "mousedown" && l.capture));
  assert.ok(capturedListeners.some((l) => l.type === "keydown" && l.capture));

  const host = document.getElementById("sip-ext-floating-pill-host")!;
  const shadow = shadowOf(host)!;
  const openMenu = () => {
    const toggle = shadow.querySelector<HTMLButtonElement>("[data-act='toggle']")!;
    toggle.dispatchEvent(Object.assign(new window.Event("click", { bubbles: true }), { detail: 0 }));
  };

  openMenu();
  assert.ok(shadow.querySelector(".menu"));
  document.body.dispatchEvent(new window.Event("mousedown", { bubbles: true, cancelable: true }));
  assert.equal(shadow.querySelector(".menu"), null);

  openMenu();
  assert.ok(shadow.querySelector(".menu"));
  document.dispatchEvent(makeKey("Escape"));
  assert.equal(shadow.querySelector(".menu"), null);

  // WebHighlighter 注册捕获阶段 mousedown 监听；keydown 保持冒泡以兼容内联改译 Esc
  capturedListeners.length = 0;
  const wh = new WebHighlighter();
  assert.ok(capturedListeners.some((l) => l.type === "mousedown" && l.capture));
  assert.ok(capturedListeners.some((l) => l.type === "keydown" && !l.capture));

  const openNote = (wh as unknown as { openNotePopover: (item: Record<string, unknown>) => void }).openNotePopover.bind(wh);
  openNote({ id: "hl1", quoteOrig: "测试划线", color: "amber" });
  assert.ok(document.getElementById("sip-ext-hl-note-host"));
  document.body.dispatchEvent(new window.Event("mousedown", { bubbles: true, cancelable: true }));
  assert.equal(Boolean(document.getElementById("sip-ext-hl-note-host")), false);
});

test("SelectionPopover 仅显示触发胶囊时渲染 AI 问答与翻译按钮，支持点击问答和按 Esc 关闭", (t) => {
  const { document, window, makeKey } = setupDom(t);
  const choice = new SelectionEngineChoice(() => ({ ...DEFAULT_EXT_SETTINGS }), async () => {});
  const pop = new SelectionPopover(choice);
  t.after(() => pop.hide());
  const asked: string[] = [];
  const rect = { left: 10, top: 10, right: 50, bottom: 30, width: 40, height: 20, x: 10, y: 10, toJSON: () => ({}) } as DOMRect;
  pop.showTriggerPill({
    text: "hello world",
    rect,
    sourceUrl: "https://example.invalid/article",
    sourceTitle: "Test",
    targetLang: "zh-CN",
    onAskSelection: (quote) => asked.push(typeof quote === "string" ? quote : quote.text),
  });
  assert.equal(pop.isOpen(), true);
  const shadow = document.getElementById("sip-ext-popover-host")?.shadowRoot;
  assert.ok(shadow);
  const askBtn = shadow.querySelector<HTMLButtonElement>("[data-pill-act='ask']");
  const trBtn = shadow.querySelector<HTMLButtonElement>("[data-pill-act='translate']");
  assert.equal(askBtn?.textContent?.trim(), "AI 问答");
  assert.equal(trBtn?.textContent?.trim(), "翻译");
  window.dispatchEvent(makeKey("Escape"));
  assert.equal(pop.isOpen(), false);

  pop.showTriggerPill({
    text: "context matters",
    rect,
    sourceUrl: "https://example.invalid/article",
    sourceTitle: "Test",
    targetLang: "zh-CN",
    onAskSelection: (quote) => asked.push(typeof quote === "string" ? quote : quote.text),
  });
  document.getElementById("sip-ext-popover-host")?.shadowRoot
    ?.querySelector<HTMLButtonElement>("[data-pill-act='ask']")?.click();
  assert.equal(pop.isOpen(), false);
  assert.deepEqual(asked, ["context matters"]);
});

test("SelectionPopover 固定图钉后外部点击不关闭，新选区原位复用，Esc 关闭并解除固定", async (t) => {
  const { document, window, makeKey } = setupDom(t);
  for (const [key, val] of [
    ["HTMLElement", window.HTMLElement],
    ["HTMLInputElement", window.HTMLInputElement],
    ["HTMLImageElement", window.HTMLImageElement],
    ["ShadowRoot", window.ShadowRoot ?? class {}],
    ["location", { href: "https://example.invalid/a", hostname: "example.invalid" }],
  ] as const) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value: val });
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, key, prev);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const origSend = (globalThis as { browser?: { runtime?: { sendMessage?: unknown } } }).browser;
  Object.defineProperty(globalThis, "browser", {
    configurable: true,
    value: { runtime: { sendMessage: async () => ({ ok: true, translation: "测试译文", engineLabel: "Google 翻译" }) } },
  });
  t.after(() => {
    if (origSend !== undefined) Object.defineProperty(globalThis, "browser", { configurable: true, value: origSend });
    else Reflect.deleteProperty(globalThis, "browser");
  });
  const choice = new SelectionEngineChoice(() => ({ ...DEFAULT_EXT_SETTINGS }), async () => {});
  const pop = new SelectionPopover(choice);
  t.after(() => pop.hide());
  const rect = { left: 20, top: 30, right: 90, bottom: 50, width: 70, height: 20, x: 20, y: 30, toJSON: () => ({}) } as DOMRect;
  await pop.open({ text: "hello world test sentence", rect, sourceUrl: "https://example.invalid/a", sourceTitle: "A", targetLang: "zh-CN" });

  const shadow = document.getElementById("sip-ext-popover-host")?.shadowRoot;
  const pinBtn = shadow?.querySelector<HTMLButtonElement>("[data-act='toggle-pin']");
  assert.ok(pinBtn);
  assert.equal(pinBtn.getAttribute("aria-pressed"), "false");
  pinBtn.click();
  assert.equal(shadow?.querySelector("[data-act='toggle-pin']")?.getAttribute("aria-pressed"), "true");

  // 固定时点击页面空白处不关闭
  document.dispatchEvent(Object.assign(new window.Event("mousedown", { bubbles: true }), { composedPath: () => [document.body] }));
  assert.equal(pop.isOpen(), true);

  // 新选区原位复用且保持固定状态
  const rect2 = { left: 240, top: 300, right: 310, bottom: 320, width: 70, height: 20, x: 240, y: 300, toJSON: () => ({}) } as DOMRect;
  await pop.open({ text: "second sentence here", rect: rect2, sourceUrl: "https://example.invalid/a", sourceTitle: "A", targetLang: "zh-CN" });
  assert.equal(pop.isOpen(), true);
  assert.equal(document.getElementById("sip-ext-popover-host")?.shadowRoot?.querySelector("[data-act='toggle-pin']")?.getAttribute("aria-pressed"), "true");

  // 按 Esc 关闭后解除固定
  window.dispatchEvent(makeKey("Escape"));
  assert.equal(pop.isOpen(), false);
  await pop.open({ text: "third sentence", rect: rect2, sourceUrl: "https://example.invalid/a", sourceTitle: "A", targetLang: "zh-CN" });
  assert.equal(document.getElementById("sip-ext-popover-host")?.shadowRoot?.querySelector("[data-act='toggle-pin']")?.getAttribute("aria-pressed"), "false");
});
