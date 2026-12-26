/**
 * [INPUT]: 读取侧栏或网页抽屉提供的当前网页，接收 Sip 后台回包（模型目录、问答、划线、闪电关联、生词、查词、剪藏与发音）。
 * [OUTPUT]: 渲染素白极简 + 橙色主提交按钮的常驻 3 Tab 伴读界面（AI 助手 / 笔记 / 学英语）：顶部无重复 Logo 与多余上下文条、当前网页清洗后作为胶囊收进 Codex/Claude Code/Cindy 风格多行输入舱顶部、左下幽灵胶囊切换本机 CLI/云端模型、语音输入紧挨发送键左侧、强命中记忆单行轻提示且过滤自引用，所有浮层支持点击外部与 Esc 关闭。
 * [POS]: Chrome 侧栏与网页抽屉共用伴读控制器。会话按网页地址隔离，DOM 仅显示当前来源。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  cbIcon,
  cleanPageTitle,
  escapeHtml,
  findSentenceForWord,
  formatEffortShort,
  getReadingPrompts,
  isLikelyEnglishText,
  kindBadge,
  modalityBucket,
  modalityIcon,
  personaAvatarHtml,
  resolveCompanionPersonas,
  speakWord,
  stopWordAudio,
} from "./companionPresentation.ts";
export { COMPANION_STYLES } from "./companionPresentation.ts";
import {
  appendStreamingCaret,
  renderCompanionMarkdown,
  renderThinkBlockHtml,
  splitMarkdownBlocks,
  splitThinkContent,
} from "./companionMarkdown.ts";
import {
  createScrollFollowController,
  createStreamPacer,
  markComposerTyping,
  type ScrollFollowController,
  type StreamPacer,
} from "./companionStreaming.ts";
import {
  companionSourceKey,
  createCompanionContext,
  createCompanionSessions,
  pageReadingText,
  type CompanionAskOptions,
  type CompanionQuestion,
  type CompanionSession,
  type CompanionSessions,
} from "./companionSessions.ts";
import type { StudyPage } from "./companionStudy.ts";
import { createCompanionVoice, voiceControls, voiceNotice } from "./companionVoice.ts";
import { computeReadabilityStats } from "./readability.ts";
import { getBrowserRuntime, sendBgMessage } from "./storage.ts";
import type {
  AiCatalogResponse,
  AmbientResponse,
  CapturedHighlightPayload,
  EnglishLevel,
  ExtSettings,
  GlossaryEntry,
  LookupResponse,
  PageContext,
  ReadabilityReport,
  ScannedWordItem,
  VocabIndexResponse,
  WebHighlightItem,
} from "./types.ts";

export interface CompanionBrainOptions {
  root: HTMLElement;
  getPageContext: () => Promise<PageContext | null>;
  sessions?: CompanionSessions;
  studyPage?: StudyPage;
  onClose?: () => void;
  onVocabChanged?: () => void;
}

type CompanionTab = "ai" | "notes" | "vocab";
type ModalKind = null | "model" | "persona" | "more" | "slash" | "mention";

interface CatalogOption {
  key: string; // `${providerId}::${model}`
  providerId: string;
  model: string;
  kind: "cli" | "cloud" | "local";
  group: string;
  label: string;
  shortLabel: string;
  note: string;
  efforts: string[];
  defaultEffort: string;
}

interface ExtraContextItem {
  id: string;
  label: string;
  quote: string;
}

function shortModelName(raw: string): string {
  const parts = raw.split("/");
  return parts[parts.length - 1] || raw;
}

function buildCatalogOptions(catalog: AiCatalogResponse | null): CatalogOption[] {
  if (!catalog?.ok) return [];
  const out: CatalogOption[] = [];
  for (const ag of catalog.localAgents ?? []) {
    const cleanName = ag.name.replace(/（.*?）/g, "").trim() || ag.name;
    out.push({
      key: `${ag.id}::`,
      providerId: ag.id,
      model: "",
      kind: "cli",
      group: ag.name,
      label: `${ag.name}（自带默认）`,
      shortLabel: cleanName,
      note: ag.version ? `本机 Agent · ${ag.version}` : "本机 Agent · 复用订阅",
      efforts: Array.isArray(ag.efforts) ? ag.efforts : [],
      defaultEffort: ag.effort || ag.efforts?.[1] || ag.efforts?.[0] || "",
    });
    for (const mdl of ag.models ?? []) {
      const m = mdl.trim();
      if (!m) continue;
      out.push({
        key: `${ag.id}::${m}`,
        providerId: ag.id,
        model: m,
        kind: "cli",
        group: ag.name,
        label: shortModelName(m),
        shortLabel: shortModelName(m),
        note: `via ${cleanName}`,
        efforts: Array.isArray(ag.efforts) ? ag.efforts : [],
        defaultEffort: ag.effort || ag.efforts?.[1] || ag.efforts?.[0] || "",
      });
    }
  }
  for (const p of catalog.providers ?? []) {
    const shortGroup = p.name.replace(/（.*?）/g, "").trim() || p.name;
    const isLocal = p.group === "local" || (!p.needsKey && p.id !== "bilibili");
    const kind: "cloud" | "local" = isLocal ? "local" : "cloud";
    const models = Array.from(new Set([p.model, ...(p.models ?? [])].map((x) => (x || "").trim()).filter(Boolean)));
    if (models.length === 0) {
      out.push({
        key: `${p.id}::`,
        providerId: p.id,
        model: "",
        kind,
        group: p.name,
        label: shortGroup,
        shortLabel: shortGroup,
        note: isLocal ? "本机免密服务" : "Sip 已配置",
        efforts: [],
        defaultEffort: p.effort || "",
      });
    } else {
      for (const m of models) {
        const effs = p.modelEfforts?.[m] ?? [];
        out.push({
          key: `${p.id}::${m}`,
          providerId: p.id,
          model: m,
          kind,
          group: p.name,
          label: shortModelName(m),
          shortLabel: shortModelName(m),
          note: isLocal ? `本机免密 · ${shortGroup}` : `via ${shortGroup}`,
          efforts: Array.isArray(effs) ? effs : [],
          defaultEffort: p.effort || effs[1] || effs[0] || "",
        });
      }
    }
  }
  return out;
}

function defaultModelKey(catalog: AiCatalogResponse | null, options: CatalogOption[], savedKey?: string): string {
  if (savedKey && options.some((o) => o.key === savedKey)) return savedKey;
  if (catalog) {
    const pid = catalog.chatProvider || catalog.defaultProvider;
    const mdl = catalog.chatProvider ? catalog.chatModel : catalog.defaultModel;
    if (pid) {
      const exact = options.find((o) => o.providerId === pid && o.model === mdl);
      if (exact) return exact.key;
      const byPid = options.find((o) => o.providerId === pid);
      if (byPid) return byPid.key;
    }
  }
  return options[0]?.key ?? "";
}

export interface SelectionQuoteHandoff {
  translation?: string;
  engineLabel?: string;
  question?: string;
}

export function mountCompanionBrainUI(opts: CompanionBrainOptions): {
  refreshContext: () => Promise<void>;
  captureHighlight: (hl: CapturedHighlightPayload) => void;
  quoteSelection: (quote: string, sourceUrl?: string, handoff?: SelectionQuoteHandoff) => void;
  dispose: () => void;
} {
  const sessions = opts.sessions ?? createCompanionSessions();
  const context = createCompanionContext();
  const voice = createCompanionVoice(opts.root);

  let activeTab: CompanionTab = "ai";
  let activePage: PageContext | null = null;
  let activeSession: CompanionSession | null = null;
  let renderedSession: CompanionSession | null = null;
  let renderedTab: CompanionTab | null = null;
  let pageLoading = true;
  let pageRevision = 0;
  let scanningRevision = 0;
  let hlRevision = 0;
  let disposed = false;

  // 对话上下文与模型目录（从本机 Sip 读取）
  let attachPage = true;
  let extraContexts: ExtraContextItem[] = [];
  let catalog: AiCatalogResponse | null = null;
  let catalogOptions: CatalogOption[] = [];
  let catalogLoading = false;
  let selectedModelKey = "";
  let selectedEffort = "";
  let personaId = "shiba-editor";
  let personaExplicit = false;
  let chatFont: "sans" | "wenkai" | "serif" = "sans";
  let chatFontSize = 13.5;
  let globalPrompt = "";
  let globalPromptOn = true;
  let modal: ModalKind = null;
  let pointerDownInsideModal = false;
  let railFilter: "all" | "cli" | "cloud" | "local" = "all";
  let modelSearch = "";

  const MODAL_CONTENT_SELECTOR = ".cb-slash-menu, .cb-popover, .cb-sheet";
  const MODAL_TRIGGER_SELECTOR =
    "[data-act='open-slash'], [data-act='open-mention'], [data-act='open-model'], [data-act='open-persona'], [data-act='open-more']";
  const doc = opts.root.ownerDocument;
  const getShadowHost = (): Element | null => {
    const rootNode = opts.root.getRootNode();
    return rootNode !== doc && "host" in rootNode ? (rootNode as ShadowRoot).host : null;
  };
  const targetElement = (ev: Event): Element | null => {
    const target = ev.target as (Element & { parentElement?: Element | null }) | null;
    if (target && typeof target.closest === "function") return target;
    if (target?.parentElement && typeof target.parentElement.closest === "function") return target.parentElement;
    return null;
  };
  const closeModal = (): void => {
    if (!modal) return;
    modal = null;
    pointerDownInsideModal = false;
    render();
  };
  const onRootMouseDown = (ev: Event): void => {
    pointerDownInsideModal = Boolean(modal && targetElement(ev)?.closest(MODAL_CONTENT_SELECTOR));
  };
  const onRootClick = (ev: Event): void => {
    if (!modal) {
      pointerDownInsideModal = false;
      return;
    }
    if (pointerDownInsideModal) {
      pointerDownInsideModal = false;
      return;
    }
    const el = targetElement(ev);
    if (el?.closest(MODAL_CONTENT_SELECTOR) || el?.closest(MODAL_TRIGGER_SELECTOR)) return;
    closeModal();
  };
  const onDocMouseDown = (ev: Event): void => {
    if (!modal) return;
    const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
    const host = getShadowHost();
    if (host) {
      if (!path.includes(host)) closeModal();
    } else if (!path.includes(opts.root)) {
      closeModal();
    }
  };
  const onKeyDown = (ev: Event): void => {
    const ke = ev as KeyboardEvent;
    if (ke.key !== "Escape" || ke.isComposing || ke.defaultPrevented) return;
    if (modal) {
      ke.preventDefault();
      ke.stopPropagation();
      closeModal();
      return;
    }
    if (activePage && activeSession?.questions.some((q) => q.pending)) {
      ke.preventDefault();
      ke.stopPropagation();
      stopActiveAsk();
    }
  };
  opts.root.addEventListener("mousedown", onRootMouseDown, true);
  opts.root.addEventListener("click", onRootClick, false);
  doc.addEventListener("mousedown", onDocMouseDown, true);
  opts.root.addEventListener("keydown", onKeyDown, false);
  doc.addEventListener("keydown", onKeyDown, false);

  // 剪藏状态
  let clipState: "idle" | "busy" | "done" = "idle";

  // 笔记与划线
  let highlights: WebHighlightItem[] = [];
  let highlightsLoading = false;
  let highlightsError = "";
  let pendingHighlight: CapturedHighlightPayload | null = null;
  let noteDraft = "";
  let notePublishing = false;
  let focusNoteNext = false;
  let focusAskNext = false;
  let scrollBottomNext = false;

  // 流式输出状态（零闪烁局部块级补丁 + 智能滚动跟随）
  let scrollFollow: ScrollFollowController | null = null;
  let streamPacer: StreamPacer | null = null;
  let streamTargetItem: CompanionQuestion | null = null;
  let streamTargetIndex = -1;
  let streamPrevBlocks: string[] = [];
  let streamLastThinkHtml = "";
  let streamLastTraceHtml = "";
  let streamLastStatusText = "";
  let streamThinkTimer: ReturnType<typeof setInterval> | null = null;
  const userToggledThink = new WeakMap<CompanionQuestion, boolean>();

  function clearThinkTimer(): void {
    if (streamThinkTimer !== null) {
      clearInterval(streamThinkTimer);
      streamThinkTimer = null;
    }
  }

  function resetStreamCache(): void {
    clearThinkTimer();
    streamPacer?.dispose();
    streamPacer = null;
    streamTargetItem = null;
    streamTargetIndex = -1;
    streamPrevBlocks = [];
    streamLastThinkHtml = "";
    streamLastTraceHtml = "";
    streamLastStatusText = "";
  }

  function formatTraceSummary(item: CompanionQuestion): string {
    if (!item.engineLabel) return "";
    const parts = [escapeHtml(item.engineLabel)];
    if (typeof item.ttftMs === "number" && item.ttftMs > 0) {
      parts.push(`首字 ${(item.ttftMs / 1000).toFixed(1)}s`);
    }
    if (typeof item.durationMs === "number" && item.durationMs > 0) {
      parts.push(`共 ${(item.durationMs / 1000).toFixed(1)}s`);
    }
    if (!item.pending && item.answer) {
      parts.push(`${item.answer.length} 字`);
    }
    return parts.join(" · ");
  }

  function updateJumpPill(visible: boolean, isStreaming: boolean): void {
    const pill = opts.root.querySelector<HTMLButtonElement>("[data-act='jump-bottom']");
    if (!pill) return;
    if (visible) pill.classList.add("visible");
    else pill.classList.remove("visible");
    const lbl = pill.querySelector("[data-jump-label]");
    if (lbl) lbl.textContent = isStreaming ? "新内容" : "回到底部";
  }

  function stopActiveAsk(): void {
    if (!activePage) return;
    clearThinkTimer();
    streamPacer?.flush();
    sessions.stop(activePage.url);
  }

  function buildThinkHtmlForItem(item: CompanionQuestion): { html: string; active: boolean } {
    const split = splitThinkContent(item.answer ?? "");
    const mergedThink = [item.thinking?.trim() || "", split.think].filter(Boolean).join("\n\n").trim();
    if (!mergedThink) return { html: "", active: false };
    const active = Boolean(item.pending && !item.thinkingDone && !split.answer);
    const durationMs = active && item.thinkStartedAt
      ? Math.max(100, Date.now() - item.thinkStartedAt)
      : item.thinkDurationMs;
    const explicit = userToggledThink.get(item);
    const open = explicit !== undefined ? explicit : active;
    return { html: renderThinkBlockHtml(mergedThink, { active, durationMs, open }), active };
  }

  function patchMdBlocks(mdEl: HTMLElement, blocks: string[], withCaret: boolean): void {
    const ownerDoc = mdEl.ownerDocument ?? document;
    const prevCaret = mdEl.querySelector<HTMLElement>(".cb-stream-caret");
    if (prevCaret && prevCaret.parentNode) {
      prevCaret.parentNode.removeChild(prevCaret);
    }

    let common = 0;
    while (
      common < streamPrevBlocks.length &&
      common < blocks.length &&
      streamPrevBlocks[common] === blocks[common]
    ) {
      common += 1;
    }
    // Remove diverged trailing nodes only
    while (mdEl.childNodes.length > common) {
      mdEl.removeChild(mdEl.lastChild!);
    }
    for (let idx = common; idx < blocks.length; idx += 1) {
      const tpl = ownerDoc.createElement("div");
      tpl.innerHTML = blocks[idx];
      if (tpl.firstChild) {
        mdEl.appendChild(tpl.firstChild);
      }
    }
    streamPrevBlocks = blocks.slice();

    if (withCaret && mdEl.lastElementChild) {
      const caret = prevCaret ?? (() => {
        const span = ownerDoc.createElement("span");
        span.className = "cb-stream-caret";
        span.setAttribute("aria-hidden", "true");
        return span;
      })();
      const last = mdEl.lastElementChild;
      const target =
        last.matches?.("ul,ol")
          ? last.querySelector("li:last-of-type") ?? last
          : last.classList?.contains("cb-md-codewrap")
            ? last.querySelector("code") ?? last
            : last;
      target.appendChild(caret);
    }
  }

  function ensureStreamPacer(item: CompanionQuestion): StreamPacer {
    if (streamPacer && streamTargetItem === item) return streamPacer;
    resetStreamCache();
    streamTargetItem = item;
    streamTargetIndex = activeSession ? activeSession.questions.indexOf(item) : -1;
    streamPacer = createStreamPacer((revealed) => {
      if (disposed || activeTab !== "ai" || streamTargetItem !== item) return;
      const idx = streamTargetIndex >= 0 ? streamTargetIndex : (activeSession?.questions.indexOf(item) ?? -1);
      if (idx < 0) return;
      const turnEl = opts.root.querySelector<HTMLElement>(`.cb-chat-ai[data-turn-index="${idx}"]`);
      if (!turnEl) return;

      const mdEl = turnEl.querySelector<HTMLElement>("[data-stream-md]");
      if (mdEl) {
        const blocks = splitMarkdownBlocks(revealed, Boolean(item.pending));
        patchMdBlocks(mdEl, blocks, Boolean(item.pending));
      }
      const statusEl = turnEl.querySelector<HTMLElement>("[data-stream-status]");
      if (statusEl) {
        const hasVisibleAnswer = splitThinkContent(revealed).answer.length > 0;
        if (hasVisibleAnswer || !item.pending) {
          if (statusEl.childNodes.length > 0 || streamLastStatusText !== "") {
            statusEl.innerHTML = "";
            streamLastStatusText = "";
          }
        }
      }
      scrollFollow?.onContentGrown(Boolean(item.pending));
    });
    return streamPacer;
  }

  function patchStreamingTurn(session: CompanionSession, item: CompanionQuestion): void {
    if (disposed || pageLoading || activeSession !== session || activeTab !== "ai") return;
    const idx = session.questions.indexOf(item);
    if (idx < 0) return;
    const turnEl = opts.root.querySelector<HTMLElement>(`.cb-chat-ai[data-turn-index="${idx}"]`);
    if (!turnEl) {
      render();
      return;
    }

    const traceEl = turnEl.querySelector<HTMLElement>("[data-stream-trace]");
    if (traceEl && item.engineLabel) {
      const traceSummary = formatTraceSummary(item);
      if (traceSummary !== streamLastTraceHtml) {
        streamLastTraceHtml = traceSummary;
        traceEl.innerHTML = `<details class="cb-trace"><summary>${item.isCli ? cbIcon("terminal", 11) : cbIcon("cpu", 11)}<span>${traceSummary}</span><span style="margin-left:auto;">${cbIcon("chevronDown", 11)}</span></summary><div class="cb-trace-body"><div>来源：${escapeHtml(cleanPageTitle(item.source.title, item.source.url))}</div><div>执行：${item.isCli ? "本机 CLI Agent（经 Sip 桥接）" : "Sip 托管模型接口"}</div></div></details>`;
      }
    }

    const thinkEl = turnEl.querySelector<HTMLElement>("[data-stream-think]");
    const thinkInfo = buildThinkHtmlForItem(item);
    if (thinkEl && thinkInfo.html !== streamLastThinkHtml) {
      const prevDetails = thinkEl.querySelector<HTMLDetailsElement>("details.cb-think");
      const prevBodyScroll = prevDetails?.querySelector<HTMLElement>(".cb-think-body")?.scrollTop ?? 0;
      streamLastThinkHtml = thinkInfo.html;
      thinkEl.innerHTML = thinkInfo.html;
      const nextDetails = thinkEl.querySelector<HTMLDetailsElement>("details.cb-think");
      if (nextDetails) {
        let userGesture = false;
        const summaryEl = nextDetails.querySelector("summary");
        summaryEl?.addEventListener("click", () => {
          userGesture = true;
        });
        summaryEl?.addEventListener("keydown", (ev) => {
          const ke = ev as KeyboardEvent;
          if (ke.key === "Enter" || ke.key === " ") userGesture = true;
        });
        nextDetails.addEventListener("toggle", () => {
          if (userGesture) {
            userGesture = false;
            userToggledThink.set(item, nextDetails.open);
          }
        });
        const nextBody = nextDetails.querySelector<HTMLElement>(".cb-think-body");
        if (nextBody && thinkInfo.active) {
          nextBody.scrollTop = nextBody.scrollHeight;
        } else if (nextBody && prevBodyScroll > 0) {
          nextBody.scrollTop = prevBodyScroll;
        }
      }
    }

    if (thinkInfo.active && streamThinkTimer === null) {
      streamThinkTimer = setInterval(() => {
        if (disposed || !item.pending || item.thinkingDone || activeTab !== "ai") {
          clearThinkTimer();
          return;
        }
        patchStreamingTurn(session, item);
      }, 200);
      (streamThinkTimer as { unref?: () => void }).unref?.();
    } else if (!thinkInfo.active && streamThinkTimer !== null) {
      clearThinkTimer();
    }

    const statusEl = turnEl.querySelector<HTMLElement>("[data-stream-status]");
    const hasAnswerText = splitThinkContent(item.answer ?? "").answer.length > 0;
    if (statusEl) {
      const nextStatus = !item.pending || hasAnswerText
        ? ""
        : thinkInfo.active
          ? ""
          : "连接模型中…";
      if (nextStatus !== streamLastStatusText || (nextStatus === "" && statusEl.childNodes.length > 0)) {
        streamLastStatusText = nextStatus;
        statusEl.innerHTML = nextStatus
          ? `<div class="cb-stream-status"><span class="cb-spinner"></span><span>${escapeHtml(nextStatus)}</span></div>`
          : "";
      }
    }

    const pacer = ensureStreamPacer(item);
    streamTargetIndex = idx;
    pacer.setTarget(item.answer ?? "", Boolean(item.pending));
    scrollFollow?.onContentGrown(Boolean(item.pending));
  }
  let pendingAiQuote: { quote: string; url?: string; handoff?: SelectionQuoteHandoff } | null = null;
  let practiceBusyId = "";

  // 闪电关联
  let ambient: AmbientResponse | null = null;
  let ambientLoading = false;
  let ambientError = "";
  let ambientFilter: "all" | "note" | "article" | "podcast" = "all";

  // 学英语与查词
  let vocabLevel: EnglishLevel = "cet6";
  let scannedWords: ScannedWordItem[] = [];
  let vocabPageCount = 0;
  let readability: ReadabilityReport | null = null;
  let scanLoading = false;
  let scanError = "";
  let batchBusy = false;
  let glossary: GlossaryEntry[] = [];
  let flashcardOpen = false;
  let flashIdx = 0;
  let flashFlipped = false;
  let playingKey = "";
  let knownWords = new Set<string>();
  let savedWords = new Set<string>();
  let lookupQuery = "";
  let lookupLoading = false;
  let lookupResult: LookupResponse | null = null;
  let lookupError = "";

  let statusMsg = "";
  let statusErr = false;

  const setStatus = (msg: string, err = false) => {
    statusMsg = msg;
    statusErr = err;
    render();
  };

  const currentModel = (): CatalogOption | undefined =>
    catalogOptions.find((o) => o.key === selectedModelKey) ?? catalogOptions[0];

  const personaList = () => resolveCompanionPersonas(catalog);

  const currentPersona = () => {
    const list = personaList();
    return list.find((p) => p.id === personaId) ?? list[0];
  };

  function filteredAmbient(pageCtx: PageContext | null) {
    if (!pageCtx || !ambient?.ok) return { connections: [], hits: [] };
    const selfKey = companionSourceKey(pageCtx.url);
    const selfClean = cleanPageTitle(pageCtx.title, pageCtx.url).toLowerCase();
    const isSelf = (url?: string, title?: string) => {
      if (url && companionSourceKey(url) === selfKey) return true;
      if (!url && title && selfClean && cleanPageTitle(title).toLowerCase() === selfClean) return true;
      return false;
    };
    return {
      connections: (ambient.connections ?? []).filter((c) => !isSelf(c.sourceUrl, c.sourceTitle)),
      hits: (ambient.hits ?? []).filter((h) => !isSelf(h.url, h.title)),
    };
  }

  function currentPrompts(pageCtx: PageContext) {
    const amb = filteredAmbient(pageCtx);
    const hasAmbient = amb.connections.length + amb.hits.length > 0 || extraContexts.length > 0;
    const text = pageReadingText(pageCtx);
    return getReadingPrompts({
      textLength: text.trim().length,
      hasAmbient,
      isEnglish: isLikelyEnglishText(text),
    });
  }

  function sessionChanged(session: CompanionSession): void {
    if (disposed || pageLoading || activeSession !== session) return;
    if (!session.questions.some((q) => q.pending)) {
      resetStreamCache();
    }
    const body = opts.root.querySelector<HTMLElement>(".cb-body");
    if (scrollFollow?.isPinned()) {
      scrollBottomNext = true;
    } else if (body && body.scrollHeight - body.scrollTop - body.clientHeight < 64) {
      scrollBottomNext = true;
    }
    render();
  }

  function buildAskOptions(): CompanionAskOptions {
    const m = currentModel();
    const p = currentPersona();
    return {
      providerId: m?.providerId,
      model: m?.model,
      effort: selectedEffort || m?.defaultEffort || undefined,
      personaPrompt: p.prompt || undefined,
      globalPrompt: globalPromptOn && globalPrompt.trim() ? globalPrompt.trim() : undefined,
      extraContexts: extraContexts.map(({ label, quote }) => ({ label, quote })),
      includePage: attachPage,
    };
  }

  async function loadCatalog(force = false): Promise<void> {
    if (disposed || (catalogLoading && !force)) return;
    catalogLoading = true;
    try {
      const res = await sendBgMessage<AiCatalogResponse>({ type: "SIP_AI_CATALOG" });
      if (disposed) return;
      if (res?.ok) {
        catalog = res;
        catalogOptions = buildCatalogOptions(res);
        selectedModelKey = defaultModelKey(res, catalogOptions, selectedModelKey);
        const cur = currentModel();
        if (cur && (!selectedEffort || (cur.efforts.length > 0 && !cur.efforts.includes(selectedEffort)))) {
          selectedEffort = cur.defaultEffort;
        }
        if (!personaExplicit && res.activePersonaId) {
          personaId = res.activePersonaId;
        }
      }
    } catch {
      // 保留已有或默认回退（Sip 仍会按桌面端默认模型作答）
    } finally {
      catalogLoading = false;
      if (!disposed) render();
    }
  }

  async function loadHighlights(): Promise<void> {
    const page = activePage;
    if (!page || pageLoading) return;
    const revision = pageRevision;
    const req = ++hlRevision;
    highlightsLoading = true;
    highlightsError = "";
    render();
    try {
      const res = await sendBgMessage<{ ok?: boolean; highlights?: WebHighlightItem[]; error?: string }>({
        type: "SIP_HIGHLIGHTS_BY_URL",
        url: page.url,
      });
      if (revision !== pageRevision || req !== hlRevision || disposed) return;
      if (!res?.ok || !Array.isArray(res.highlights)) {
        highlightsError = res?.error || "未读到本页划线，请确认 Sip 已启动";
      } else {
        const src = companionSourceKey(page.url);
        highlights = res.highlights.filter((it) => !it.sourceUrl || companionSourceKey(it.sourceUrl) === src);
      }
    } catch (e) {
      if (revision === pageRevision && req === hlRevision && !disposed) {
        highlightsError = e instanceof Error ? e.message : "读取划线失败";
      }
    } finally {
      if (revision === pageRevision && req === hlRevision && !disposed) {
        highlightsLoading = false;
        render();
      }
    }
  }

  async function runAmbient(): Promise<void> {
    const page = activePage;
    if (!page || pageLoading || ambientLoading) return;
    const revision = pageRevision;
    ambientLoading = true;
    ambientError = "";
    render();
    try {
      const content = pendingHighlight?.quoteOrig || pageReadingText(page);
      const res = await sendBgMessage<AmbientResponse>({
        type: "SIP_AMBIENT_SEARCH",
        title: page.title,
        url: page.url,
        text: content.slice(0, 2000),
        limit: 8,
      });
      if (revision !== pageRevision || disposed) return;
      if (res?.ok) {
        ambient = res;
      } else {
        ambientError = res?.error || "联想检索失败，请确认 Sip 已启动";
      }
    } catch (e) {
      if (revision === pageRevision && !disposed) {
        ambientError = e instanceof Error ? e.message : "联想检索失败";
      }
    } finally {
      if (revision === pageRevision && !disposed) {
        ambientLoading = false;
        render();
      }
    }
  }

  async function runVocabScan(): Promise<void> {
    const page = activePage;
    if (!page || pageLoading) return;
    const revision = pageRevision;
    const request = ++scanningRevision;
    const isCurrent = () => revision === pageRevision && request === scanningRevision && !disposed;
    scanLoading = true;
    scanError = "";
    render();
    try {
      const content = pageReadingText(page);
      const [scanRes, idxRes] = await Promise.all([
        sendBgMessage<{ ok?: boolean; words?: ScannedWordItem[]; error?: string }>({
          type: "SIP_SCAN_DIFFICULT",
          text: content.slice(0, 12000),
          level: vocabLevel,
        }),
        sendBgMessage<VocabIndexResponse>({ type: "SIP_VOCAB_INDEX", force: false }).catch(() => null),
      ]);
      if (!isCurrent()) return;
      if (!scanRes?.ok) {
        scanError = scanRes?.error || "生词体检失败，请确认 Sip 已启动";
      } else {
        scannedWords = Array.isArray(scanRes.words) ? scanRes.words : [];
        const low = content.toLowerCase();
        vocabPageCount = (idxRes?.items ?? []).filter((it) =>
          new RegExp(`\\b${it.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(low),
        ).length;
        readability = computeReadabilityStats(content, scannedWords, vocabPageCount);
      }
    } catch (e) {
      if (isCurrent()) scanError = e instanceof Error ? e.message : "生词体检失败";
    } finally {
      if (isCurrent()) {
        scanLoading = false;
        render();
      }
    }
  }

  async function runQuickLookup(rawWord: string): Promise<void> {
    const kw = rawWord.trim();
    if (!kw || lookupLoading) return;
    lookupQuery = kw;
    lookupLoading = true;
    lookupError = "";
    lookupResult = null;
    render();
    try {
      const res = await sendBgMessage<LookupResponse>({
        type: "SIP_LOOKUP",
        text: kw,
        target: "zh-CN",
      });
      if (disposed) return;
      if (res?.ok) {
        lookupResult = res;
      } else {
        lookupError = res?.error || "未查到释义，请确认 Sip 已启动";
      }
    } catch (e) {
      if (!disposed) lookupError = e instanceof Error ? e.message : "查词失败";
    } finally {
      if (!disposed) {
        lookupLoading = false;
        render();
      }
    }
  }

  async function clipCurrentPage(): Promise<void> {
    const page = activePage;
    if (!page || clipState === "busy") return;
    clipState = "busy";
    render();
    try {
      let tabId: number | undefined;
      const api = getBrowserRuntime();
      if (api?.tabs?.query) {
        const tabs = await api.tabs.query({ active: true, currentWindow: true }).catch(() => []);
        if (typeof tabs[0]?.id === "number") tabId = tabs[0].id;
      }
      const res = await sendBgMessage<{
        ok?: boolean;
        standalone?: boolean;
        markdown?: string;
        filename?: string;
        error?: string;
      }>({
        type: "SIP_CLIP_PAGE",
        ...(tabId !== undefined ? { tabId } : {}),
        sourceUrl: page.url,
      });
      if (disposed) return;
      if (res?.ok) {
        clipState = "done";
        setStatus(res.standalone ? "已暂存 Markdown（未连 Sip），可在网页回执中复制或下载" : "已剪藏到 Sip");
      } else {
        clipState = "idle";
        setStatus(res?.error || "剪藏失败，请确认 Sip 已启动", true);
      }
    } catch (e) {
      if (!disposed) {
        clipState = "idle";
        setStatus(e instanceof Error ? e.message : "剪藏失败", true);
      }
    }
  }

  async function loadPageContext(): Promise<void> {
    if (disposed) return;
    pageLoading = true;
    pageRevision += 1;
    statusMsg = "";
    render();
    await context.refresh(
      async () =>
        await Promise.all([
          opts.getPageContext().catch(() => null),
          sendBgMessage<ExtSettings>({ type: "SIP_GET_SETTINGS" }).catch(() => null),
        ]),
      ([page, settings]) => {
        const session = page ? sessions.forPage(page.url) : null;
        if (session !== activeSession) {
          stopWordAudio();
          ambient = null;
          ambientError = "";
          highlights = [];
          highlightsError = "";
          pendingHighlight = null;
          noteDraft = "";
          extraContexts = [];
          scannedWords = [];
          readability = null;
          scanError = "";
          flashcardOpen = false;
          clipState = "idle";
          knownWords = new Set();
          savedWords = new Set();
          statusMsg = "";
          modal = null;
        }
        if (settings?.englishLevel && settings.englishLevel !== "off") vocabLevel = settings.englishLevel;
        if (Array.isArray(settings?.glossary)) glossary = settings.glossary;
        if (settings?.companionModelKey) {
          selectedModelKey = settings.companionModelKey;
        } else {
          const askRoute = settings?.aiScenarios?.ask;
          const defRoute = settings?.aiScenarios?.default;
          const pid = askRoute?.providerId || defRoute?.providerId || "";
          const mid = askRoute?.model || (askRoute?.providerId ? "" : defRoute?.model || "");
          if (pid && pid !== "__free__") selectedModelKey = `${pid}::${mid}`;
        }
        if (settings?.companionEffort) selectedEffort = settings.companionEffort;
        if (settings?.companionPersonaId) {
          personaId = settings.companionPersonaId;
          personaExplicit = true;
        }
        if (settings?.companionFont) chatFont = settings.companionFont;
        if (typeof settings?.companionFontSize === "number") chatFontSize = settings.companionFontSize;
        if (typeof settings?.companionGlobalPrompt === "string") globalPrompt = settings.companionGlobalPrompt;
        if (typeof settings?.companionGlobalPromptOn === "boolean") globalPromptOn = settings.companionGlobalPromptOn;

        activePage = page;
        activeSession = session;
        let autoAskAfterLoad: { quote: string; handoff?: SelectionQuoteHandoff } | null = null;
        if (pendingAiQuote) {
          const samePage =
            !pendingAiQuote.url ||
            !page?.url ||
            companionSourceKey(pendingAiQuote.url) === companionSourceKey(page.url);
          if (samePage) {
            autoAskAfterLoad = { quote: pendingAiQuote.quote, handoff: pendingAiQuote.handoff };
            pendingAiQuote = null;
          }
        }
        pageLoading = false;
        ambientLoading = false;
        highlightsLoading = false;
        scanLoading = false;
        batchBusy = false;
        if (autoAskAfterLoad) {
          applySelectionQuote(autoAskAfterLoad.quote, autoAskAfterLoad.handoff);
        }
        render();
        if (page) {
          if (!catalog) void loadCatalog();
          if (!ambient) void runAmbient();
          if (activeTab === "notes") void loadHighlights();
          if (activeTab === "vocab") void runVocabScan();
        }
      },
    );
  }

  function applySelectionQuote(rawQuote: string, handoff?: SelectionQuoteHandoff): void {
    const clean = rawQuote.trim().slice(0, 18000);
    if (!clean) return;
    const compact = clean.replace(/\s+/g, " ");
    const label = `引用：${compact.slice(0, 18)}${compact.length > 18 ? "…" : ""}`;
    extraContexts = [
      ...extraContexts.filter((c) => c.id !== "selection-quote"),
      { id: "selection-quote", label, quote: clean },
    ];
    activeTab = "ai";
    modal = null;
    const translation = handoff?.translation?.trim();
    const question = handoff?.question?.trim();
    if (translation && activePage) {
      sessions.seedTranslation(
        activePage,
        { quote: clean, translation, engineLabel: handoff?.engineLabel },
        (s) => {
          if (activeSession === s) activeSession = s;
        },
      );
    }
    if (question && activePage && !voice.blocksSend()) {
      const askOpts: CompanionAskOptions = {
        ...buildAskOptions(),
        ...(translation ? {} : { quote: clean }),
      };
      extraContexts = extraContexts.filter((c) => c.id !== "selection-quote");
      focusAskNext = false;
      scrollBottomNext = true;
      statusMsg = "";
      statusErr = false;
      resetStreamCache();
      scrollFollow?.pin();
      scrollBottomNext = true;
      void sessions.ask(activePage, question, sessionChanged, undefined, askOpts, patchStreamingTurn);
      return;
    }
    if (translation) scrollBottomNext = true;
    focusAskNext = true;
    statusMsg = translation ? "已带入译文，可直接追问" : "已引用选中文本，可直接提问";
    statusErr = false;
  }

  function quoteSelection(quote: string, sourceUrl?: string, handoff?: SelectionQuoteHandoff): void {
    if (disposed) return;
    const clean = quote.trim().slice(0, 18000);
    if (!clean) return;
    const sameLoadedPage =
      Boolean(activePage) &&
      (!sourceUrl || companionSourceKey(sourceUrl) === companionSourceKey(activePage!.url));
    if (sameLoadedPage) {
      applySelectionQuote(clean, handoff);
      render();
      return;
    }
    pendingAiQuote = { quote: clean, url: sourceUrl, handoff };
    activeTab = "ai";
    modal = null;
    focusAskNext = true;
    if (!pageLoading && activePage) {
      applySelectionQuote(clean, handoff);
      pendingAiQuote = null;
      render();
    }
  }

  function captureHighlight(hl: CapturedHighlightPayload): void {
    if (disposed || !hl?.quoteOrig?.trim()) return;
    pendingHighlight = {
      ...hl,
      quoteOrig: hl.quoteOrig.trim(),
      color: hl.color || "amber",
    };
    activeTab = "notes";
    modal = null;
    focusNoteNext = true;
    statusMsg = "已将网页划线带入笔记输入框";
    statusErr = false;
    render();
    void loadHighlights();
    void runAmbient();
  }

  function triggerSpeak(word: string, accent: "us" | "uk"): void {
    const key = `${word.trim().toLowerCase()}::${accent}`;
    void speakWord(word, accent, (st) => {
      if (disposed) return;
      playingKey = st === "playing" || st === "loading" ? key : "";
      opts.root.querySelectorAll<HTMLButtonElement>("[data-speak-word]").forEach((btn) => {
        const bk = `${(btn.dataset.speakWord ?? "").trim().toLowerCase()}::${btn.dataset.speakKind ?? "us"}`;
        btn.classList.toggle("playing", playingKey === bk);
        const lbl = btn.querySelector(".cb-aud-lbl");
        if (lbl) lbl.textContent = playingKey === bk ? "停" : btn.dataset.speakKind === "uk" ? "英" : "美";
      });
    });
  }

  function renderAudioBtns(word: string): string {
    const low = word.trim().toLowerCase();
    const usOn = playingKey === `${low}::us`;
    const ukOn = playingKey === `${low}::uk`;
    return `
      <button type="button" class="cb-audio-btn ${usOn ? "playing" : ""}" data-speak-word="${escapeHtml(word)}" data-speak-kind="us" data-tip="美音（Sip）">
        ${cbIcon("volume", 10)}<span class="cb-aud-lbl">${usOn ? "停" : "美"}</span>
      </button>
      <button type="button" class="cb-audio-btn ${ukOn ? "playing" : ""}" data-speak-word="${escapeHtml(word)}" data-speak-kind="uk" data-tip="英音（Sip）">
        ${cbIcon("volume", 10)}<span class="cb-aud-lbl">${ukOn ? "停" : "英"}</span>
      </button>
    `;
  }

  function renderAiBody(pageCtx: PageContext, session: CompanionSession): string {
    const questions = session.questions ?? [];
    const askLoading = questions.some((item) => item.pending);
    const p = currentPersona();
    const amb = filteredAmbient(pageCtx);
    const connCount = amb.connections.length + amb.hits.length;
    const firstTitle = amb.connections[0]?.sourceTitle || amb.hits[0]?.title || "";
    const prompts = currentPrompts(pageCtx);

    if (questions.length === 0) {
      return `
        <div class="cb-persona-line">
          <div class="cb-row" style="gap:9px;min-width:0;">
            ${personaAvatarHtml(p, 30)}
            <div class="cb-col" style="min-width:0;">
              <strong style="font-size:12.6px;line-height:1.25;">${escapeHtml(p.name)}</strong>
              <span class="cb-muted-2 cb-truncate">${escapeHtml(p.tag)}</span>
            </div>
          </div>
          <button type="button" class="cb-btn-sec" style="height:24px;padding:0 9px;font-size:11px;" data-act="open-persona">
            切换 ${cbIcon("chevronDown", 11)}
          </button>
        </div>

        <div class="cb-starter-grid">
          ${prompts
            .map(
              (qp) => `
            <button type="button" class="cb-starter" data-q="${escapeHtml(qp.prompt)}" ${askLoading ? "disabled" : ""}>
              <span class="cb-starter-ico">${cbIcon(qp.icon, 13)}</span>
              <span class="cb-starter-title">${escapeHtml(qp.title)}</span>
              <span class="cb-starter-sub">${escapeHtml(qp.sub)}</span>
            </button>`,
            )
            .join("")}
        </div>

        ${
          connCount > 0
            ? `<div class="cb-mem-strip">
                <button type="button" class="cb-mem-strip-main" data-act="open-mention">
                  <span style="color:var(--cb-pub);display:inline-flex;flex-shrink:0;">${cbIcon("zap", 12)}</span>
                  <span class="cb-truncate">命中 <strong>${connCount}</strong> 条 Sip 记忆${firstTitle ? `（${escapeHtml(firstTitle)}）` : ""}</span>
                </button>
                <button type="button" class="cb-chip" style="height:21px;font-size:10px;padding:0 7px;flex-shrink:0;" data-inject-top="1">+ 引用</button>
              </div>`
            : ""
        }
      `;
    }

    return `<div class="cb-chat">${questions
      .map(
        (item, i) => item.kind === "translation"
          ? `
      <div class="cb-turn-user">
        <div class="cb-turn-quote">
          <span class="cb-turn-quote-mark" aria-hidden="true">”</span>
          <span class="cb-turn-quote-text">${escapeHtml(item.quote || "")}</span>
        </div>
        <div class="cb-turn-tr-badge">${cbIcon("languages", 12)}<span>翻译</span></div>
      </div>
      <div class="cb-chat-ai">
        <div class="cb-chat-tr-text">${escapeHtml(item.answer || "")}</div>
        <div class="cb-row" style="gap:6px;align-items:center;">
          <button type="button" class="cb-act-pill" data-copy-turn="${i}" aria-label="复制">${cbIcon("copy", 11)}</button>
          <span class="cb-muted">翻译${item.engineLabel ? ` · ${escapeHtml(item.engineLabel)}` : ""}</span>
          <button type="button" class="cb-act-pill ${item.saveState === "saved" ? "done" : ""}" style="margin-left:auto;" data-save-turn="${i}" ${item.saveState !== "idle" ? "disabled" : ""}>
            ${cbIcon(item.saveState === "saved" ? "check" : "bookmark", 11)}${item.saveState === "saving" ? "保存中…" : item.saveState === "saved" ? "已存笔记" : "存为笔记"}
          </button>
        </div>
        ${item.saveError ? `<div class="cb-foot-note err" style="text-align:left;">${escapeHtml(item.saveError)}</div>` : ""}
      </div>`
          : `
      ${
        item.quote
          ? `<div class="cb-turn-user">
              <div class="cb-turn-quote">
                <span class="cb-turn-quote-mark" aria-hidden="true">”</span>
                <span class="cb-turn-quote-text">${escapeHtml(item.quote)}</span>
              </div>
              <div class="cb-chat-user">${escapeHtml(item.question)}</div>
            </div>`
          : `<div class="cb-chat-user">${escapeHtml(item.question)}</div>`
      }
      ${
        item.answer || item.pending || item.thinking
          ? `<div class="cb-chat-ai" data-turn-index="${i}">
              <div data-stream-trace>${
                item.engineLabel
                  ? `<details class="cb-trace">
                      <summary>
                        ${item.isCli ? cbIcon("terminal", 11) : cbIcon("cpu", 11)}
                        <span>${formatTraceSummary(item)}${item.stopped ? " · 已停止生成" : ""}</span>
                        <span style="margin-left:auto;">${cbIcon("chevronDown", 11)}</span>
                      </summary>
                      <div class="cb-trace-body">
                        <div>来源：${escapeHtml(cleanPageTitle(item.source.title, item.source.url))}</div>
                        <div>执行：${item.isCli ? "本机 CLI Agent（经 Sip 桥接）" : "Sip 托管模型接口"}</div>
                      </div>
                    </details>`
                  : ""
              }</div>
              <div data-stream-think>${buildThinkHtmlForItem(item).html}</div>
              <div class="cb-md" data-stream-md>${
                item.answer
                  ? renderCompanionMarkdown(item.answer, {
                      streaming: Boolean(item.pending),
                      thinking: "",
                    })
                  : ""
              }</div>
              <div data-stream-status>${
                item.pending && !splitThinkContent(item.answer ?? "").answer && !buildThinkHtmlForItem(item).active
                  ? `<div class="cb-stream-status"><span class="cb-spinner"></span><span>连接模型中…</span></div>`
                  : ""
              }</div>
              ${
                !item.pending && item.answer
                  ? `<div class="cb-row" style="gap:2px;align-items:center;flex-wrap:wrap;">
                      <button type="button" class="cb-act-pill" data-copy-turn="${i}">${cbIcon("copy", 11)}复制</button>
                      ${item.stopped ? `<button type="button" class="cb-act-pill" data-continue-turn="${i}" ${askLoading ? "disabled" : ""}>${cbIcon("feather", 11)}继续</button>` : ""}
                      <button type="button" class="cb-act-pill" data-regen-turn="${i}" ${askLoading ? "disabled" : ""}>${cbIcon("refresh", 11)}重答</button>
                      <button type="button" class="cb-act-pill ${item.saveState === "saved" ? "done" : ""}" data-save-turn="${i}" ${item.saveState !== "idle" ? "disabled" : ""}>
                        ${cbIcon(item.saveState === "saved" ? "check" : "bookmark", 11)}${item.saveState === "saving" ? "保存中…" : item.saveState === "saved" ? "已存笔记" : "存为笔记"}
                      </button>
                    </div>
                    ${item.saveError ? `<div class="cb-foot-note err" style="text-align:left;">${escapeHtml(item.saveError)}</div>` : ""}`
                  : ""
              }
            </div>`
          : ""
      }
      ${
        item.error
          ? `<div class="cb-card soft" style="gap:6px;">
              <span style="font-size:11.5px;color:var(--cb-err);">${escapeHtml(item.error)}</span>
              <div><button type="button" class="cb-chip" data-retry-turn="${i}" ${askLoading ? "disabled" : ""}>重试</button></div>
            </div>`
          : ""
      }
    `,
      )
      .join("")}</div>`;
  }

  function renderNotesBody(pageCtx: PageContext): string {
    const amb = filteredAmbient(pageCtx);
    const conns = amb.connections.filter((c) => ambientFilter === "all" || modalityBucket(c.sourceKind) === ambientFilter);
    const hits = amb.hits.filter((h) => ambientFilter === "all" || modalityBucket(h.kind) === ambientFilter);
    const ph = pendingHighlight;
    const totalAmb = amb.connections.length + amb.hits.length;

    return `
      <div class="cb-card paper" style="border-color:var(--cb-border-strong);">
        <div class="cb-sec-head">
          <span class="cb-row" style="gap:5px;">${cbIcon("penLine", 13)}快速记笔记</span>
          <div class="cb-row" style="gap:4px;">
            <button type="button" class="cb-act-pill" data-act="reload-hl">${cbIcon("refresh", 11)}刷新</button>
            <button type="button" class="cb-chip" data-act="export-hl-md" style="height:21px;font-size:10px;">复制 MD</button>
          </div>
        </div>
        ${
          ph
            ? `<div class="cb-quote" style="background:var(--cb-quote);display:flex;flex-direction:column;gap:5px;padding:7px 9px;font-size:12px;">
                <div class="cb-between">
                  <span class="cb-row" style="gap:6px;font-family:var(--cb-chat-font);font-size:10.5px;color:var(--cb-muted);">
                    <span>${ph.id ? "已保存划线 · 可补充批注" : "待发布网页划线"}</span>
                    <span class="cb-row" style="gap:3px;">
                      ${["amber", "blue", "green"]
                        .map(
                          (clr) => `
                        <button type="button" data-hl-color="${clr}" aria-label="色点 ${clr}" style="width:14px;height:14px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;border:1.5px solid ${(ph.color || "amber") === clr ? "var(--cb-ink)" : "transparent"};">
                          <span class="cb-dot-clr ${clr}"></span>
                        </button>`,
                        )
                        .join("")}
                    </span>
                  </span>
                  <button type="button" class="cb-icon-btn" style="width:18px;height:18px;" data-act="clear-pending-hl" aria-label="移除划线">${cbIcon("x", 11)}</button>
                </div>
                <div>${escapeHtml(ph.quoteOrig)}</div>
              </div>`
            : ""
        }
        <textarea class="cb-textarea" id="noteInput" rows="2" placeholder="${ph ? "写下对这段划线的想法（可留空直接发布）…" : "记下此刻的想法，⌘+Enter 发布到本页 Sip 笔记…"}">${escapeHtml(noteDraft)}</textarea>
        <div class="cb-between">
          ${
            ph
              ? `<button type="button" class="cb-chip" data-act="pending-to-ai">${cbIcon("feather", 11)}送给 AI 问问</button>`
              : `<span class="cb-muted-2">本页已存 ${highlights.length} 条</span>`
          }
          <button type="button" class="cb-btn-pub" style="height:26px;padding:0 12px;" data-act="publish-note" ${notePublishing ? "disabled" : ""}>
            ${notePublishing ? "发布中…" : ph?.id ? "更新批注" : "发布笔记"}
          </button>
        </div>
      </div>

      ${
        highlightsLoading
          ? `<div class="cb-muted cb-row" style="gap:6px;"><span class="cb-spinner"></span>正在读取本页划线…</div>`
          : highlightsError
            ? `<div class="cb-card soft">
                <span style="font-size:11.5px;color:var(--cb-err);">${escapeHtml(highlightsError)}</span>
                <div><button type="button" class="cb-chip" data-act="reload-hl">重试</button></div>
              </div>`
            : highlights.length === 0
              ? `<div class="cb-muted" style="padding:4px 2px;">本页暂无划线，在网页选中文字保存或直接在这里记一条即可。</div>`
              : highlights
                  .map(
                    (h, idx) => `
                  <div class="cb-card">
                    <div class="cb-between">
                      <span class="cb-row" style="gap:5px;font-size:10.5px;color:var(--cb-muted);">
                        <span class="cb-dot-clr ${escapeHtml(h.color || "amber")}"></span>
                        <span>${h.externalId?.startsWith("ext-hl:") ? "网页划线" : "伴读笔记"}</span>
                      </span>
                      <div class="cb-row" style="gap:2px;">
                        ${opts.studyPage && h.externalId?.startsWith("ext-hl:") ? `<button type="button" class="cb-act-pill" data-locate-idx="${idx}">${cbIcon("locate", 11)}定位</button>` : ""}
                        <button type="button" class="cb-act-pill" data-ask-hl="${idx}">${cbIcon("feather", 11)}问 AI</button>
                        ${h.externalId?.startsWith("ext-hl:") ? `<button type="button" class="cb-act-pill" data-practice-id="${escapeHtml(h.id)}" ${practiceBusyId ? "disabled" : ""}>${practiceBusyId === h.id ? "发送中…" : "考考我"}</button>` : ""}
                      </div>
                    </div>
                    <div class="cb-quote">${escapeHtml(h.quoteOrig)}</div>
                    ${h.note ? `<div style="font-size:12px;line-height:1.58;">${escapeHtml(h.note)}</div>` : ""}
                    ${h.quoteZh && !h.externalId?.startsWith("ext-hl:") ? `<div class="cb-muted" style="line-height:1.55;white-space:pre-wrap;">${escapeHtml(h.quoteZh.slice(0, 220))}</div>` : ""}
                  </div>`,
                  )
                  .join("")
      }

      ${
        totalAmb > 0 || ambientLoading || ambientError
          ? `<details class="cb-fold-mem">
              <summary>
                <span class="cb-row" style="gap:5px;">${cbIcon("zap", 12)}相关 Sip 记忆 (${totalAmb})</span>
                ${cbIcon("chevronDown", 12)}
              </summary>
              <div class="cb-fold-body">
                <div class="cb-row cb-wrap" style="gap:4px;">
                  ${([["all", "全部"], ["note", "笔记"], ["article", "文章"], ["podcast", "播客"]] as const)
                    .map(([id, lbl]) => `<button type="button" class="cb-chip ${ambientFilter === id ? "active" : ""}" data-amb-filter="${id}">${lbl}</button>`)
                    .join("")}
                  <button type="button" class="cb-act-pill" style="margin-left:auto;" data-act="reload-ambient">${cbIcon("refresh", 11)}重检</button>
                </div>
                ${
                  ambientLoading
                    ? `<div class="cb-muted cb-row" style="gap:6px;"><span class="cb-spinner"></span>正在匹配 Sip 记忆…</div>`
                    : ambientError
                      ? `<span style="font-size:11.5px;color:var(--cb-err);">${escapeHtml(ambientError)}</span>`
                      : `${conns
                          .map(
                            (c, ci) => `<div class="cb-card paper" style="gap:5px;">
                              <div class="cb-row cb-wrap" style="gap:4px;">
                                <span class="cb-badge">${modalityIcon(c.sourceKind, 10)}${escapeHtml(kindBadge(c.sourceKind))}</span>
                                ${c.relationType ? `<span class="cb-badge">${escapeHtml(c.relationType)}</span>` : ""}
                              </div>
                              <div style="font-size:12px;font-weight:600;">${escapeHtml(c.sourceTitle || "未命名记录")}</div>
                              ${c.connectionReason ? `<div class="cb-muted">${escapeHtml(c.connectionReason)}</div>` : ""}
                              <div class="cb-between">
                                ${
                                  c.sourceUrl && /^https?:\/\//i.test(c.sourceUrl)
                                    ? `<a href="${escapeHtml(c.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="cb-btn-sec" style="height:23px;font-size:10.5px;text-decoration:none;">${cbIcon("arrowUpRight", 10)}原文</a>`
                                    : `<span></span>`
                                }
                                <button type="button" class="cb-chip" data-inject-conn="${ci}">${cbIcon("feather", 10)}送进 AI 对读</button>
                              </div>
                            </div>`,
                          )
                          .join("")}
                        ${hits
                          .map(
                            (h) => `<div class="cb-card paper" style="gap:4px;">
                              <span class="cb-badge" style="align-self:flex-start;">${modalityIcon(h.kind, 10)}${escapeHtml(kindBadge(h.kind))}</span>
                              <div style="font-size:12px;font-weight:600;">${escapeHtml(h.title || "未命名条目")}</div>
                              ${h.snippet ? `<div class="cb-muted">${escapeHtml(h.snippet.slice(0, 120))}</div>` : ""}
                            </div>`,
                          )
                          .join("")}`
                }
              </div>
            </details>`
          : ""
      }
    `;
  }

  function renderVocabBody(pageCtx: PageContext): string {
    const levels: Array<[EnglishLevel, string]> = [
      ["cet4", "四级"],
      ["cet6", "六级"],
      ["kaoyan", "考研"],
      ["toefl_ielts", "托福"],
      ["gre", "GRE"],
    ];
    const difficultList = scannedWords.filter((w) => w.kind === "difficult");
    const flashPool = scannedWords.slice(0, 25);

    if (flashcardOpen && flashPool.length > 0) {
      const card = flashPool[flashIdx % flashPool.length];
      const wordText = card.lemma || card.surface;
      const ex = findSentenceForWord(pageReadingText(pageCtx), card.surface || card.lemma);
      return `
        <div class="cb-between">
          <strong style="font-size:12.5px;">闪卡速刷 (${(flashIdx % flashPool.length) + 1}/${flashPool.length})</strong>
          <button type="button" class="cb-chip" data-act="fc-exit">返回列表</button>
        </div>
        <div class="cb-progress"><div class="cb-progress-bar" style="width:${Math.round((((flashIdx % flashPool.length) + 1) / flashPool.length) * 100)}%"></div></div>
        <div class="cb-flashcard" data-act="fc-flip">
          <div class="cb-fc-word">${escapeHtml(wordText)}</div>
          ${card.ipa ? `<div class="cb-muted">/${escapeHtml(card.ipa)}/</div>` : ""}
          <div class="cb-row" style="gap:6px;" data-stop="1">${renderAudioBtns(wordText)}</div>
          ${
            flashFlipped
              ? `<div style="font-size:13.5px;font-weight:600;">${escapeHtml(card.meaning || "暂无释义")}</div>
                 <div class="cb-muted" style="font-family:var(--cb-font-reading);">${escapeHtml(ex)}</div>`
              : `<div class="cb-muted">点击卡片翻面查看释义与原句</div>`
          }
        </div>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;">
          <button type="button" class="cb-btn-sec" data-act="fc-known">已认识</button>
          <button type="button" class="cb-btn-pub" data-act="fc-save">入生词本</button>
          <button type="button" class="cb-btn-sec" data-act="fc-next">下一词</button>
        </div>
      `;
    }

    const quickLookupCard = `
      <div class="cb-card soft">
        <div class="cb-between">
          <strong style="font-size:12.2px;">随时查词</strong>
          <span class="cb-muted-2">美 / 英发音 · 直存生词本</span>
        </div>
        <form class="cb-row" data-form="lookup" style="gap:6px;">
          <input class="cb-input-boxed" name="word" placeholder="输入英文单词回车查释义…" value="${escapeHtml(lookupQuery)}" />
          <button type="submit" class="cb-btn-pub" style="height:31px;padding:0 12px;" ${lookupLoading ? "disabled" : ""}>${lookupLoading ? "查询中…" : "查词"}</button>
        </form>
        ${
          lookupError
            ? `<div style="font-size:11.5px;color:var(--cb-err);">${escapeHtml(lookupError)}</div>`
            : lookupResult
              ? (() => {
                  const w = lookupResult.lemma || lookupResult.dict?.lemma || lookupResult.term || lookupQuery;
                  const ipa = lookupResult.phonetic || lookupResult.dict?.ipa || "";
                  const meaning = lookupResult.meaning || lookupResult.dict?.meaning || lookupResult.translation || "暂无释义";
                  const saved = savedWords.has(w);
                  return `<div class="cb-card paper" style="gap:5px;">
                    <div class="cb-between">
                      <div class="cb-row" style="gap:5px;"><strong style="font-size:13.5px;">${escapeHtml(w)}</strong>${lookupResult.dict?.tagLabel ? `<span class="cb-badge">${escapeHtml(lookupResult.dict.tagLabel)}</span>` : ""}</div>
                      <button type="button" class="cb-chip ${saved ? "active" : ""}" data-save-lookup="${escapeHtml(w)}">${saved ? "已收" : "收藏"}</button>
                    </div>
                    <div class="cb-row cb-wrap" style="gap:5px;">${ipa ? `<span class="cb-muted-2">/${escapeHtml(ipa)}/</span>` : ""}${renderAudioBtns(w)}</div>
                    <div style="font-size:12px;color:var(--cb-ink-2);">${escapeHtml(meaning)}</div>
                    ${lookupResult.example ? `<div class="cb-muted" style="font-family:var(--cb-font-reading);">“${escapeHtml(lookupResult.example)}”</div>` : ""}
                  </div>`;
                })()
              : ""
        }
      </div>
    `;

    return `
      ${quickLookupCard}

      <div class="cb-card soft">
        <div class="cb-between">
          <strong style="font-size:12.2px;">本页英语体检</strong>
          <button type="button" class="cb-act-pill" data-act="rescan">${cbIcon("refresh", 11)}重扫</button>
        </div>
        <div class="cb-row cb-wrap" style="gap:4px;">
          ${levels.map(([lv, lbl]) => `<button type="button" class="cb-chip ${vocabLevel === lv ? "active" : ""}" data-lv="${lv}">${lbl}</button>`).join("")}
        </div>
        ${
          readability
            ? `<div class="cb-stats-grid">
                <div class="cb-stat"><div class="cb-stat-val">${readability.comprehensionPct}%</div><div class="cb-stat-lbl">预计理解率</div></div>
                <div class="cb-stat"><div class="cb-stat-val">${readability.vocabHitCount}</div><div class="cb-stat-lbl">已收生词</div></div>
                <div class="cb-stat"><div class="cb-stat-val">${readability.difficultCount}</div><div class="cb-stat-lbl">超纲难词</div></div>
              </div>`
            : ""
        }
        ${
          difficultList.length > 0 || flashPool.length > 0
            ? `<div class="cb-row" style="gap:6px;">
                <button type="button" class="cb-btn-pub" style="flex:1;" data-act="batch-save" ${batchBusy || difficultList.length === 0 ? "disabled" : ""}>
                  ${batchBusy ? "收集中…" : `批量收藏难词 (${Math.min(20, difficultList.length)})`}
                </button>
                <button type="button" class="cb-btn-sec" data-act="fc-start" ${flashPool.length === 0 ? "disabled" : ""}>闪卡速刷</button>
              </div>`
            : ""
        }
      </div>

      ${
        scanLoading
          ? `<div class="cb-card soft" style="flex-direction:row;align-items:center;gap:7px;"><span class="cb-spinner"></span><span class="cb-muted">正在分析本页词汇难度…</span></div>`
          : scanError
            ? `<div class="cb-card soft"><span style="font-size:11.5px;color:var(--cb-err);">${escapeHtml(scanError)}</span></div>`
            : scannedWords.length === 0
              ? `<div class="cb-muted" style="text-align:center;padding:6px 4px;">当前页面暂无超纲英文词；切到英文网页后会自动体检整页生词。</div>`
              : `<div class="cb-card paper" style="padding:2px 10px;">
                  ${scannedWords
                    .slice(0, 35)
                    .map((w, idx) => {
                      const wordText = w.lemma || w.surface;
                      const isKnown = knownWords.has(wordText);
                      const isSaved = savedWords.has(wordText) || w.kind === "vocab";
                      return `<div class="cb-word-row" style="${isKnown ? "opacity:0.45;" : ""}">
                        <div class="cb-col" style="min-width:0;flex:1;gap:2px;">
                          <div class="cb-row cb-wrap" style="gap:4px;">
                            <strong style="font-size:12.8px;">${escapeHtml(wordText)}</strong>
                            ${w.tagLabel ? `<span class="cb-badge">${escapeHtml(w.tagLabel)}</span>` : ""}
                          </div>
                          <div class="cb-row cb-wrap" style="gap:5px;">
                            ${w.ipa ? `<span class="cb-muted-2">/${escapeHtml(w.ipa)}/</span>` : ""}
                            ${renderAudioBtns(wordText)}
                          </div>
                          <div class="cb-muted">${escapeHtml(w.meaning || "")}</div>
                        </div>
                        <div class="cb-row" style="gap:4px;flex-shrink:0;">
                          <button type="button" class="cb-chip ${isSaved ? "active" : ""}" data-save-idx="${idx}" style="height:21px;font-size:10.5px;">${isSaved ? "已收" : "收藏"}</button>
                          <button type="button" class="cb-chip" data-known-idx="${idx}" style="height:21px;font-size:10.5px;">认识</button>
                        </div>
                      </div>`;
                    })
                    .join("")}
                </div>`
      }
    `;
  }

  function renderComposer(pageCtx: PageContext, session: CompanionSession): string {
    const askLoading = (session.questions ?? []).some((q) => q.pending);
    const canAsk = Boolean((attachPage && pageReadingText(pageCtx).trim()) || extraContexts.length > 0);
    const m = currentModel();
    const modelLabel = m ? m.shortLabel : "Sip 默认模型";
    const effortRaw = selectedEffort || m?.defaultEffort || "";
    const showEffort = Boolean(effortRaw && (m?.efforts?.length ?? 0) > 0);
    const cleanedTitle = cleanPageTitle(pageCtx.title || pageCtx.url, pageCtx.url);

    const selectionQuoteCtx = extraContexts.find((c) => c.id === "selection-quote");
    const chipContexts = extraContexts.filter((c) => c.id !== "selection-quote");

    return `
      <div class="cb-foot">
        <form class="cb-composer" data-form="ask">
          <div class="cb-ctx-row">
            ${
              attachPage
                ? `<span class="cb-ctx-pill">${cbIcon("globe", 10)}<span class="cb-page-title">${escapeHtml(cleanedTitle)}</span><button type="button" data-act="toggle-page-ctx" data-tip="移除网页上下文" aria-label="移除网页上下文">${cbIcon("x", 10)}</button></span>`
                : `<button type="button" class="cb-ctx-pill" data-act="toggle-page-ctx" style="opacity:0.7;">+ 附带当前网页</button>`
            }
            ${chipContexts
              .map(
                (c) => `<span class="cb-ctx-pill mem">${escapeHtml(c.label)}<button type="button" data-rm-ctx="${escapeHtml(c.id)}" aria-label="移除">${cbIcon("x", 10)}</button></span>`,
              )
              .join("")}
          </div>
          ${
            selectionQuoteCtx
              ? `<div class="cb-sel-quote" data-role="selection-quote-preview">
                  <div class="cb-sel-quote-body"><span class="cb-sel-quote-tag">引用</span>${escapeHtml(selectionQuoteCtx.quote.replace(/\s+/g, " "))}</div>
                  <button type="button" data-rm-ctx="selection-quote" aria-label="移除引用">${cbIcon("x", 11)}</button>
                </div>`
              : ""
          }
          <textarea class="cb-ask-ta" name="q" rows="1" placeholder="${selectionQuoteCtx ? "围绕引用内容提问… Enter 发送，Shift+Enter 换行" : "问当前网页… Enter 发送，Shift+Enter 换行"}"></textarea>
          <div class="cb-ask-foot">
            <div class="cb-ask-left">
              <button type="button" class="cb-icon-btn ${modal === "slash" ? "active" : ""}" style="width:24px;height:24px;" data-act="open-slash" data-tip="/ 提示词" aria-label="提示词" aria-expanded="${modal === "slash"}">${cbIcon("slash", 13)}</button>
              <button type="button" class="cb-icon-btn ${modal === "mention" ? "active" : ""}" style="width:24px;height:24px;" data-act="open-mention" data-tip="@ 引用 Sip 记忆" aria-label="引用 Sip 记忆" aria-expanded="${modal === "mention"}">${cbIcon("atSign", 13)}</button>
              <button type="button" class="cb-model-trigger" data-act="open-model" data-tip="切换模型 / 本机 CLI" aria-expanded="${modal === "model"}">
                ${m?.kind === "cli" ? cbIcon("terminal", 11) : cbIcon("cpu", 11)}
                <span class="cb-model-name">${escapeHtml(modelLabel)}</span>
                ${showEffort ? `<span class="cb-model-effort">· ${escapeHtml(formatEffortShort(effortRaw))}</span>` : ""}
                ${cbIcon("chevronDown", 10)}
              </button>
            </div>
            <div class="cb-ask-right">
              ${canAsk ? voiceControls : ""}
              ${
                askLoading
                  ? `<button type="button" class="cb-stop-btn" data-act="stop-ask" data-tip="停止生成 (Esc)" data-tip-align="end" aria-label="停止生成">${cbIcon("square", 10)}</button>`
                  : `<button type="submit" class="cb-send-btn" data-tip="发送" data-tip-align="end" aria-label="发送" ${!canAsk ? "disabled" : ""}>${cbIcon("send", 13)}</button>`
              }
            </div>
          </div>
        </form>
        ${canAsk ? voiceNotice : ""}
      </div>
    `;
  }

  function renderModal(): string {
    if (!modal) return "";
    if (modal === "slash") {
      const prompts = activePage ? currentPrompts(activePage) : [];
      return `<div class="cb-slash-menu">
        <div class="cb-between" style="padding:2px 2px 2px 7px;">
          <span class="cb-group-lbl" style="padding:0;">/ 快捷提示词（单点即发）</span>
          <button type="button" class="cb-icon-btn" style="width:20px;height:20px;" data-close-modal="1" aria-label="关闭">${cbIcon("x", 12)}</button>
        </div>
        ${prompts
          .map(
            (qp) => `<button type="button" class="cb-mrow" data-slash-send="${escapeHtml(qp.prompt)}">
              <strong style="font-size:12px;">${escapeHtml(qp.title)}</strong>
              <span class="cb-muted cb-truncate" style="max-width:155px;">${escapeHtml(qp.sub)}</span>
            </button>`,
          )
          .join("")}
      </div>`;
    }
    if (modal === "mention") {
      const conns = filteredAmbient(activePage).connections;
      return `<div class="cb-slash-menu">
        <div class="cb-between" style="padding:2px 2px 2px 7px;">
          <span class="cb-group-lbl" style="padding:0;">@ 引用 Sip 记忆（已过滤当前页）</span>
          <button type="button" class="cb-icon-btn" style="width:20px;height:20px;" data-close-modal="1" aria-label="关闭">${cbIcon("x", 12)}</button>
        </div>
        ${
          conns.length === 0
            ? `<div class="cb-muted" style="padding:10px 8px;">暂无其他相关的 Sip 记忆</div>`
            : conns
                .map(
                  (c, ci) => `<button type="button" class="cb-mrow" data-mention-idx="${ci}">
                    <span class="cb-row" style="gap:5px;min-width:0;">
                      <span class="cb-badge">${modalityIcon(c.sourceKind, 10)}${escapeHtml(kindBadge(c.sourceKind))}</span>
                      <span class="cb-truncate" style="font-size:11.5px;">${escapeHtml(c.sourceTitle || "未命名")}</span>
                    </span>
                  </button>`,
                )
                .join("")
        }
      </div>`;
    }
    if (modal === "model") {
      const cur = currentModel();
      const filtered = catalogOptions.filter((it) => {
        if (railFilter !== "all" && it.kind !== railFilter) return false;
        if (modelSearch.trim()) {
          const kw = modelSearch.toLowerCase();
          return `${it.label} ${it.group} ${it.note} ${it.model}`.toLowerCase().includes(kw);
        }
        return true;
      });
      const groups: Array<{ name: string; items: CatalogOption[] }> = [];
      for (const it of filtered) {
        let g = groups.find((x) => x.name === it.group);
        if (!g) {
          g = { name: it.group, items: [] };
          groups.push(g);
        }
        g.items.push(it);
      }
      const cliCount = catalog?.localAgents?.length ?? 0;
      const provCount = catalog?.providers?.length ?? 0;
      return `<div class="cb-backdrop clear" data-close-modal="1">
        <div class="cb-popover" data-stop="1">
          <div class="cb-between" style="padding:6px 9px;border-bottom:1px solid var(--cb-border);background:var(--cb-soft);font-size:10.5px;color:var(--cb-muted);">
            <span class="cb-row" style="gap:5px;min-width:0;">
              <span style="width:6px;height:6px;border-radius:999px;background:${catalog?.ok ? "#16A34A" : "#A1A1AA"};flex-shrink:0;"></span>
              <span class="cb-truncate">${catalog?.ok ? `已同步本机 Sip（${cliCount} CLI · ${provCount} 服务）` : catalogLoading ? "正在同步本机 Sip…" : "未读取到 Sip 模型目录"}</span>
            </span>
            <button type="button" class="cb-act-pill" data-act="resync-catalog" style="height:20px;font-size:10px;">${cbIcon("refresh", 10)}同步</button>
          </div>
          <div class="cb-row" style="gap:6px;padding:7px 9px;border-bottom:1px solid var(--cb-border);">
            ${cbIcon("search", 12)}
            <input id="cbModelSearch" style="border:none;outline:none;background:transparent;flex:1;font-size:12px;color:var(--cb-ink);" placeholder="筛选 Sip 模型或本机 CLI…" value="${escapeHtml(modelSearch)}" />
            <button type="button" class="cb-icon-btn" style="width:20px;height:20px;" data-close-modal="1">${cbIcon("x", 12)}</button>
          </div>
          <div class="cb-magpie">
            <div class="cb-rail">
              ${([["all", "layers", "全部"], ["cli", "terminal", "本机 CLI"], ["cloud", "cloud", "API/账号"], ["local", "globe", "免密"]] as const)
                .map(
                  ([id, ic, lbl]) => `<button type="button" class="cb-rail-btn ${railFilter === id ? "active" : ""}" data-rail="${id}">${cbIcon(ic, 13)}<span>${lbl}</span></button>`,
                )
                .join("")}
            </div>
            <div class="cb-mlist">
              ${
                groups.length
                  ? groups
                      .map(
                        (g) => `<div class="cb-group-lbl">${escapeHtml(g.name)}</div>${g.items
                          .map(
                            (it) => `<button type="button" class="cb-mrow ${selectedModelKey === it.key ? "active" : ""}" data-pick-model="${escapeHtml(it.key)}">
                              <div class="cb-col" style="min-width:0;">
                                <strong class="cb-truncate" style="font-size:11.5px;">${escapeHtml(it.label)}</strong>
                                <span class="cb-muted-2 cb-truncate">${escapeHtml(it.note)}</span>
                              </div>
                              ${selectedModelKey === it.key ? cbIcon("check", 13) : ""}
                            </button>`,
                          )
                          .join("")}`,
                      )
                      .join("")
                  : `<div class="cb-muted" style="padding:16px 8px;text-align:center;">${catalog?.ok ? "无匹配项" : "请确认 Sip 桌面端已启动且为最新版"}</div>`
              }
            </div>
          </div>
          ${
            cur && cur.efforts.length > 0
              ? `<div class="cb-between" style="padding:6px 9px;border-top:1px solid var(--cb-border);background:var(--cb-list);">
                  <span class="cb-muted">推理强度</span>
                  <div class="cb-row" style="gap:4px;">
                    ${cur.efforts.map((ef) => `<button type="button" class="cb-chip ${(selectedEffort || cur.defaultEffort) === ef ? "active" : ""}" data-pick-effort="${escapeHtml(ef)}" style="height:21px;font-size:10.5px;">${escapeHtml(formatEffortShort(ef))}</button>`).join("")}
                  </div>
                </div>`
              : ""
          }
        </div>
      </div>`;
    }
    if (modal === "persona") {
      return `<div class="cb-backdrop" data-close-modal="1">
        <div class="cb-sheet" data-stop="1">
          <div class="cb-between" style="padding:10px 12px;border-bottom:1px solid var(--cb-border);">
            <strong style="font-size:12.5px;">选择 Sip AI 助理角色</strong>
            <button type="button" class="cb-icon-btn" data-close-modal="1">${cbIcon("x", 14)}</button>
          </div>
          <div class="cb-col" style="padding:6px 8px 12px;gap:2px;overflow-y:auto;">
            ${personaList().map(
              (pe) => `<button type="button" class="cb-mrow ${personaId === pe.id ? "active" : ""}" data-pick-persona="${escapeHtml(pe.id)}">
                <span class="cb-row" style="gap:9px;min-width:0;">
                  ${personaAvatarHtml(pe, 28)}
                  <span class="cb-col" style="min-width:0;">
                    <span class="cb-row" style="gap:5px;">
                      <strong style="font-size:12px;">${escapeHtml(pe.name)}</strong>
                      ${pe.isCustom ? `<span class="cb-badge">自定义</span>` : ""}
                    </span>
                    <span class="cb-muted-2">${escapeHtml(pe.tag)}</span>
                  </span>
                </span>
                ${personaId === pe.id ? cbIcon("check", 13) : ""}
              </button>`,
            ).join("")}
            <div class="cb-col" style="gap:5px;border-top:1px solid var(--cb-border);padding-top:8px;">
              <button type="button" class="cb-btn-sec" style="width:100%;height:30px;justify-content:center;" data-act="open-options">${cbIcon("sliders", 12)}打开完整设置页 ${cbIcon("arrowUpRight", 11)}</button>
            </div>
          </div>
        </div>
      </div>`;
    }
    if (modal === "more") {
      return `<div class="cb-backdrop top" data-close-modal="1">
        <div class="cb-popover" style="max-width:296px;" data-stop="1">
          <div class="cb-between" style="padding:9px 11px;border-bottom:1px solid var(--cb-border);">
            <strong style="font-size:12.5px;">伴读设置与工具</strong>
            <button type="button" class="cb-icon-btn" style="width:22px;height:22px;" data-close-modal="1">${cbIcon("x", 12)}</button>
          </div>
          <div class="cb-col" style="padding:10px 11px;gap:10px;overflow-y:auto;">
            <div class="cb-col" style="gap:5px;">
              <span class="cb-muted" style="font-weight:600;">对话字体</span>
              <div class="cb-row" style="gap:4px;">
                ${([["sans", "思源黑体"], ["wenkai", "霞鹜文楷"], ["serif", "思源宋体"]] as const)
                  .map(([id, lbl]) => `<button type="button" class="cb-chip ${chatFont === id ? "active" : ""}" data-font="${id}">${lbl}</button>`)
                  .join("")}
              </div>
              <div class="cb-between">
                <span class="cb-muted">字号：${chatFontSize}px</span>
                <input type="range" id="cbFontSize" min="12" max="18" step="0.5" value="${chatFontSize}" style="width:130px;" />
              </div>
            </div>
            <div class="cb-col" style="gap:4px;">
              <div class="cb-between">
                <span class="cb-muted" style="font-weight:600;">全局指令</span>
                <button type="button" class="cb-chip ${globalPromptOn ? "active" : ""}" data-act="toggle-gp" style="height:20px;font-size:10px;">${globalPromptOn ? "已开启" : "已暂停"}</button>
              </div>
              <textarea id="cbGlobalPrompt" class="cb-input-boxed" rows="2" style="resize:vertical;">${escapeHtml(globalPrompt)}</textarea>
            </div>
            <div class="cb-col" style="gap:5px;border-top:1px solid var(--cb-border);padding-top:8px;">
              <span class="cb-muted" style="font-weight:600;">导出与术语表</span>
              <div class="cb-row cb-wrap" style="gap:4px;">
                <button type="button" class="cb-btn-sec" style="height:25px;font-size:11px;" data-act="export-epub">${cbIcon("download", 11)}双语 EPUB</button>
                <button type="button" class="cb-btn-sec" style="height:25px;font-size:11px;" data-act="export-pdf">双语 PDF</button>
                <button type="button" class="cb-btn-sec" style="height:25px;font-size:11px;" data-act="export-hl-md">复制批注</button>
              </div>
              <form class="cb-row" data-form="glossary" style="gap:4px;">
                <input class="cb-input-boxed" name="src" placeholder="原文术语" />
                <input class="cb-input-boxed" name="dst" placeholder="固定译法" />
                <button type="submit" class="cb-btn-sec" style="height:27px;">添加</button>
              </form>
              ${
                glossary.length > 0
                  ? `<div class="cb-row cb-wrap" style="gap:4px;">${glossary
                      .map((g, gi) => `<button type="button" class="cb-chip" data-del-glossary="${gi}">${escapeHtml(g.source)} → ${escapeHtml(g.target)} ×</button>`)
                      .join("")}</div>`
                  : ""
              }
            </div>
            <div class="cb-col" style="gap:5px;border-top:1px solid var(--cb-border);padding-top:8px;">
              <button type="button" class="cb-btn-sec" style="width:100%;height:30px;justify-content:center;" data-act="open-options">${cbIcon("sliders", 12)}打开完整设置页 ${cbIcon("arrowUpRight", 11)}</button>
            </div>
          </div>
        </div>
      </div>`;
    }
    return "";
  }

  function render(): void {
    if (disposed) return;
    const pageCtx = pageLoading ? null : activePage;
    const session = pageLoading ? null : activeSession;
    const revision = pageRevision;
    const sameView = session === renderedSession && activeTab === renderedTab;
    if (!sameView) voice.reset();
    const rootTree = opts.root.getRootNode() as Document | ShadowRoot;
    const prevAsk = sameView ? opts.root.querySelector<HTMLTextAreaElement>("textarea[name='q']") : null;
    const keepAskFocus = prevAsk && rootTree.activeElement === prevAsk;
    const askCaret = keepAskFocus ? ([prevAsk.selectionStart, prevAsk.selectionEnd] as const) : null;
    const prevBody = sameView ? opts.root.querySelector<HTMLElement>(".cb-body") : null;
    const scrollTop = prevBody?.scrollTop ?? 0;
    const renderedStatus = (msg: string, error = false) => {
      if (revision === pageRevision) setStatus(msg, error);
    };

    renderedSession = session;
    renderedTab = activeTab;

    const fontStack =
      chatFont === "wenkai"
        ? '"LXGW WenKai", "Noto Serif SC", Georgia, serif'
        : chatFont === "serif"
          ? '"Noto Serif SC", "LXGW WenKai", Georgia, serif'
          : '"Noto Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';

    opts.root.innerHTML = `
      <div class="cb-shell" style="--cb-chat-font:${fontStack};--cb-font-reading:${fontStack};--cb-chat-size:${chatFontSize}px;">
        <div class="cb-head">
          <div class="cb-tabs">
            <button type="button" class="cb-tab ${activeTab === "ai" ? "active" : ""}" data-tab="ai">AI 助手</button>
            <button type="button" class="cb-tab ${activeTab === "notes" ? "active" : ""}" data-tab="notes">笔记${highlights.length ? ` <span class="cb-tab-cnt">${highlights.length}</span>` : ""}</button>
            <button type="button" class="cb-tab ${activeTab === "vocab" ? "active" : ""}" data-tab="vocab">学英语${scannedWords.length ? ` <span class="cb-tab-cnt">${scannedWords.length}</span>` : ""}</button>
          </div>
          <div class="cb-row" style="gap:1px;">
            <button type="button" class="cb-icon-btn ${clipState === "done" ? "done" : ""}" data-act="clip" data-tip="${clipState === "done" ? "已剪藏到 Sip" : "剪藏当前页"}" data-tip-pos="bottom" aria-label="剪藏当前页" ${clipState === "busy" || !pageCtx ? "disabled" : ""}>
              ${clipState === "busy" ? `<span class="cb-spinner"></span>` : cbIcon(clipState === "done" ? "check" : "scissors", 14)}
            </button>
            <button type="button" class="cb-icon-btn" data-act="refresh" data-tip="刷新" data-tip-pos="bottom" aria-label="刷新当前页">${cbIcon("refresh", 14)}</button>
            <button type="button" class="cb-icon-btn" data-act="new-chat" data-tip="新对话" data-tip-pos="bottom" aria-label="新对话">${cbIcon("messagePlus", 14)}</button>
            <button type="button" class="cb-icon-btn ${modal === "more" ? "active" : ""}" data-act="open-more" data-tip="设置与导出" data-tip-pos="bottom" data-tip-align="end" aria-label="伴读设置" aria-expanded="${modal === "more"}">${cbIcon("sliders", 14)}</button>
            ${opts.onClose ? `<button type="button" class="cb-icon-btn" data-act="close" aria-label="关闭">${cbIcon("x", 14)}</button>` : ""}
          </div>
        </div>
        <div class="cb-body">
          ${
            !pageCtx || !session
              ? `<div class="cb-card soft"><span class="cb-muted">${pageLoading ? "正在读取当前页面…" : "暂未读取到当前网页正文，请刷新网页或点击右上角重试。"}</span></div>`
              : activeTab === "ai"
                ? renderAiBody(pageCtx, session)
                : activeTab === "notes"
                  ? renderNotesBody(pageCtx)
                  : renderVocabBody(pageCtx)
          }
          ${statusMsg ? `<div class="cb-foot-note ${statusErr ? "err" : ""}">${escapeHtml(statusMsg)}</div>` : ""}
        </div>
        ${
          pageCtx && session && activeTab === "ai"
            ? `<button type="button" class="cb-jump-bottom" data-act="jump-bottom" aria-label="回到底部">${cbIcon("arrowDown", 12)}<span data-jump-label>回到底部</span></button>${renderComposer(pageCtx, session)}`
            : ""
        }
        ${renderModal()}
      </div>
    `;

    // 事件绑定
    const prevPinned = scrollFollow ? scrollFollow.isPinned() : true;
    scrollFollow?.destroy();
    scrollFollow = null;
    const nextBody = opts.root.querySelector<HTMLElement>(".cb-body");
    if (nextBody) {
      if (scrollBottomNext) {
        nextBody.scrollTop = nextBody.scrollHeight;
        scrollBottomNext = false;
      } else {
        nextBody.scrollTop = scrollTop;
      }
      if (activeTab === "ai") {
        scrollFollow = createScrollFollowController(nextBody, {
          initialPinned: sameView ? prevPinned : true,
          onJumpPillChange: updateJumpPill,
        });
        const liveStreaming = Boolean(session?.questions.some((q) => q.pending));
        scrollFollow.refreshState(liveStreaming);
      }
    }
    opts.root.querySelector("[data-act='jump-bottom']")?.addEventListener("click", () => {
      scrollFollow?.scrollToBottom(true);
    });
    opts.root.querySelectorAll<HTMLDetailsElement>(".cb-chat-ai[data-turn-index] details.cb-think").forEach((det) => {
      const host = det.closest<HTMLElement>(".cb-chat-ai[data-turn-index]");
      const item = session?.questions[Number(host?.dataset.turnIndex)];
      if (!item) return;
      let userGesture = false;
      const summaryEl = det.querySelector("summary");
      summaryEl?.addEventListener("click", () => {
        userGesture = true;
      });
      summaryEl?.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter" || ke.key === " ") userGesture = true;
      });
      det.addEventListener("toggle", () => {
        if (userGesture) {
          userGesture = false;
          userToggledThink.set(item, det.open);
        }
      });
    });
    // 重建缓存以保证流式继续时增量补丁准确对齐新 DOM
    streamPrevBlocks = [];
    const activePending = session?.questions.find((q) => q.pending);
    if (activePending && activeTab === "ai") {
      const mdEl = opts.root.querySelector<HTMLElement>(
        `.cb-chat-ai[data-turn-index="${session!.questions.indexOf(activePending)}"] [data-stream-md]`,
      );
      if (mdEl) {
        streamTargetItem = activePending;
        streamTargetIndex = session!.questions.indexOf(activePending);
        streamPrevBlocks = splitMarkdownBlocks(activePending.answer ?? "", true);
      }
    }

    const askInput = opts.root.querySelector<HTMLTextAreaElement>("textarea[name='q']");
    if (askInput && session) {
      askInput.value = session.draft;
      const resizeAsk = () => {
        if (askInput.style) {
          askInput.style.height = "auto";
          const h = typeof askInput.scrollHeight === "number" ? askInput.scrollHeight : 24;
          askInput.style.height = `${Math.min(120, Math.max(24, h))}px`;
        }
      };
      resizeAsk();
      const canAsk = Boolean((pageCtx && attachPage && pageReadingText(pageCtx).trim()) || extraContexts.length > 0);
      if (canAsk) voice.attach(askInput, session);
      askInput.addEventListener("keydown", () => {
        markComposerTyping();
      });
      askInput.addEventListener("input", () => {
        markComposerTyping();
        session.draft = askInput.value;
        resizeAsk();
        if (askInput.value === "/") {
          modal = "slash";
          render();
        } else if (askInput.value === "@") {
          modal = "mention";
          if (!ambient) void runAmbient();
          render();
        } else if (modal === "slash" || modal === "mention") {
          modal = null;
          pointerDownInsideModal = false;
          render();
        }
      });
      if (focusAskNext && activeTab === "ai") {
        focusAskNext = false;
        askInput.focus({ preventScroll: true });
      } else if (keepAskFocus && askCaret) {
        askInput.focus({ preventScroll: true });
        if (askCaret[0] !== null && askCaret[1] !== null) askInput.setSelectionRange(askCaret[0], askCaret[1]);
      }
    }

    if (focusNoteNext && activeTab === "notes") {
      focusNoteNext = false;
      opts.root.querySelector<HTMLTextAreaElement>("#noteInput")?.focus({ preventScroll: true });
    }

    opts.root.querySelector("[data-act='close']")?.addEventListener("click", () => opts.onClose?.());
    opts.root.querySelector("[data-act='clip']")?.addEventListener("click", () => void clipCurrentPage());
    opts.root.querySelector("[data-act='refresh']")?.addEventListener("click", () => void loadPageContext());
    opts.root.querySelector("[data-act='new-chat']")?.addEventListener("click", () => {
      if (!pageCtx) return;
      sessions.clear(pageCtx.url);
      extraContexts = [];
      activeTab = "ai";
      renderedStatus("已开启新对话");
    });

    const switchTab = (tab: CompanionTab) => {
      activeTab = tab;
      modal = null;
      statusMsg = "";
      render();
      if (tab === "notes" && pageCtx) {
        void loadHighlights();
        if (!ambient) void runAmbient();
      }
      if (tab === "vocab" && !readability && pageCtx) void runVocabScan();
    };
    opts.root.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) =>
      btn.addEventListener("click", () => switchTab(btn.dataset.tab as CompanionTab)),
    );
    opts.root.querySelectorAll<HTMLElement>("[data-close-modal]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (el.classList.contains("cb-backdrop") && pointerDownInsideModal) {
          pointerDownInsideModal = false;
          e.stopPropagation();
          return;
        }
        closeModal();
      }),
    );
    opts.root.querySelectorAll<HTMLElement>("[data-stop]").forEach((el) =>
      el.addEventListener("click", (e) => e.stopPropagation()),
    );
    opts.root.querySelector("[data-act='open-model']")?.addEventListener("click", () => {
      modal = modal === "model" ? null : "model";
      render();
      if (modal === "model" && !catalog) void loadCatalog();
    });
    opts.root.querySelector("[data-act='open-persona']")?.addEventListener("click", () => {
      modal = "persona";
      render();
    });
    opts.root.querySelector("[data-act='open-more']")?.addEventListener("click", () => {
      modal = modal === "more" ? null : "more";
      render();
    });
    opts.root.querySelector("[data-act='open-options']")?.addEventListener("click", () => {
      modal = null;
      render();
      const rt = getBrowserRuntime()?.runtime as { openOptionsPage?: () => Promise<void> | void; getURL?: (p: string) => string } | undefined;
      if (typeof rt?.openOptionsPage === "function") {
        void rt.openOptionsPage();
      } else if (typeof rt?.getURL === "function") {
        const tabs = getBrowserRuntime()?.tabs as { create?: (opts: { url: string }) => Promise<unknown> | void } | undefined;
        void tabs?.create?.({ url: rt.getURL("options.html#companion") });
      }
    });
    opts.root.querySelector("[data-act='open-slash']")?.addEventListener("click", () => {
      modal = modal === "slash" ? null : "slash";
      render();
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-act='open-mention']").forEach((btn) =>
      btn.addEventListener("click", () => {
        modal = modal === "mention" ? null : "mention";
        if (modal === "mention" && !ambient) void runAmbient();
        render();
      }),
    );
    opts.root.querySelector("[data-act='toggle-page-ctx']")?.addEventListener("click", () => {
      attachPage = !attachPage;
      render();
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-rm-ctx]").forEach((btn) =>
      btn.addEventListener("click", () => {
        extraContexts = extraContexts.filter((c) => c.id !== btn.dataset.rmCtx);
        render();
      }),
    );
    opts.root.querySelector("[data-inject-top]")?.addEventListener("click", () => {
      const amb = filteredAmbient(pageCtx);
      const c = amb.connections[0];
      if (c) {
        if (!extraContexts.some((x) => x.id === c.highlightId)) {
          extraContexts.push({ id: c.highlightId, label: `${kindBadge(c.sourceKind)}: ${(c.sourceTitle || "").slice(0, 10)}`, quote: c.quoteOrig || c.note || c.sourceTitle });
        }
        renderedStatus("已引用到对话上下文");
        return;
      }
      const h = amb.hits[0];
      if (h && !extraContexts.some((x) => x.id === h.id)) {
        extraContexts.push({ id: h.id, label: `${kindBadge(h.kind)}: ${(h.title || "").slice(0, 10)}`, quote: h.snippet || h.title });
        renderedStatus("已引用到对话上下文");
      }
    });

    // 对话发送 / 重试 / 保存 / 复制
    opts.root.querySelectorAll<HTMLButtonElement>("[data-copy-code]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const code = btn.closest(".cb-md-codewrap")?.querySelector("code")?.textContent ?? "";
        const copied = await navigator.clipboard?.writeText(code).then(() => true, () => false);
        if (copied) {
          btn.textContent = "已复制";
          window.setTimeout(() => {
            if (btn.isConnected) btn.textContent = "复制";
          }, 1200);
        }
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-q]").forEach((btn) =>
      btn.addEventListener("click", () => {
        if (pageCtx && !voice.blocksSend()) {
          scrollBottomNext = true;
          resetStreamCache();
          scrollFollow?.pin();
          scrollBottomNext = true;
          void sessions.ask(pageCtx, btn.dataset.q || "", sessionChanged, undefined, buildAskOptions(), patchStreamingTurn);
        }
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-slash-send]").forEach((btn) =>
      btn.addEventListener("click", () => {
        if (session && session.draft === "/") session.draft = "";
        modal = null;
        pointerDownInsideModal = false;
        if (pageCtx && !voice.blocksSend()) {
          scrollBottomNext = true;
          resetStreamCache();
          scrollFollow?.pin();
          scrollBottomNext = true;
          void sessions.ask(pageCtx, btn.dataset.slashSend || "", sessionChanged, undefined, buildAskOptions(), patchStreamingTurn);
        } else {
          render();
        }
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-mention-idx]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const c = filteredAmbient(pageCtx).connections[Number(btn.dataset.mentionIdx)];
        if (c && !extraContexts.some((x) => x.id === c.highlightId)) {
          extraContexts.push({ id: c.highlightId, label: `${kindBadge(c.sourceKind)}: ${(c.sourceTitle || "").slice(0, 10)}`, quote: c.quoteOrig || c.note || c.sourceTitle });
        }
        if (session && session.draft === "@") session.draft = "";
        modal = null;
        renderedStatus("已引用 Sip 记忆");
      }),
    );
    opts.root.querySelector<HTMLFormElement>("[data-form='ask']")?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (pageCtx && askInput && !voice.blocksSend()) {
        const askOpts = buildAskOptions();
        extraContexts = extraContexts.filter((c) => c.id !== "selection-quote");
        scrollFollow?.pin();
        scrollBottomNext = true;
        resetStreamCache();
        void sessions.ask(pageCtx, askInput.value, sessionChanged, undefined, askOpts, patchStreamingTurn);
      }
    });
    opts.root.querySelector("[data-act='stop-ask']")?.addEventListener("click", () => {
      stopActiveAsk();
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-retry-turn]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const item = session?.questions[Number(btn.dataset.retryTurn)];
        if (pageCtx && item && !voice.blocksSend()) {
          scrollFollow?.pin();
          scrollBottomNext = true;
          resetStreamCache();
          void sessions.ask(pageCtx, item.question, sessionChanged, item, buildAskOptions(), patchStreamingTurn);
        }
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-regen-turn]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const item = session?.questions[Number(btn.dataset.regenTurn)];
        if (pageCtx && item && !voice.blocksSend()) {
          scrollFollow?.pin();
          scrollBottomNext = true;
          resetStreamCache();
          void sessions.regenerate(pageCtx, item, sessionChanged, patchStreamingTurn);
        }
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-continue-turn]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const item = session?.questions[Number(btn.dataset.continueTurn)];
        if (pageCtx && item && !voice.blocksSend()) {
          scrollFollow?.pin();
          scrollBottomNext = true;
          resetStreamCache();
          void sessions.continueAnswer(pageCtx, item, sessionChanged, patchStreamingTurn);
        }
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-copy-turn]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const item = session?.questions[Number(btn.dataset.copyTurn)];
        if (!item?.answer) return;
        await navigator.clipboard.writeText(item.answer).catch(() => {});
        renderedStatus("已复制回答");
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-save-turn]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const item = session?.questions[Number(btn.dataset.saveTurn)];
        if (item) void sessions.saveAnswer(item, sessionChanged);
      }),
    );

    // 笔记与划线发布
    const noteEl = opts.root.querySelector<HTMLTextAreaElement>("#noteInput");
    const publishNote = async () => {
      if (!pageCtx || notePublishing) return;
      const text = noteDraft.trim();
      const ph = pendingHighlight;
      if (!text && !ph) {
        renderedStatus("请先写一句想法或划一段文字", true);
        return;
      }
      notePublishing = true;
      render();
      try {
        if (ph?.id) {
          const r = await sendBgMessage<{ ok?: boolean; error?: string }>({
            type: "SIP_HIGHLIGHT_UPDATE",
            id: ph.id,
            note: text,
          });
          if (!r?.ok) throw new Error(r?.error || "更新批注失败");
        } else {
          const r = await sendBgMessage<{ ok?: boolean; error?: string }>({
            type: "SIP_HIGHLIGHT_ADD",
            quoteOrig: ph ? ph.quoteOrig : text,
            note: ph ? text : "",
            sourceKind: pageCtx.isVideo ? "media" : "article",
            sourceTitle: pageCtx.title,
            sourceUrl: pageCtx.url,
            color: ph?.color || "amber",
            tags: ph ? ["网页划线"] : ["随手笔记"],
          });
          if (!r?.ok) throw new Error(r?.error || "发布笔记失败");
        }
        pendingHighlight = null;
        noteDraft = "";
        renderedStatus("已发布到 Sip 笔记");
        await loadHighlights();
      } catch (e) {
        renderedStatus(e instanceof Error ? e.message : "发布失败，请检查 Sip 连接", true);
      } finally {
        notePublishing = false;
        if (!disposed) render();
      }
    };
    if (noteEl) {
      noteEl.addEventListener("input", () => {
        noteDraft = noteEl.value;
      });
      noteEl.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          void publishNote();
        }
      });
    }
    opts.root.querySelector("[data-act='publish-note']")?.addEventListener("click", () => void publishNote());
    opts.root.querySelector("[data-act='clear-pending-hl']")?.addEventListener("click", () => {
      pendingHighlight = null;
      render();
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-hl-color]").forEach((btn) =>
      btn.addEventListener("click", () => {
        if (pendingHighlight) {
          pendingHighlight = { ...pendingHighlight, color: btn.dataset.hlColor };
          render();
        }
      }),
    );
    opts.root.querySelector("[data-act='pending-to-ai']")?.addEventListener("click", () => {
      if (!pendingHighlight) return;
      extraContexts = [
        ...extraContexts.filter((c) => c.id !== "pending-hl"),
        { id: "pending-hl", label: "网页划线", quote: pendingHighlight.quoteOrig },
      ];
      activeTab = "ai";
      renderedStatus("已将划线送入 AI 助手");
    });
    opts.root.querySelector("[data-act='reload-hl']")?.addEventListener("click", () => void loadHighlights());
    opts.root.querySelectorAll<HTMLButtonElement>("[data-locate-idx]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const h = highlights[Number(btn.dataset.locateIdx)];
        if (!h || !pageCtx || !opts.studyPage) return;
        const ok = await opts.studyPage.locate(h.id, pageCtx.url).catch(() => false);
        renderedStatus(ok ? "已在网页定位原句" : "未定位到原句，请确认网页标注已开启", !ok);
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-ask-hl]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const h = highlights[Number(btn.dataset.askHl)];
        if (!h) return;
        extraContexts = [...extraContexts.filter((c) => c.id !== h.id), { id: h.id, label: "划线原句", quote: h.quoteOrig }];
        activeTab = "ai";
        renderedStatus("已将划线带入 AI 助手");
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-practice-id]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const id = btn.dataset.practiceId || "";
        if (!id || practiceBusyId) return;
        practiceBusyId = id;
        render();
        try {
          const r = await sendBgMessage<{ ok?: boolean; error?: string }>({ type: "SIP_HIGHLIGHT_PRACTICE", id });
          renderedStatus(r?.ok ? "已发送到 Sip 学习助理出题" : r?.error || "发送失败", !r?.ok);
        } catch (e) {
          renderedStatus(e instanceof Error ? e.message : "发送失败", true);
        } finally {
          practiceBusyId = "";
          if (!disposed) render();
        }
      }),
    );

    // 闪电关联
    opts.root.querySelector("[data-act='reload-ambient']")?.addEventListener("click", () => {
      ambient = null;
      void runAmbient();
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-amb-filter]").forEach((btn) =>
      btn.addEventListener("click", () => {
        ambientFilter = btn.dataset.ambFilter as typeof ambientFilter;
        render();
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-inject-conn]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const c = filteredAmbient(pageCtx).connections.filter((x) => ambientFilter === "all" || modalityBucket(x.sourceKind) === ambientFilter)[Number(btn.dataset.injectConn)];
        if (!c || !session) return;
        extraContexts = [...extraContexts.filter((x) => x.id !== c.highlightId), { id: c.highlightId, label: `${kindBadge(c.sourceKind)}: ${(c.sourceTitle || "").slice(0, 10)}`, quote: c.quoteOrig || c.note || c.sourceTitle }];
        session.draft = `请把当前网页和「${c.sourceTitle || "这条记忆"}」做个对读。`;
        activeTab = "ai";
        renderedStatus("已送入 AI 助手，点击发送即可对读");
      }),
    );

    // 学英语 · 随时查词与体检
    opts.root.querySelector<HTMLFormElement>("[data-form='lookup']")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const input = (ev.currentTarget as HTMLFormElement).querySelector<HTMLInputElement>("input[name='word']");
      void runQuickLookup(input?.value ?? "");
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-save-lookup]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const w = btn.dataset.saveLookup || "";
        if (!w || !lookupResult || !pageCtx) return;
        const res = await sendBgMessage<{ ok?: boolean; error?: string }>({
          type: "SIP_VOCAB_ADD",
          word: w,
          meaning: lookupResult.meaning || lookupResult.dict?.meaning || lookupResult.translation || "",
          ipa: lookupResult.phonetic || lookupResult.dict?.ipa || "",
          sentence: lookupResult.example || "",
          sourceKind: "article",
          sourceTitle: pageCtx.title,
          sourceUrl: pageCtx.url,
        });
        if (res?.ok) {
          savedWords.add(w);
          opts.onVocabChanged?.();
          renderedStatus(`已收藏「${w}」`);
        } else {
          renderedStatus(res?.error || "收藏失败", true);
        }
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-speak-word]").forEach((btn) =>
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        triggerSpeak(btn.dataset.speakWord || "", btn.dataset.speakKind === "uk" ? "uk" : "us");
      }),
    );
    opts.root.querySelector("[data-act='rescan']")?.addEventListener("click", () => void runVocabScan());
    opts.root.querySelectorAll<HTMLButtonElement>("[data-lv]").forEach((btn) =>
      btn.addEventListener("click", () => {
        vocabLevel = btn.dataset.lv as EnglishLevel;
        void runVocabScan();
      }),
    );
    opts.root.querySelector("[data-act='batch-save']")?.addEventListener("click", async () => {
      if (!pageCtx || batchBusy) return;
      const targets = scannedWords.filter((w) => w.kind === "difficult").slice(0, 20);
      if (!targets.length) return;
      batchBusy = true;
      render();
      let saved = 0;
      const fullText = pageReadingText(pageCtx);
      for (const w of targets) {
        const res = await sendBgMessage<{ ok?: boolean }>({
          type: "SIP_VOCAB_ADD",
          word: w.lemma || w.surface,
          meaning: w.meaning,
          ipa: w.ipa,
          sentence: findSentenceForWord(fullText, w.surface || w.lemma),
          sourceKind: pageCtx.isVideo ? pageCtx.videoPlatform || "media" : "article",
          sourceTitle: pageCtx.title,
          sourceUrl: pageCtx.url,
        }).catch(() => null);
        if (res?.ok) {
          saved += 1;
          savedWords.add(w.lemma || w.surface);
        }
      }
      batchBusy = false;
      opts.onVocabChanged?.();
      renderedStatus(`已收藏 ${saved} 个生词到 Sip`);
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-save-idx]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const w = scannedWords[Number(btn.dataset.saveIdx)];
        if (!w || !pageCtx) return;
        const wordText = w.lemma || w.surface;
        const res = await sendBgMessage<{ ok?: boolean; error?: string }>({
          type: "SIP_VOCAB_ADD",
          word: wordText,
          meaning: w.meaning,
          ipa: w.ipa,
          sentence: findSentenceForWord(pageReadingText(pageCtx), w.surface || w.lemma),
          sourceKind: pageCtx.isVideo ? pageCtx.videoPlatform || "media" : "article",
          sourceTitle: pageCtx.title,
          sourceUrl: pageCtx.url,
        });
        if (res?.ok) {
          savedWords.add(wordText);
          opts.onVocabChanged?.();
          renderedStatus(`已收藏「${wordText}」`);
        } else {
          renderedStatus(res?.error || "收藏失败", true);
        }
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-known-idx]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const w = scannedWords[Number(btn.dataset.knownIdx)];
        if (!w) return;
        const wordText = w.lemma || w.surface;
        const res = await sendBgMessage<{ ok?: boolean }>({ type: "SIP_VOCAB_KNOWN", word: wordText });
        if (res?.ok) {
          knownWords.add(wordText);
          opts.onVocabChanged?.();
          renderedStatus(`已标熟「${wordText}」`);
        }
      }),
    );
    opts.root.querySelector("[data-act='fc-start']")?.addEventListener("click", () => {
      flashcardOpen = true;
      flashIdx = 0;
      flashFlipped = false;
      render();
    });
    opts.root.querySelector("[data-act='fc-exit']")?.addEventListener("click", () => {
      stopWordAudio();
      flashcardOpen = false;
      render();
    });
    opts.root.querySelector("[data-act='fc-flip']")?.addEventListener("click", () => {
      flashFlipped = !flashFlipped;
      render();
    });
    opts.root.querySelector("[data-act='fc-next']")?.addEventListener("click", () => {
      stopWordAudio();
      flashIdx += 1;
      flashFlipped = false;
      render();
    });
    opts.root.querySelector("[data-act='fc-known']")?.addEventListener("click", async () => {
      stopWordAudio();
      const card = scannedWords[flashIdx % Math.max(1, scannedWords.length)];
      if (card) await sendBgMessage({ type: "SIP_VOCAB_KNOWN", word: card.lemma || card.surface });
      flashIdx += 1;
      flashFlipped = false;
      render();
    });
    opts.root.querySelector("[data-act='fc-save']")?.addEventListener("click", async () => {
      stopWordAudio();
      const card = scannedWords[flashIdx % Math.max(1, scannedWords.length)];
      if (card && pageCtx) {
        await sendBgMessage({
          type: "SIP_VOCAB_ADD",
          word: card.lemma || card.surface,
          meaning: card.meaning,
          ipa: card.ipa,
          sentence: findSentenceForWord(pageReadingText(pageCtx), card.surface || card.lemma),
          sourceKind: "article",
          sourceTitle: pageCtx.title,
          sourceUrl: pageCtx.url,
        });
        savedWords.add(card.lemma || card.surface);
      }
      flashIdx += 1;
      flashFlipped = false;
      render();
    });

    // 模型、助理与设置
    opts.root.querySelector("[data-act='resync-catalog']")?.addEventListener("click", () => {
      void loadCatalog(true);
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-rail]").forEach((btn) =>
      btn.addEventListener("click", () => {
        railFilter = btn.dataset.rail as typeof railFilter;
        render();
      }),
    );
    const ms = opts.root.querySelector<HTMLInputElement>("#cbModelSearch");
    if (ms) {
      ms.addEventListener("input", () => {
        const caret = ms.selectionStart;
        modelSearch = ms.value;
        render();
        const nextMs = opts.root.querySelector<HTMLInputElement>("#cbModelSearch");
        if (nextMs) {
          nextMs.focus();
          if (typeof caret === "number") nextMs.setSelectionRange(caret, caret);
        }
      });
    }
    opts.root.querySelectorAll<HTMLButtonElement>("[data-pick-model]").forEach((btn) =>
      btn.addEventListener("click", () => {
        selectedModelKey = btn.dataset.pickModel || "";
        const cur = currentModel();
        selectedEffort = cur?.defaultEffort || "";
        modal = null;
        void sendBgMessage({
          type: "SIP_SAVE_SETTINGS",
          patch: { companionModelKey: selectedModelKey, companionEffort: selectedEffort },
        });
        renderedStatus(cur ? `已切换：${cur.shortLabel}` : "已切换模型");
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-pick-effort]").forEach((btn) =>
      btn.addEventListener("click", () => {
        selectedEffort = btn.dataset.pickEffort || "";
        void sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { companionEffort: selectedEffort } });
        render();
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-pick-persona]").forEach((btn) =>
      btn.addEventListener("click", () => {
        personaId = btn.dataset.pickPersona || "shiba-editor";
        personaExplicit = true;
        modal = null;
        void sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { companionPersonaId: personaId } });
        renderedStatus(`已切换助理：${currentPersona().name}`);
      }),
    );
    opts.root.querySelectorAll<HTMLButtonElement>("[data-font]").forEach((btn) =>
      btn.addEventListener("click", () => {
        chatFont = btn.dataset.font as typeof chatFont;
        void sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { companionFont: chatFont } });
        render();
      }),
    );
    opts.root.querySelector<HTMLInputElement>("#cbFontSize")?.addEventListener("input", (e) => {
      chatFontSize = Number((e.target as HTMLInputElement).value);
      void sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { companionFontSize: chatFontSize } });
      render();
    });
    opts.root.querySelector("[data-act='toggle-gp']")?.addEventListener("click", () => {
      globalPromptOn = !globalPromptOn;
      void sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { companionGlobalPromptOn: globalPromptOn } });
      render();
    });
    opts.root.querySelector<HTMLTextAreaElement>("#cbGlobalPrompt")?.addEventListener("change", (e) => {
      globalPrompt = (e.target as HTMLTextAreaElement).value;
      void sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { companionGlobalPrompt: globalPrompt } });
    });

    // 导出与术语表
    const sendTabAction = async (msg: Record<string, unknown>) => {
      const api = getBrowserRuntime();
      if (api?.tabs?.query && api?.tabs?.sendMessage) {
        const tabs = await api.tabs.query({ active: true, currentWindow: true });
        if (typeof tabs[0]?.id === "number") {
          return (await api.tabs.sendMessage(tabs[0].id, msg).catch(() => null)) as Record<string, unknown> | null;
        }
      }
      return null;
    };
    opts.root.querySelector("[data-act='export-epub']")?.addEventListener("click", async () => {
      modal = null;
      renderedStatus("正在导出双语 EPUB 到 Sip 书架…");
      const res = await sendTabAction({ type: "EXPORT_EPUB" });
      renderedStatus(res?.ok ? "已导出双语 EPUB 并加入 Sip 书架" : "导出失败", !res?.ok);
    });
    opts.root.querySelector("[data-act='export-pdf']")?.addEventListener("click", async () => {
      modal = null;
      await sendTabAction({ type: "OPEN_PRINT_PDF" });
      renderedStatus("已打开双语打印视图");
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-act='export-hl-md']").forEach((btn) =>
      btn.addEventListener("click", async () => {
        modal = null;
        const res = await sendTabAction({ type: "EXPORT_HIGHLIGHTS_MD" });
        const md = typeof res?.markdown === "string" ? res.markdown : "";
        if (md) {
          await navigator.clipboard.writeText(md).catch(() => {});
          renderedStatus("已复制本页批注 Markdown");
        } else {
          renderedStatus("本页暂无批注", true);
        }
      }),
    );
    opts.root.querySelector<HTMLFormElement>("[data-form='glossary']")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const form = ev.currentTarget as HTMLFormElement;
      const src = form.querySelector<HTMLInputElement>("input[name='src']")?.value.trim() ?? "";
      const dst = form.querySelector<HTMLInputElement>("input[name='dst']")?.value.trim() ?? "";
      if (!src || !dst) return;
      glossary = [...glossary.filter((g) => g.source.toLowerCase() !== src.toLowerCase()), { source: src, target: dst }];
      await sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { glossary } });
      renderedStatus(`已添加术语：${src} → ${dst}`);
    });
    opts.root.querySelectorAll<HTMLButtonElement>("[data-del-glossary]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const idx = Number(btn.dataset.delGlossary);
        glossary = glossary.filter((_, i) => i !== idx);
        await sendBgMessage({ type: "SIP_SAVE_SETTINGS", patch: { glossary } });
        renderedStatus("已移除术语");
      }),
    );
  }

  void loadPageContext();
  return {
    refreshContext: loadPageContext,
    captureHighlight,
    quoteSelection,
    dispose: () => {
      disposed = true;
      opts.root.removeEventListener("mousedown", onRootMouseDown, true);
      opts.root.removeEventListener("click", onRootClick, false);
      doc.removeEventListener("mousedown", onDocMouseDown, true);
      opts.root.removeEventListener("keydown", onKeyDown, false);
      doc.removeEventListener("keydown", onKeyDown, false);
      resetStreamCache();
      scrollFollow?.destroy();
      scrollFollow = null;
      context.invalidate();
      voice.reset();
      stopWordAudio();
    },
  };
}
