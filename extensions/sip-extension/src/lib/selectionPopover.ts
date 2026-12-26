/**
 * [INPUT]: 原文和译文选区、卡片模板、多引擎并行勾选与 Sip 学习服务。
 * [OUTPUT]: 在同一卡片内联朗读（不再弹出悬浮窗）。支持单行折叠原文点击展开、Bob 式多引擎勾选并行对照与选用，以及快速追问并将原文、译文与问题一并交给侧边栏/抽屉。复制、划线和重试使用选用结果。
 * [POS]: 网页与字幕共用的选区卡控制器，负责焦点、菜单关闭、并行请求、内联朗读与追问交接。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { speakEnglishWithBestVoice } from "./companionPresentation.ts";
import { createInlineTtsPlayer } from "./inlineTtsPlayer.ts";
import type { TranslatedSelection } from "./selectionAnchor.ts";
import { SELECTION_ENGINE_LABELS, type SelectionEngineChoice } from "./selectionEngineChoice.ts";
import { bindSavedEdits } from "./selectionSavedEdits.ts";
import {
  computePopoverPosition,
  currentTranslation,
  lookupTextResult,
  selectionLookup,
  isShortEnglishTerm,
  makeHighlightExternalId,
  type CardUiState,
  type EngineLookupSlot,
  type PopoverOpenOptions,
} from "./selectionPopoverModel.ts";
import { lookupCardView, replacePopoverCardHtml, SELECTION_POPOVER_CSS, translatedCardHtml } from "./selectionPopoverView.ts";
import { sendBgMessage } from "./storage.ts";
import type {
  BridgeStatus,
  LookupResponse,
  SelectionAskPayload,
  SentenceAnalysisResponse,
  TranslateEngine,
  WebHighlightItem,
  WordAtlasData,
  WordMemoryTipsResponse,
} from "./types.ts";
import { normalizeSelectionTranslateEngine } from "./types.ts";
import { extractPhraseCandidates } from "./vocabHighlighter.ts";

export { computePopoverPosition, makeHighlightExternalId } from "./selectionPopoverModel.ts";
export type { PopoverOpenOptions, RectBox } from "./selectionPopoverModel.ts";

const POPOVER_HOST_ID = "sip-ext-popover-host";

function speakText(text: string, lang = "en-US"): void {
  const accent = /en-gb/i.test(lang) ? "uk" : "us";
  speakEnglishWithBestVoice(text, accent);
}

export class SelectionPopover {
  private host: HTMLDivElement | null = null;
  private shadow: ShadowRoot | null = null;
  private cardEl: HTMLDivElement | null = null;
  private currentOpts: PopoverOpenOptions | null = null;
  private currentData: LookupResponse | null = null;
  private cardState: CardUiState = { loading: false };
  private activeAudio: HTMLAudioElement | null = null;
  private requestSeq = 0;
  private copiedTimer: number | undefined;
  private engineSeqs = new Map<TranslateEngine, number>();
  private readonly ttsPlayer = createInlineTtsPlayer((tts) => {
    this.cardState = { ...this.cardState, tts };
    if (this.cardEl && this.currentOpts) this.renderCard(this.cardEl);
  });
  private openedUrl = "";
  private previousFocus: HTMLElement | null = null;
  private pinned = false;
  private customPos: { left: number; top: number } | null = null;
  private cleanupDrag: (() => void) | null = null;
  private readonly engineChoice: SelectionEngineChoice;

  constructor(engineChoice: SelectionEngineChoice) {
    this.engineChoice = engineChoice;
    document.addEventListener(
      "mousedown",
      (ev) => {
        if (!this.host) return;
        if (this.pinned && this.cardEl) return;
        const path = ev.composedPath();
        if (!path.includes(this.host)) {
          this.hide();
        }
      },
      true,
    );
    window.addEventListener("blur", () => {
      if (!this.host || this.pinned) return;
      if (document.activeElement instanceof HTMLIFrameElement) {
        this.hide();
      }
    });
    // 卡片聚焦或正文无控件焦点时处理与卡片有关的按键。
    window.addEventListener("keydown", (ev) => {
      const card = this.cardEl;
      const active = this.shadow?.activeElement;
      const opts = this.currentOpts;
      const pageFocus = document.activeElement;
      const pageAtRest = !pageFocus || pageFocus === document.body || pageFocus === document.documentElement;
      if (!card && this.host && ev.key === "Escape" && !ev.isComposing && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        this.hide();
        return;
      }
      if (!card || !opts || (active ? !card.contains(active) : !pageAtRest) || ev.isComposing) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const key = ev.key.toLowerCase();
      if (key === "escape") {
        ev.preventDefault();
        ev.stopPropagation();
        const state = this.cardState;
        if (state.engineMenuOpen) {
          this.cardState = { ...state, engineMenuOpen: false };
          this.renderCard(card);
          card.querySelector<HTMLButtonElement>("[data-act='toggle-engine-menu']")?.focus();
          return;
        }
        if (state.savedHighlight && state.hlNote?.trim() !== (state.persistedHlNote ?? "")) {
          state.noteSavedMsg = "批注尚未保存。按 Enter 保存。";
          this.renderCard(card);
          card.querySelector<HTMLInputElement>("[data-role='quick-note']")?.focus();
        } else {
          this.hide();
        }
        return;
      }
      if (active instanceof HTMLInputElement) {
        if (key === "enter") {
          ev.preventDefault();
          ev.stopPropagation();
          if (active.dataset.role === "quick-followup") {
            card.querySelector<HTMLButtonElement>("[data-act='followup-send']")?.click();
          } else {
            card.querySelector<HTMLButtonElement>("[data-act='save-note']")?.click();
          }
        } else if (ev.key.length === 1) {
          ev.stopPropagation();
        }
        return;
      }
      if (ev.repeat) return;
      const translated = opts.translatedSelection;
      const isTerm = !translated && isShortEnglishTerm(opts.text);
      const canSave = translated
        ? translated.kind === "paragraph"
        : !isTerm && this.currentData && !this.currentData.offline && !this.cardState.loading;
      let action: (() => void) | undefined;
      if (key === "h" && canSave && !this.cardState.saved) {
        action = () => void this.saveHighlightAction(card);
      } else if (key === "s" && isTerm && this.currentData?.ok && !this.cardState.saved) {
        action = () => card.querySelector<HTMLButtonElement>("[data-act='save-vocab']")?.click();
      } else if (key === "c") {
        action = () => card.querySelector<HTMLButtonElement>("[data-act='copy']")?.click();
      } else if (key === "a" && isTerm) {
        action = () => speakText(opts.text);
      }
      if (!action) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (!active) card.focus({ preventScroll: true });
      action();
    }, true);
    window.addEventListener("resize", () => {
      if (this.cardEl && this.currentOpts) {
        this.reposition(this.cardEl, this.currentOpts.rect);
      }
    });
  }

  isOpen(): boolean {
    return Boolean(this.host?.isConnected);
  }

  private ensureHost(): ShadowRoot {
    if (this.host && this.shadow) return this.shadow;
    const host = document.createElement("div");
    host.id = POPOVER_HOST_ID;
    host.className = "sip-ext-root";
    host.style.cssText = "position:fixed;top:0;left:0;z-index:2147483647;pointer-events:none;";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = SELECTION_POPOVER_CSS;
    shadow.appendChild(style);
    document.documentElement.appendChild(host);
    this.host = host;
    this.shadow = shadow;
    return shadow;
  }

  private clearContent(): void {
    if (!this.shadow) return;
    this.cardEl = null;
    Array.from(this.shadow.children).forEach((el) => {
      if (el.tagName !== "STYLE") el.remove();
    });
  }

  private stopAudio(): void {
    this.ttsPlayer.stop();
    if (this.activeAudio) {
      try {
        this.activeAudio.pause();
      } catch {
        // ignore
      }
      this.activeAudio = null;
    }
  }

  showTriggerPill(opts: PopoverOpenOptions): void {
    const shadow = this.ensureHost();
    this.clearContent();
    this.currentOpts = opts;
    const pill = document.createElement("div");
    pill.className = "pill";
    pill.setAttribute("role", "toolbar");
    pill.setAttribute("aria-label", "选区操作");
    const translateLabel = opts.translatedSelection ? "摘录" : "翻译";
    const askIcon = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
    const translateIcon = opts.translatedSelection
      ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>`
      : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>`;
    pill.innerHTML = `<button type="button" class="pill-btn" data-pill-act="ask">${askIcon}<span>AI 问答</span></button><span class="pill-sep" aria-hidden="true"></span><button type="button" class="pill-btn" data-pill-act="translate">${translateIcon}<span>${translateLabel}</span></button>`;
    const placePill = (width: number, height: number) => {
      const pos = computePopoverPosition(
        opts.rect,
        { width, height },
        { width: window.innerWidth, height: window.innerHeight },
        8,
        8,
      );
      pill.style.left = `${pos.left}px`;
      pill.style.top = `${pos.top}px`;
    };
    placePill(162, 34);
    // Preserve native text selection when pressing trigger pill
    pill.addEventListener("mousedown", (ev) => ev.preventDefault());
    pill.querySelector("[data-pill-act='ask']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const quote = opts.text;
      const ask = opts.onAskSelection;
      this.hide();
      ask?.(quote);
    });
    pill.querySelector("[data-pill-act='translate']")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.open(opts);
    });
    shadow.appendChild(pill);
    if (pill.offsetWidth > 0 && pill.offsetHeight > 0) {
      placePill(pill.offsetWidth, pill.offsetHeight);
    }
  }

  async open(opts: PopoverOpenOptions): Promise<void> {
    const keepPinned = this.pinned && Boolean(this.cardEl);
    const keepPos = keepPinned
      ? this.customPos ?? (this.cardEl ? { left: this.cardEl.offsetLeft, top: this.cardEl.offsetTop } : null)
      : null;
    this.cleanupDrag?.();
    this.cleanupDrag = null;
    const focused = document.activeElement;
    if (focused !== this.host) this.previousFocus = focused instanceof HTMLElement ? focused : null;
    this.stopAudio();
    this.requestSeq += 1;
    this.engineSeqs.clear();
    clearTimeout(this.copiedTimer);
    this.currentOpts = opts;
    this.openedUrl = location.href;
    this.engineChoice.begin();
    this.currentData = null;
    this.pinned = keepPinned;
    this.customPos = keepPos;
    const activeEngines = this.engineChoice.activeEngines;
    const engineResults: Partial<Record<TranslateEngine, EngineLookupSlot>> = {};
    for (const eng of activeEngines) {
      engineResults[eng] = { engine: eng, loading: !opts.translatedSelection, data: null };
    }
    this.cardState = {
      loading: !opts.translatedSelection,
      atlasLoading: !opts.translatedSelection && isShortEnglishTerm(opts.text),
      origExpanded: false,
      engineResults,
      preferredEngine: activeEngines[0],
      copiedEngine: null,
      tts: { status: "idle", currentIndex: 0, total: 0 },
      hlColor: "amber",
      pinned: this.pinned,
    };
    const shadow = this.ensureHost();
    this.clearContent();

    const card = document.createElement("div");
    card.className = "card";
    card.tabIndex = -1;
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", opts.translatedSelection ? "保存双语段落" : "Sip 语境查词与高亮");
    // Prevent non-input button clicks from collapsing the user's text selection
    card.addEventListener("mousedown", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target && !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
        ev.preventDefault();
      }
    });
    card.addEventListener("click", (ev) => {
      if (!this.cardState.engineMenuOpen) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".engine-menu, [data-act='toggle-engine-menu'], [data-engine]")) return;
      this.cardState = { ...this.cardState, engineMenuOpen: false };
      this.renderCard(card);
    });
    // Header drag handle (keeps text selection intact & preserves custom position)
    card.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      if (!target?.closest(".head")) return;
      if (target.closest("[data-no-drag], button, input, textarea, a")) return;
      ev.preventDefault();
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startLeft = card.offsetLeft;
      const startTop = card.offsetTop;
      card.classList.add("dragging");
      const onMove = (moveEv: PointerEvent) => {
        const w = card.offsetWidth || Math.min(356, window.innerWidth - 20);
        const h = card.offsetHeight || 220;
        const maxLeft = Math.max(10, window.innerWidth - w - 10);
        const maxTop = Math.max(10, window.innerHeight - h - 10);
        const left = Math.min(maxLeft, Math.max(10, startLeft + moveEv.clientX - startX));
        const top = Math.min(maxTop, Math.max(10, startTop + moveEv.clientY - startY));
        this.customPos = { left, top };
        card.style.left = `${left}px`;
        card.style.top = `${top}px`;
      };
      const onEnd = () => {
        card.classList.remove("dragging");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        this.cleanupDrag = null;
      };
      this.cleanupDrag?.();
      this.cleanupDrag = onEnd;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    });
    // Prevent scroll-through to underlying page while respecting nested scrollers
    card.addEventListener(
      "wheel",
      (ev) => {
        const body = card.querySelector<HTMLElement>(".body");
        if (!body) return;
        const path = ev.composedPath();
        if (!path.includes(body)) return;
        for (const node of path) {
          if (node === body) break;
          if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight) {
            const ov = getComputedStyle(node).overflowY;
            if (ov === "auto" || ov === "scroll" || ov === "overlay") {
              const room = ev.deltaY < 0
                ? node.scrollTop > 0
                : node.scrollTop + node.clientHeight < node.scrollHeight - 1;
              if (room) return;
            }
          }
        }
        const atTop = ev.deltaY < 0 && body.scrollTop <= 0;
        const atBottom = ev.deltaY > 0 && body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
        if (atTop || atBottom) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      },
      { passive: false },
    );
    shadow.appendChild(card);
    this.cardEl = card;

    this.renderCard(card);
    card.focus({ preventScroll: true });
    if (!opts.translatedSelection) await this.fetchLookup(card, opts);
  }

  hide(): void {
    const restore = Boolean(this.shadow?.activeElement);
    this.cleanupDrag?.();
    this.cleanupDrag = null;
    this.pinned = false;
    this.customPos = null;
    this.requestSeq += 1;
    this.engineSeqs.clear();
    clearTimeout(this.copiedTimer);
    this.stopAudio();
    this.currentOpts = null;
    this.currentData = null;
    this.cardEl = null;
    if (this.host) {
      this.host.remove();
      this.host = null;
      this.shadow = null;
    }
    if (restore && this.previousFocus?.isConnected) this.previousFocus.focus({ preventScroll: true });
    this.previousFocus = null;
  }

  private reposition(card: HTMLElement, rect: DOMRect): void {
    const measuredW = card.offsetWidth || Math.min(356, window.innerWidth - 20);
    const measuredH = card.offsetHeight || 220;
    if (this.customPos) {
      const maxLeft = Math.max(10, window.innerWidth - measuredW - 10);
      const maxTop = Math.max(10, window.innerHeight - measuredH - 10);
      const left = Math.min(maxLeft, Math.max(10, this.customPos.left));
      const top = Math.min(maxTop, Math.max(10, this.customPos.top));
      this.customPos = { left, top };
      card.style.left = `${left}px`;
      card.style.top = `${top}px`;
    } else {
      const pos = computePopoverPosition(
        rect,
        { width: measuredW, height: measuredH },
        { width: window.innerWidth, height: window.innerHeight },
        10,
        10,
      );
      card.style.left = `${pos.left}px`;
      card.style.top = `${pos.top}px`;
      card.dataset.placement = pos.placement;
    }
    const body = card.querySelector<HTMLElement>(".body");
    if (body) {
      body.tabIndex = body.scrollHeight > body.clientHeight + 1 ? 0 : -1;
    }
  }

  private async fetchSingleEngine(
    card: HTMLElement,
    opts: PopoverOpenOptions,
    engine: TranslateEngine,
    isPrimary: boolean,
    parentSeq: number,
  ): Promise<void> {
    const engSeq = (this.engineSeqs.get(engine) ?? 0) + 1;
    this.engineSeqs.set(engine, engSeq);
    const startedUrl = this.openedUrl;
    const isTerm = isShortEnglishTerm(opts.text);
    const phraseCandidates =
      isPrimary && isTerm && opts.sentence ? extractPhraseCandidates(opts.sentence, opts.text) : [];

    const currentResults = { ...(this.cardState.engineResults ?? {}) };
    currentResults[engine] = { engine, loading: true, data: null };
    this.cardState = {
      ...this.cardState,
      engineResults: currentResults,
      ...(isPrimary ? { loading: true } : {}),
    };
    this.renderCard(card);

    let res: LookupResponse;
    try {
      res = await sendBgMessage<LookupResponse>({
        ...selectionLookup(opts, engine),
        ...(phraseCandidates.length ? { phraseCandidates } : {}),
      });
      if (
        parentSeq !== this.requestSeq ||
        engSeq !== this.engineSeqs.get(engine) ||
        location.href !== startedUrl ||
        !this.engineChoice.activeEngines.includes(engine)
      ) {
        return;
      }
      if (isPrimary && isTerm && res && !res.ok && !res.offline && res.errorCode !== "dictionary_miss") {
        const local = await sendBgMessage<LookupResponse>({
          type: "SIP_LOOKUP",
          text: opts.text,
          offlineOnly: true,
        }).catch(() => null);
        if (
          parentSeq !== this.requestSeq ||
          engSeq !== this.engineSeqs.get(engine) ||
          location.href !== startedUrl
        ) {
          return;
        }
        if (local?.engine === "offline" || local?.errorCode === "dictionary_miss") res = local;
      }
    } catch (e) {
      if (
        parentSeq !== this.requestSeq ||
        engSeq !== this.engineSeqs.get(engine) ||
        location.href !== startedUrl ||
        !this.engineChoice.activeEngines.includes(engine)
      ) {
        return;
      }
      res = {
        ok: false,
        error: e instanceof Error ? e.message : "查询失败，请确认 Sip 客户端已运行",
      };
    }

    const nextResults = { ...(this.cardState.engineResults ?? {}) };
    nextResults[engine] = { engine, loading: false, data: res };
    const preferred = this.cardState.preferredEngine ?? this.engineChoice.current;
    if (isPrimary || preferred === engine || !this.currentData) {
      this.currentData = res;
    }
    this.cardState = {
      ...this.cardState,
      engineResults: nextResults,
      ...(isPrimary ? { loading: false } : {}),
    };
    this.renderCard(card);
  }

  private async fetchLookup(card: HTMLElement, opts: PopoverOpenOptions): Promise<void> {
    const seq = ++this.requestSeq;
    const startedUrl = this.openedUrl;
    const isTerm = isShortEnglishTerm(opts.text);

    if (isTerm) {
      this.cardState = { ...this.cardState, atlasLoading: true };
      void sendBgMessage<WordAtlasData>({ type: "SIP_ATLAS_LOOKUP", word: opts.text })
        .then((atlas) => {
          if (seq !== this.requestSeq || location.href !== startedUrl) return;
          this.cardState = {
            ...this.cardState,
            atlas: atlas?.ok && atlas.found ? atlas : null,
            atlasLoading: false,
          };
          this.renderCard(card);
        })
        .catch(() => {
          if (seq !== this.requestSeq || location.href !== startedUrl) return;
          this.cardState = { ...this.cardState, atlasLoading: false };
          this.renderCard(card);
        });
    }

    const engines = this.engineChoice.activeEngines.length
      ? [...this.engineChoice.activeEngines]
      : [this.engineChoice.current];
    await Promise.all(
      engines.map((eng, idx) => this.fetchSingleEngine(card, opts, eng, idx === 0, seq)),
    );
  }

  private async retryLookup(card: HTMLElement, opts: PopoverOpenOptions): Promise<void> {
    const engines = this.engineChoice.activeEngines.length
      ? [...this.engineChoice.activeEngines]
      : [this.engineChoice.current];
    const engineResults: Partial<Record<TranslateEngine, EngineLookupSlot>> = {};
    for (const eng of engines) {
      engineResults[eng] = { engine: eng, loading: true, data: null };
    }
    this.cardState = {
      ...this.cardState,
      loading: true,
      engineResults,
      statusText: undefined,
      statusTone: undefined,
      compareOpen: false,
      compareResult: null,
      compareEngine: undefined,
      compareLoading: false,
      translationMessage: undefined,
    };
    this.renderCard(card);
    await this.fetchLookup(card, opts);
  }

  private async saveHighlightAction(card: HTMLElement): Promise<void> {
    const opts = this.currentOpts;
    if (!opts || this.cardState.savingHighlight || this.cardState.saved) return;
    const paragraph = opts.translatedSelection;
    if (paragraph?.kind === "unavailable" || location.href !== this.openedUrl) return;
    if (!paragraph && (!this.currentData || this.currentData.offline || this.cardState.loading)) return;
    if (paragraph && !paragraph.isCurrent()) {
      this.cardState = { ...this.cardState, statusText: "原文或译文已更新，请重新选择。", statusTone: "err" };
      this.renderCard(card);
      return;
    }
    const color = this.cardState.hlColor ?? "amber";
    const note = this.cardState.hlNote?.trim() ?? "";
    const original = paragraph?.original ?? opts.text;
    const mainTranslation = paragraph?.translation
      ?? currentTranslation(this.currentData, this.cardState);
    const prefix = paragraph?.prefix ?? opts.prefix ?? "";
    const suffix = paragraph?.suffix ?? opts.suffix ?? "";
    const sourceUrl = opts.sourceUrl || location.href;
    const openedUrl = this.openedUrl;
    const anchorJson = JSON.stringify({
      quote: { exact: original, prefix, suffix },
      ...(paragraph
        ? { excerptScope: "paragraph", sourceLanguage: paragraph.sourceLanguage, translationLanguage: opts.targetLang }
        : { sentence: opts.sentence ?? "" }),
    });
    const externalId = makeHighlightExternalId(
      sourceUrl, original, prefix, suffix, opts.timestampSec, paragraph?.translation,
    );

    this.cardState = { ...this.cardState, savingHighlight: true };
    this.renderCard(card);

    try {
      const res = await sendBgMessage<{ ok?: boolean; highlight?: WebHighlightItem }>({
        type: "SIP_HIGHLIGHT_ADD",
        quoteOrig: original,
        quoteZh: mainTranslation,
        note,
        sourceKind: !paragraph && ["youtube", "bilibili", "netflix"].includes(opts.sourceKind ?? "")
          ? "media"
          : "article",
        sourceTitle: opts.sourceTitle || document.title,
        sourceAuthor: location.hostname,
        sourceUrl,
        timestampSec: opts.timestampSec,
        color,
        tags: [mainTranslation ? "双语摘录" : "原文摘录"],
        externalId,
        anchorJson,
      });
      if (this.currentOpts !== opts || location.href !== openedUrl) return;
      if (res?.ok && paragraph && !res.highlight?.id) {
        this.cardState = {
          ...this.cardState,
          savingHighlight: false,
          saved: true,
          statusText: "双语摘录已存，请在 Sip 中添加批注。",
          statusTone: "ok",
        };
      } else if (res?.ok) {
        const savedItem: WebHighlightItem = res.highlight ?? {
          id: externalId,
          externalId,
          quoteOrig: original,
          quoteZh: mainTranslation,
          note,
          color,
          sourceUrl,
          sourceTitle: opts.sourceTitle || document.title,
          anchorJson,
        };
        opts.onHighlightAdded?.(savedItem);
        this.cardState = {
          ...this.cardState,
          savingHighlight: false,
          saved: true,
          savedHighlight: savedItem,
          hlNote: savedItem.note ?? note,
          persistedHlNote: (savedItem.note ?? note).trim(),
          statusText: undefined,
          statusTone: undefined,
        };
      } else {
        this.cardState = {
          ...this.cardState,
          savingHighlight: false,
          statusText: "保存失败，请确认 Sip 已启动",
          statusTone: "err",
        };
      }
    } catch {
      if (this.currentOpts !== opts || location.href !== openedUrl) return;
      this.cardState = {
        ...this.cardState,
        savingHighlight: false,
        statusText: "保存失败，请确认 Sip 已启动",
        statusTone: "err",
      };
    }
    const focusNote = this.cardState.savedHighlight && this.shadow?.activeElement === card;
    this.renderCard(card);
    if (focusNote) card.querySelector<HTMLInputElement>("[data-role='quick-note']")?.focus();
  }

  private async playAtlasAudio(card: HTMLElement, id: string, kind: "uk" | "us"): Promise<void> {
    this.stopAudio();
    this.cardState = { ...this.cardState, audioPlaying: kind };
    this.renderCard(card);
    try {
      const res = await sendBgMessage<{ ok?: boolean; dataUrl?: string }>({
        type: "SIP_ATLAS_AUDIO",
        id,
        kind,
      });
      if (res?.ok && res.dataUrl) {
        const audio = new Audio(res.dataUrl);
        this.activeAudio = audio;
        audio.onended = () => {
          this.activeAudio = null;
          this.cardState = { ...this.cardState, audioPlaying: null };
          this.renderCard(card);
        };
        audio.onerror = () => {
          this.activeAudio = null;
          speakText(this.currentOpts?.text ?? "", kind === "uk" ? "en-GB" : "en-US");
          this.cardState = { ...this.cardState, audioPlaying: null };
          this.renderCard(card);
        };
        await audio.play();
        return;
      }
    } catch {
      // Fallback to SpeechSynthesis
    }
    speakText(this.currentOpts?.text ?? "", kind === "uk" ? "en-GB" : "en-US");
    this.cardState = { ...this.cardState, audioPlaying: null };
    this.renderCard(card);
  }

  private bindSavedActions(card: HTMLElement, opts: PopoverOpenOptions): void {
    card.querySelector("[data-act='continue']")?.addEventListener("click", () => this.hide());
    card.querySelector("[data-act='jump-saved']")?.addEventListener("click", () => {
      const id = this.cardState.savedHighlight?.id;
      if (!id || !opts.onJumpToHighlight) return;
      if (opts.translatedSelection?.kind === "paragraph") opts.translatedSelection.revealOriginal();
      this.hide();
      opts.onJumpToHighlight(id);
    });

    bindSavedEdits(card, opts, currentTranslation(this.currentData, this.cardState), () =>
      this.currentOpts === opts && location.href === this.openedUrl ? this.cardState : null,
      () => this.renderCard(card),
    );
  }

  private renderTranslatedCard(card: HTMLElement, opts: PopoverOpenOptions, selection: TranslatedSelection): void {
    replacePopoverCardHtml(card, translatedCardHtml(this.cardState, selection));
    this.reposition(card, opts.rect);
    this.bindSavedActions(card, opts);
    card.querySelector("[data-act='close']")?.addEventListener("click", () => this.hide());
    card.querySelector("[data-act='save-quote']")?.addEventListener("click", () => void this.saveHighlightAction(card));
    card.querySelector("[data-act='copy']")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(selection.selected);
        if (this.currentOpts === opts) this.cardState.statusText = "已复制所选文字";
      } catch {
        if (this.currentOpts === opts) this.cardState.statusText = "复制失败，可使用浏览器的复制快捷键";
      }
      if (this.currentOpts === opts) this.renderCard(card);
    });
  }

  private renderCard(card: HTMLElement): void {
    const opts = this.currentOpts;
    if (!opts) return;
    if (opts.translatedSelection) {
      this.renderTranslatedCard(card, opts, opts.translatedSelection);
      return;
    }
    const data = this.currentData;
    const { html, atlas, isTerm, title, mainTranslation, vocab } =
      lookupCardView(opts, data, this.cardState, this.engineChoice);
    replacePopoverCardHtml(card, html);

    // Reposition immediately after render so edges never clip
    this.reposition(card, opts.rect);
    card.querySelector<HTMLImageElement>("img.atlas-img")?.addEventListener("load", () => {
      this.reposition(card, opts.rect);
    });

    card.querySelector("[data-act='toggle-pin']")?.addEventListener("click", () => {
      this.pinned = !this.pinned;
      if (this.pinned && !this.customPos) {
        this.customPos = { left: card.offsetLeft, top: card.offsetTop };
      }
      this.cardState = { ...this.cardState, pinned: this.pinned };
      this.renderCard(card);
    });
    card.querySelector("[data-act='toggle-orig']")?.addEventListener("click", () => {
      this.cardState = { ...this.cardState, origExpanded: !this.cardState.origExpanded };
      this.renderCard(card);
    });
    card.querySelector("[data-act='toggle-engine-menu']")?.addEventListener("click", () => {
      this.cardState = { ...this.cardState, engineMenuOpen: !this.cardState.engineMenuOpen };
      this.renderCard(card);
    });
    const removeEngine = (engine: TranslateEngine) => {
      const res = this.engineChoice.toggleEngine(engine);
      if (!res.changed) return;
      const nextResults = { ...(this.cardState.engineResults ?? {}) };
      delete nextResults[engine];
      const nextPrimary = this.engineChoice.current;
      const nextPreferred =
        this.cardState.preferredEngine === engine ? nextPrimary : this.cardState.preferredEngine ?? nextPrimary;
      const nextData = nextResults[nextPreferred]?.data ?? nextResults[nextPrimary]?.data ?? this.currentData;
      this.currentData = nextData;
      this.cardState = {
        ...this.cardState,
        engineResults: nextResults,
        preferredEngine: nextPreferred,
        loading: nextResults[nextPrimary]?.loading ?? false,
        translationMessage: undefined,
      };
      this.renderCard(card);
    };
    card.querySelectorAll<HTMLButtonElement>("[data-engine]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const engine = normalizeSelectionTranslateEngine(btn.dataset.engine);
        if (!engine) return;
        const already = this.engineChoice.activeEngines.includes(engine);
        if (already) {
          removeEngine(engine);
          return;
        }
        const toggled = this.engineChoice.toggleEngine(engine);
        if (!toggled.changed) return;
        const nextResults = { ...(this.cardState.engineResults ?? {}) };
        nextResults[engine] = { engine, loading: true, data: null };
        this.cardState = { ...this.cardState, engineResults: nextResults };
        this.renderCard(card);
        void this.fetchSingleEngine(card, opts, engine, false, this.requestSeq);
      });
    });
    card.querySelectorAll<HTMLButtonElement>("[data-remove-engine]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const engine = normalizeSelectionTranslateEngine(btn.dataset.removeEngine);
        if (engine) removeEngine(engine);
      });
    });
    card.querySelectorAll<HTMLButtonElement>("[data-adopt-engine]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const engine = normalizeSelectionTranslateEngine(btn.dataset.adoptEngine);
        if (!engine) return;
        const slot = this.cardState.engineResults?.[engine];
        if (!slot?.data || !lookupTextResult(slot.data)) return;
        this.engineChoice.setPrimary(engine);
        this.currentData = slot.data;
        this.cardState = {
          ...this.cardState,
          preferredEngine: engine,
          statusText: undefined,
          translationMessage: undefined,
        };
        this.renderCard(card);
      });
    });
    card.querySelectorAll<HTMLButtonElement>("[data-retry-engine]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const engine = normalizeSelectionTranslateEngine(btn.dataset.retryEngine);
        if (!engine) return;
        const isPrimary = this.engineChoice.activeEngines[0] === engine;
        void this.fetchSingleEngine(card, opts, engine, isPrimary, this.requestSeq);
      });
    });
    card.querySelectorAll<HTMLButtonElement>("[data-copy-engine]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const engine = normalizeSelectionTranslateEngine(btn.dataset.copyEngine);
        if (!engine) return;
        const txt = lookupTextResult(this.cardState.engineResults?.[engine]?.data);
        if (!txt) return;
        const copied = await navigator.clipboard?.writeText(txt).then(() => true, () => false);
        if (this.currentOpts !== opts || location.href !== this.openedUrl) return;
        if (copied) {
          clearTimeout(this.copiedTimer);
          this.cardState = { ...this.cardState, copiedEngine: engine };
          this.renderCard(card);
          this.copiedTimer = window.setTimeout(() => {
            if (this.cardState.copiedEngine === engine) {
              this.cardState = { ...this.cardState, copiedEngine: null };
              if (this.cardEl && this.currentOpts === opts) this.renderCard(this.cardEl);
            }
          }, 1400);
        } else {
          this.cardState = { ...this.cardState, statusText: "未能复制，请选中文字复制", statusTone: "err" };
          this.renderCard(card);
        }
      });
    });
    const followupInput = card.querySelector<HTMLInputElement>("[data-role='quick-followup']");
    if (followupInput) {
      let warmedOnType = false;
      followupInput.addEventListener("input", () => {
        this.cardState.followupDraft = followupInput.value;
        card.querySelector<HTMLButtonElement>("[data-act='followup-send']")?.classList.toggle(
          "has-text",
          Boolean(followupInput.value.trim()),
        );
        if (!warmedOnType && followupInput.value.trim()) {
          warmedOnType = true;
          void sendBgMessage({ type: "SIP_AI_WARM" }).catch(() => {});
        }
      });
    }
    card.querySelector("[data-act='followup-send']")?.addEventListener("click", () => {
      const preferredEng = this.cardState.preferredEngine ?? this.engineChoice.current;
      const preferredData = this.cardState.engineResults?.[preferredEng]?.data ?? this.currentData;
      const translation = (currentTranslation(this.currentData, this.cardState) || preferredData?.dict?.meaning || "").trim() || undefined;
      const engineLabel = translation
        ? (preferredData?.engineLabel || preferredData?.engine || SELECTION_ENGINE_LABELS[preferredEng])
        : undefined;
      const question = (this.cardState.followupDraft ?? "").trim() || undefined;
      const payload: SelectionAskPayload = {
        text: opts.text,
        url: opts.sourceUrl || location.href,
        ...(translation ? { translation } : {}),
        ...(engineLabel ? { engineLabel } : {}),
        ...(question ? { question } : {}),
      };
      const ask = opts.onAskSelection;
      this.hide();
      ask?.(payload);
    });
    card.querySelector("[data-act='retry-lookup']")?.addEventListener("click", () => {
      void this.retryLookup(card, opts);
    });
    card.querySelector("[data-act='consent-translate']")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement | null;
      if (btn) {
        btn.disabled = true;
        btn.textContent = "启用中…";
      }
      await sendBgMessage({
        type: "SIP_SAVE_SETTINGS",
        patch: { standaloneOnlineTranslateConsent: true },
      }).catch(() => {});
      void this.retryLookup(card, opts);
    });

    card.querySelectorAll<HTMLButtonElement>("[data-fam]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!vocab) return;
        const lv = Number(btn.dataset.fam);
        btn.disabled = true;
        try {
          await sendBgMessage({ type: "SIP_VOCAB_FAMILIARITY", id: vocab.id, level: lv });
          vocab.familiarity = lv;
          vocab.mastery = lv;
          opts.onVocabChanged?.();
          this.cardState = { ...this.cardState, statusText: `已设 ${lv}/5`, statusTone: "ok" };
          this.renderCard(card);
        } catch {
          this.cardState = { ...this.cardState, statusText: "更新失败", statusTone: "err" };
          this.renderCard(card);
        }
      });
    });

    card.querySelectorAll<HTMLButtonElement>("[data-rate]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!vocab) return;
        const grade = Number(btn.dataset.rate);
        const labels = ["", "重来", "困难", "良好", "简单"];
        btn.disabled = true;
        try {
          const res = await sendBgMessage<{
            ok?: boolean;
            updated?: { card?: { scheduled_days?: number } };
          }>({ type: "SIP_VOCAB_RATE", id: vocab.id, grade });
          if (res?.ok) {
            const days = res.updated?.card?.scheduled_days ?? 0;
            vocab.due = false;
            opts.onVocabChanged?.();
            this.cardState = {
              ...this.cardState,
              fsrsLabel: `已评「${labels[grade]}」${days > 0 ? ` · ${days} 天后复习` : " · 稍后巩固"}`,
            };
            this.renderCard(card);
          }
        } catch {
          this.cardState = { ...this.cardState, statusText: "评分失败", statusTone: "err" };
          this.renderCard(card);
        }
      });
    });

    card.querySelector("[data-act='save-phrase']")?.addEventListener("click", async () => {
      if (!data?.phrase) return;
      const res = await sendBgMessage<{ ok?: boolean }>({
        type: "SIP_VOCAB_ADD",
        word: data.phrase.text,
        surface: data.phrase.text,
        ipa: data.phrase.ipa || "",
        meaning: data.phrase.meaning,
        tag: data.phrase.tagLabel || "短语",
        sentence: opts.sentence || data.phrase.text,
        sourceKind: opts.sourceKind || "web",
        episodeTitle: opts.sourceTitle || document.title,
        showTitle: location.hostname,
        sourceUrl: opts.sourceUrl || location.href,
      }).catch(() => ({ ok: false }));
      if (res?.ok) {
        opts.onVocabChanged?.();
        this.cardState = { ...this.cardState, phraseSaved: true, statusText: "已收藏短语", statusTone: "ok" };
        this.renderCard(card);
      }
    });

    card.querySelectorAll<HTMLButtonElement>("[data-hl-color]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.cardState = {
          ...this.cardState,
          hlColor: btn.dataset.hlColor as "amber" | "green" | "blue" | "pink",
        };
        this.renderCard(card);
      });
    });

    this.bindSavedActions(card, opts);

    card.querySelector("[data-act='close']")?.addEventListener("click", () => this.hide());
    card.querySelector("[data-act='speak']")?.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      this.ttsPlayer.toggle(opts.text, isShortEnglishTerm(opts.text));
    });
    card.querySelector("[data-act='tts-toggle-pause']")?.addEventListener("click", () => {
      this.ttsPlayer.pauseOrResume();
    });
    card.querySelector("[data-act='tts-stop']")?.addEventListener("click", () => {
      this.ttsPlayer.stop();
    });
    card.querySelector("[data-act='toggle-contexts']")?.addEventListener("click", () => {
      this.cardState = { ...this.cardState, contextsOpen: !this.cardState.contextsOpen };
      this.renderCard(card);
    });
    card.querySelector("[data-act='reconnect']")?.addEventListener("click", async () => {
      this.cardState = { ...this.cardState, reconnecting: true };
      this.renderCard(card);
      const st = await sendBgMessage<BridgeStatus>({ type: "SIP_AUTO_PAIR" }).catch(() => ({
        connected: false,
      }));
      if (this.currentOpts !== opts || location.href !== this.openedUrl) return;
      this.cardState = { ...this.cardState, reconnecting: false };
      if (st.connected) {
        await this.retryLookup(card, opts);
      } else {
        this.cardState = { ...this.cardState, statusText: "Sip 尚未启动", statusTone: "err" };
        this.renderCard(card);
      }
    });
    card.querySelector("[data-act='copy']")?.addEventListener("click", async () => {
      const txt = currentTranslation(this.currentData, this.cardState) || data?.dict?.meaning || opts.text;
      const copied = await navigator.clipboard?.writeText(txt).then(() => true, () => false);
      if (this.currentOpts !== opts || this.currentData !== data || location.href !== this.openedUrl) return;
      this.cardState = {
        ...this.cardState, statusText: copied ? "已复制" : "未能复制，请选中文字复制",
        statusTone: copied ? "ok" : "err",
      };
      this.renderCard(card);
    });
    card.querySelector("[data-act='word-tips']")?.addEventListener("click", async () => {
      this.cardState = { ...this.cardState, tipsLoading: true, tipsError: undefined };
      this.renderCard(card);
      const res = await sendBgMessage<WordMemoryTipsResponse>({
        type: "SIP_WORD_TIPS",
        word: title,
        sentence: opts.sentence ?? "",
      }).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : "生成失败" }));
      if (res?.ok) {
        this.cardState = { ...this.cardState, tipsLoading: false, tips: res };
      } else {
        this.cardState = {
          ...this.cardState,
          tipsLoading: false,
          tipsError: res?.error || "生成失败，请检查 Sip 模型配置",
        };
      }
      this.renderCard(card);
    });
    card.querySelector("[data-act='known']")?.addEventListener("click", async () => {
      await sendBgMessage({ type: "SIP_VOCAB_KNOWN", word: title }).catch(() => {});
      opts.onVocabChanged?.();
      this.hide();
    });
    card.querySelector("[data-act='analyze']")?.addEventListener("click", async () => {
      this.cardState = { ...this.cardState, analyzing: true, analysisError: undefined };
      this.renderCard(card);
      const res: SentenceAnalysisResponse = await sendBgMessage<SentenceAnalysisResponse>({
        type: "SIP_ANALYZE",
        sentence: opts.text,
        context: opts.sentence ?? "",
        title: opts.sourceTitle ?? document.title,
      }).catch((e) => ({ ok: false, error: e instanceof Error ? e.message : "析句失败" }));
      if (this.currentOpts !== opts) return;
      if (res.ok && res.analysis) {
        this.cardState = { ...this.cardState, analyzing: false, analysis: res.analysis };
      } else {
        this.cardState = {
          ...this.cardState,
          analyzing: false,
          analysisError: res.error || "析句失败",
        };
      }
      this.renderCard(card);
    });
    card.querySelector("[data-act='save-vocab']")?.addEventListener("click", async () => {
      const meaning = (data?.dict?.meaning || data?.meaning || data?.translation || "").trim();
      const res = await sendBgMessage<{ ok?: boolean }>({
        type: "SIP_VOCAB_ADD",
        word: data?.dict?.lemma || data?.lemma || opts.text,
        surface: opts.text,
        ipa: data?.dict?.ipa || data?.phonetic || atlas?.us || "",
        meaning,
        tag: data?.dict?.tagLabel || atlas?.cefr || "",
        sentence: opts.sentence || opts.text,
        sentenceZh: !isTerm ? mainTranslation : undefined,
        sourceKind: opts.sourceKind || "web",
        episodeTitle: opts.sourceTitle || document.title,
        showTitle: location.hostname,
        sourceUrl: opts.sourceUrl || location.href,
        start: opts.timestampSec ?? 0,
        end: opts.timestampSec ? opts.timestampSec + 4 : 0,
        thumbnail: opts.thumbnail,
      }).catch(() => ({ ok: false }));
      if (res?.ok) {
        opts.onVocabChanged?.();
        this.cardState = {
          ...this.cardState,
          saved: true,
          statusText: vocab ? "已追加语境" : "已入生词本",
          statusTone: "ok",
        };
      } else {
        this.cardState = { ...this.cardState, statusText: "收藏失败", statusTone: "err" };
      }
      this.renderCard(card);
    });
    card.querySelector("[data-act='save-quote']")?.addEventListener("click", () => {
      void this.saveHighlightAction(card);
    });
  }

  refreshEnginePreference(): void {
    if (this.cardEl) this.renderCard(this.cardEl);
  }
}
