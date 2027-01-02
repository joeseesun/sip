/**
 * [INPUT]: 当前网页、选文或用户选取的文件。voiceClient 提供本机和云端朗读。
 * [OUTPUT]: 网页安全策略拦截音频时仍可朗读。无法朗读选区时说明原因。单词发音打断后可继续。锚点变化不中断朗读。连续跳句只合成停下的那一句。标出原页当前句，支持跳读和跟随滚动。浏览器语音按句朗读正文与双语译文。展示进度，控制播放与取消，导出字幕。页面切换后拒收旧结果。
 * [POS]: 用封闭影子树隔离网页控件。本地文件只在扩展页读取。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { claimReading, readingHighlights, selectedNodes } from "./readingHighlights.ts";
import { browserSpeech } from "./browserSpeech.ts";
import { samePage } from "./pageUrl.ts";
import { clipPlayer, type ClipPlayer } from "./clipPlayer.ts";
import {
  readingVoice,
  decode,
  recognize,
  sentences,
  srt,
  ticket,
  voice,
  voiceOptions,
  type JobReply,
} from "./voiceClient.ts";
import { extractReadingContext } from "./bilingualExporter.ts";
import { probePageMedia, type MediaProbeResult } from "./mediaProbe.ts";
import { loadSettings, sendBgMessage } from "./storage.ts";
import type { CaptionCue } from "./types.ts";

function panel(title: string, full = false) {
  const host = document.createElement("aside");
  host.className = "sip-ext-root";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    :host{all:initial;color-scheme:light dark}
    section{--paper:#fffdf9;--ink:#28231e;--mute:#72675b;--soft:#f5efe6;--line:#e6ddd1;--accent:#c44d0a;
      box-sizing:border-box;position:fixed;z-index:2147483647;right:18px;bottom:18px;width:min(362px,calc(100vw - 36px));max-height:80vh;overflow:auto;
      color:var(--ink);background:var(--paper);border:1px solid var(--line);border-radius:16px;padding:16px;box-shadow:0 10px 45px #20120526;
      font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;text-align:left}
    section.full{position:relative;inset:auto;margin:7vh auto;width:min(720px,95vw);padding:24px;max-height:none}
    header,footer{display:flex;gap:8px;align-items:center;flex-wrap:wrap}strong{font-size:16px;margin-right:auto}
    p{margin:8px 0;color:var(--mute);overflow-wrap:anywhere}
    button,input{font:inherit;cursor:pointer;color:var(--ink);max-width:100%}
    button{border:0;border-radius:8px;background:var(--soft);padding:6px 12px}
    button:hover{color:var(--accent)}button:disabled{opacity:.55}
    button[aria-pressed]{font-size:12px;padding:6px 8px}
    button[aria-pressed=true]{color:var(--accent);background:color-mix(in srgb,var(--accent) 12%,var(--paper))}
    button[aria-pressed=true]::before{content:"✓ "}
    footer:has([aria-pressed]){gap:6px}footer:has([aria-pressed]) button{padding:6px 8px}
    button.primary{background:var(--ink);color:var(--paper)}header button{padding:2px 9px;font-size:18px}
    progress{width:100%;height:6px;accent-color:var(--accent);margin:0 0 12px}
    article{max-height:35vh;overflow:auto;margin:12px 0;white-space:pre-wrap;overflow-wrap:anywhere}
    .full article{max-height:55vh;font-size:16px}
    article:empty{display:none}article button{display:block;text-align:left;background:transparent;padding:7px 0;width:100%;border-radius:0;border-bottom:1px solid var(--line)}
    @media(prefers-color-scheme:dark){section{--paper:#25221e;--ink:#fff6eb;--mute:#c6baaa;--line:#484038;--soft:#39322b;--accent:#ffa362}}
  </style><section><header><strong></strong></header><p role="status"></p><progress max="1"></progress><article></article><footer></footer></section>`;
  const section = root.querySelector("section")!;
  section.classList.toggle("full", full);
  root.querySelector("strong")!.textContent = title;
  const note = root.querySelector("p")!;
  const meter = root.querySelector("progress")!;
  const body = root.querySelector("article")!;
  const actions = root.querySelector("footer")!;
  const url = location.href;
  let dispose = () => {};
  let timer = 0;
  const active = () => host.isConnected && samePage(location.href, url);
  const close = () => {
    host.remove();
    window.removeEventListener("pagehide", close);
    clearInterval(timer);
    dispose();
  };
  function button(text: string, action: () => void, primary = false) {
    const btn = document.createElement("button");
    btn.textContent = text;
    btn.classList.toggle("primary", primary);
    btn.onclick = (event) => {
      if (event.isTrusted) action();
    };
    actions.append(btn);
    return btn;
  }
  if (!full) {
    const exit = button("×", close);
    exit.ariaLabel = "关闭并停止";
    root.querySelector("header")!.append(exit);
    timer = window.setInterval(() => {
      if (!active()) close();
    }, 500);
  }
  window.addEventListener("pagehide", close);
  document.body.append(host);
  function problem(e: unknown, retry: () => void) {
    if (!active()) return;
    note.textContent = e instanceof Error ? e.message : "操作失败，请检查本机 Sip";
    meter.hidden = true;
    actions.replaceChildren();
    button("重试", retry, true);
  }
  function result(rows: CaptionCue[], name: string, video?: HTMLMediaElement | null) {
    meter.value = 1;
    note.textContent = "已生成 " + rows.length + " 条字幕";
    actions.replaceChildren();
    body.replaceChildren();
    for (const row of rows) {
      const line = document.createElement(video ? "button" : "div");
      line.textContent =
        Math.floor(row.start / 60) +
        ":" +
        String(Math.floor(row.start % 60)).padStart(2, "0") +
        "　" +
        row.text;
      if (video)
        line.onclick = () => {
          video.currentTime = row.start;
        };
      body.append(line);
    }
    button(
      "保存 SRT",
      () => {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([srt(rows)], { type: "text/plain;charset=utf-8" }));
        link.download = name + ".srt";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      },
      true,
    );
    button(
      "复制文字",
      () =>
        void navigator.clipboard.writeText(rows.map((c) => c.text).join("\n")).then(
          () => {
            note.textContent = "文字已复制";
          },
          () => {
            note.textContent = "请选中文字后复制";
          },
        ),
    );
  }
  return {
    active,
    close,
    button,
    note,
    meter,
    body,
    actions,
    problem,
    result,
    cleanup(fn: () => void) {
      dispose = fn;
    },
  };
}

// 连点跳句时只合成最后停下的一句，避免云端为跳过的句子计费。
const SKIP_DELAY = 300;

let reader: ReturnType<typeof panel> | undefined;
let playing: typeof reader;
export function closeReader() {
  reader?.close();
  reader = undefined;
}

export function readerActive(): boolean {
  return Boolean(playing?.active());
}

export function readerNotice(message: string) {
  if (readerActive()) return;
  closeReader();
  const ui = (reader = panel("朗读选文"));
  ui.cleanup(() => { if (reader === ui) reader = undefined; });
  ui.note.textContent = message;
  ui.meter.hidden = true;
}

export function readLocal(kind: string, allowOnline = false) {
  const selection = kind === "selection" ? window.getSelection() : null;
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined;
  const nodes = range ? selectedNodes(range) : [];
  const text = kind === "selection" ? selection?.toString() ?? ""
    : extractReadingContext(Infinity, kind === "both", node => nodes.push(node));
  const lines = sentences(text);
  const highlights = readingHighlights(lines, nodes, range);
  if (highlights) selection?.removeAllRanges();
  playTrack(kind, lines, allowOnline, highlights);
}

function playTrack(kind: string, lines: string[], allowOnline: boolean, highlights: ReturnType<typeof readingHighlights>) {
  closeReader();
  const ui = (reader = panel(kind === "both" ? "双语朗读" : kind === "selection" ? "朗读选文" : "朗读正文"));
  if (!lines.length || (kind === "both" && !document.querySelector(".sip-ext-tr:not([data-sip-loading],[data-sip-error])"))) {
    ui.cleanup(() => { if (reader === ui) reader = undefined; });
    ui.note.textContent = kind === "both" ? "请先打开网页双语翻译，等待译文出现。" : "请先选择需要朗读的文字。";
    ui.meter.hidden = true;
    return;
  }
  const unclaim = claimReading(ui.close);
  playing = ui;
  let speech: ReturnType<typeof browserSpeech> | undefined;
  let audio: ClipPlayer | undefined;
  let revision = 0;
  let waiting = 0;
  let pos = 0;
  let paused = false;
  function release() {
    revision++;
    clearTimeout(waiting);
    audio?.release();
    audio = undefined;
  }
  function stop() {
    if (playing === ui) playing = undefined;
    speech?.stop();
    release();
    highlights?.clear();
    unclaim();
  }
  ui.cleanup(() => {
    if (reader === ui) reader = undefined;
    stop();
  });
  ui.note.textContent = "正在准备朗读…";
  const retry = () => playTrack(kind, lines, allowOnline, highlights);
  const failed = (e: unknown) => {
    stop();
    ui.problem(e, retry);
  };
  const blocked = () => {
    paused = true;
    toggle.textContent = "开始播放";
    ui.note.textContent = "浏览器需要点击后播放";
  };
  const interrupted = () => {
    paused = true;
    toggle.textContent = "继续";
    ui.note.textContent = "已暂停，点「继续」从这一句接着读";
  };
  const play = (player: ClipPlayer) =>
    void player.play().catch((e) => {
      if (audio !== player || !ui.active() || paused) return;
      if (e.name === "NotAllowedError") blocked();
      else failed(new Error("此页无法播放语音"));
    });
  const toggle = ui.button("暂停", () => {
    paused = !paused;
    toggle.textContent = paused ? "继续" : "暂停";
    if (speech) return paused ? speech.pause() : speech.resume();
    if (paused) audio?.pause();
    else if (audio) play(audio);
  }, true);
  ui.button("停止", ui.close);
  void (async () => {
    const options = await readingVoice(allowOnline);
    if (!ui.active()) return;
    const prev = ui.button("上一句", () => seek(pos - 1, SKIP_DELAY));
    const next = ui.button("下一句", () => seek(pos + 1, SKIP_DELAY));
    if (lines.length === 1) { prev.remove(); next.remove(); }
    else ui.actions.prepend(prev, toggle, next);
    let follow = true;
    if (highlights && lines.length > 1) {
      const button = ui.button("跟随滚动", () => {
        follow = !follow;
        button.ariaPressed = String(follow);
        if (follow) highlights.show(pos, true);
      });
      button.ariaPressed = "true";
      button.ariaLabel = "跟随滚动";
    }
    function progress(index: number) {
      pos = index;
      ui.meter.value = pos / lines.length;
      if (pos === lines.length) {
        stop();
        ui.note.textContent = "朗读完成";
        ui.actions.replaceChildren();
        ui.button("再听一次", retry, true);
        return;
      }
      prev.disabled = pos === 0;
      next.disabled = pos === lines.length - 1;
      ui.body.textContent = lines[pos];
      ui.note.textContent = `${pos + 1} / ${lines.length}　${options.label} · ${options.rate} ×`;
    }
    const seek = (index: number, delay = 0) => {
      if (!ui.active() || index < 0 || index > lines.length) return;
      release();
      if (index === lines.length) return progress(index);
      if (options.mode === "browser") {
        speech?.stop();
        speech = browserSpeech(lines, options.rate, {
          progress(i) { progress(i); highlights?.show(i, follow); },
          boundary: highlights?.boundary,
          ended: () => progress(lines.length),
          failed: message => failed(new Error(message)),
          blocked,
          interrupted,
        }, index, options.offlineOnly);
        if (paused) {
          progress(index);
          highlights?.show(index, follow);
        } else speech.play();
        return;
      }
      progress(index);
      highlights?.clear();
      const request = revision;
      const load = () => void options.speak(lines[index]).then(clip => {
        if (request !== revision || !ui.active()) return;
        const player = audio = clipPlayer(clip, options.playbackRate);
        player.onplaying = () => { if (audio === player) highlights?.show(index, follow); };
        player.onended = () => seek(index + 1);
        if (paused) highlights?.show(index, follow);
        else play(player);
      }).catch(error => { if (request === revision) failed(error); });
      if (delay) waiting = window.setTimeout(load, delay);
      else load();
    };
    seek(0);
  })().catch(failed);
}

interface WasmModelListReply {
  ok?: boolean;
  models?: Array<{ id: string; installed: boolean }>;
}

interface WasmMediaProgressReply {
  ok?: boolean;
  jobId?: string;
  done?: boolean;
  stage?: string;
  progress?: number;
  message?: string;
  segments?: CaptionCue[];
  error?: string;
  model?: string;
}

function pickInstalledWasm(
  models: Array<{ id: string; installed: boolean }> | undefined,
  preferred?: string,
): string | null {
  if (!Array.isArray(models)) return null;
  if (preferred) {
    const exact = models.find((m) => m.id === preferred && m.installed);
    if (exact) return exact.id;
  }
  return models.find((m) => m.installed)?.id ?? null;
}

async function runWasmWebMedia(
  ui: ReturnType<typeof panel>,
  mediaUrl: string,
  modelId: string,
  apply: (rows: CaptionCue[]) => void,
  jobState: { stopped: boolean; cancelFn: (() => Promise<void>) | null },
): Promise<void> {
  ui.note.textContent = "正在启动浏览器离线转写（TinyASR）…";
  ui.meter.value = 0.02;
  const started = await sendBgMessage<WasmMediaProgressReply>({
    type: "SIP_WASM_VOICE",
    action: "media-start",
    data: { mediaUrl, model: modelId },
  });
  if (!started?.ok || !started.jobId) {
    throw new Error(started?.error || "未能启动浏览器离线转写");
  }
  const jobId = started.jobId;
  jobState.cancelFn = async () => {
    await sendBgMessage({ type: "SIP_WASM_VOICE", action: "media-stop", data: { jobId } }).catch(() => {});
  };
  if (!ui.active() || jobState.stopped) {
    await jobState.cancelFn();
    return;
  }
  while (ui.active() && !jobState.stopped) {
    const status = await sendBgMessage<WasmMediaProgressReply>({
      type: "SIP_WASM_VOICE",
      action: "media-progress",
      data: { jobId },
    });
    if (!ui.active() || jobState.stopped) return;
    if (!status?.ok) throw new Error(status?.error || "离线转写任务异常中断");
    if (status.message) ui.note.textContent = status.message;
    if (typeof status.progress === "number" && Number.isFinite(status.progress)) {
      ui.meter.value = Math.max(0, Math.min(1, status.progress));
    }
    if (status.done) {
      jobState.stopped = true;
      jobState.cancelFn = null;
      if (status.stage !== "done" || !status.segments?.length) {
        throw new Error(status.error || status.message || "未识别到语音内容");
      }
      ui.result(status.segments, document.title, document.querySelector<HTMLMediaElement>("video,audio"));
      apply(status.segments);
      return;
    }
    await new Promise((r) => setTimeout(r, 600));
  }
}

async function runCloudWebMedia(
  ui: ReturnType<typeof panel>,
  media: MediaProbeResult,
  apply: (rows: CaptionCue[]) => void,
  jobState: { stopped: boolean },
): Promise<void> {
  ui.note.textContent = "正在云端转写网页音频…";
  ui.meter.removeAttribute("value");
  const res = await sendBgMessage<{ ok?: boolean; cues?: CaptionCue[]; error?: string }>({
    type: "SIP_CLOUD_ASR_TRANSCRIBE",
    mediaUrl: media.mediaUrl,
    language: "auto",
    contextMeta: { title: media.title, author: media.author, description: media.description },
  });
  if (!ui.active() || jobState.stopped) return;
  jobState.stopped = true;
  if (!res?.ok || !res.cues?.length) {
    throw new Error(res?.error || "云端转写失败，请检查 ASR Key 或连接 Sip");
  }
  ui.result(res.cues, document.title, document.querySelector<HTMLMediaElement>("video,audio"));
  apply(res.cues);
}

let media: ReturnType<typeof panel> | undefined;
export function transcribePage(apply: (rows: CaptionCue[]) => void, replace = false) {
  if (media?.active()) return;
  const ui = (media = panel("视频转字幕"));
  const url = location.href;
  const run = { ticket: ticket(), episodeId: "" };
  const jobState: { stopped: boolean; cancelFn: (() => Promise<void>) | null } = {
    stopped: false,
    cancelFn: null,
  };
  const stop = () => {
    if (jobState.stopped) return;
    jobState.stopped = true;
    if (jobState.cancelFn) {
      const fn = jobState.cancelFn;
      jobState.cancelFn = null;
      void fn();
      return;
    }
    if (run.episodeId) void voice("stop", run).catch(() => {});
  };
  ui.cleanup(stop);
  ui.note.textContent = "正在读取视频链接…";
  const cancel = ui.button("取消", () => {
    if (jobState.cancelFn && !jobState.stopped) {
      cancel.disabled = true;
      jobState.stopped = true;
      const fn = jobState.cancelFn;
      jobState.cancelFn = null;
      ui.note.textContent = "正在停止识别…";
      void fn().finally(() => ui.close());
      return;
    }
    if (!run.episodeId || jobState.stopped) return ui.close();
    cancel.disabled = true;
    ui.note.textContent = "正在停止识别…";
    void voice<JobReply>("stop", run)
      .then(() => {
        jobState.stopped = true;
        ui.close();
      })
      .catch((e) => {
        cancel.disabled = false;
        ui.note.textContent = e instanceof Error ? e.message : "请到 Sip 查看任务";
      });
  });
  const retry = () => {
    ui.close();
    transcribePage(apply);
  };
  const runDesktop = async (model: string) => {
    if (!ui.active() || jobState.stopped) return;
    const start = await voice<JobReply>("start", { url, model, ticket: run.ticket, replace });
    if (start.existing) {
      ui.note.textContent = "Sip 里已有字幕，重新识别将更新原字幕。";
      ui.meter.hidden = true;
      ui.button(
        "重新识别",
        () => {
          ui.close();
          transcribePage(apply, true);
        },
        true,
      );
      return;
    }
    if (!start.episodeId || !start.transcribing) throw new Error("识别任务未启动");
    run.episodeId = start.episodeId;
    if (!ui.active() || jobState.stopped) {
      await voice("stop", run);
      return;
    }
    while (ui.active() && !jobState.stopped) {
      const status = await voice<JobReply>("progress", run);
      if (!ui.active() || jobState.stopped) return;
      ui.note.textContent = status.message || "正在转写…";
      ui.meter.value = status.progress ?? 0;
      if (status.done) {
        jobState.stopped = true;
        if (status.stage !== "done" || !status.segments?.length)
          throw new Error(status.message || "未生成字幕");
        ui.result(status.segments, document.title, document.querySelector<HTMLMediaElement>("video,audio"));
        apply(status.segments);
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  };
  void (async () => {
    const settings = await loadSettings().catch(() => null);
    if (!ui.active() || jobState.stopped) return;
    const asrDefault = (settings?.asrDefault ?? "").trim();
    const probed = probePageMedia(document, location.href);
    const directUrl = probed?.mediaUrl;

    if (asrDefault.startsWith("wasm:")) {
      if (directUrl) {
        const list = await sendBgMessage<WasmModelListReply>({ type: "SIP_WASM_VOICE", action: "models" }).catch(() => null);
        const modelId = pickInstalledWasm(list?.models, asrDefault.slice(5) || settings?.wasmAsrModel);
        if (!modelId) throw new Error("请先在扩展「视频字幕与语音」下载浏览器离线 TinyASR 模型");
        await runWasmWebMedia(ui, directUrl, modelId, apply, jobState);
        return;
      }
      try {
        const { model } = await voiceOptions("asr");
        await runDesktop(model);
        return;
      } catch {
        throw new Error("当前视频为加密流，浏览器离线 TinyASR 无法直接读取。请连接 Sip 桌面端转写，或下载音视频后在「本地文件转字幕」离线识别。");
      }
    }

    if (asrDefault.startsWith("cloud:")) {
      if (directUrl && probed) {
        await runCloudWebMedia(ui, probed, apply, jobState);
        return;
      }
      try {
        const { model } = await voiceOptions("asr");
        await runDesktop(model);
        return;
      } catch {
        throw new Error("当前视频为加密流，需连接 Sip 桌面端转写。");
      }
    }

    let desktopModel: string | null = null;
    let desktopError: unknown = null;
    try {
      const opts = await voiceOptions("asr");
      desktopModel = opts.model;
    } catch (err) {
      desktopError = err;
    }
    if (!ui.active() || jobState.stopped) return;

    if (desktopModel) {
      await runDesktop(desktopModel);
      return;
    }

    if (directUrl && probed) {
      const wasmList = await sendBgMessage<WasmModelListReply>({ type: "SIP_WASM_VOICE", action: "models" }).catch(() => null);
      const fallbackWasm = pickInstalledWasm(wasmList?.models, settings?.wasmAsrModel);
      if (fallbackWasm) {
        await runWasmWebMedia(ui, directUrl, fallbackWasm, apply, jobState);
        return;
      }
      const cloudCfg = await sendBgMessage<{ profiles?: Array<{ hasApiKey?: boolean }> }>({
        type: "SIP_CLOUD_ASR_CONFIG_GET",
      }).catch(() => null);
      if (cloudCfg?.profiles?.some((p) => p.hasApiKey)) {
        await runCloudWebMedia(ui, probed, apply, jobState);
        return;
      }
      throw new Error("未连接本机 Sip。可在扩展「视频字幕与语音」下载 32–36 MB 浏览器离线 TinyASR 模型免费转写，或配置云端 ASR Key。");
    }

    throw desktopError instanceof Error ? desktopError : new Error("请先更新并连接本机 Sip");
  })().catch((e) => {
    if (!jobState.stopped) ui.problem(e, retry);
  });
}

export interface FilePageWasmBackend {
  listModels: () => Promise<Array<{ id: string; installed: boolean }>>;
  recognize: (
    pcm: Float32Array,
    modelId: string,
    opts?: { onProgress?: (fraction: number, cueCount: number) => void; signal?: AbortSignal },
  ) => Promise<CaptionCue[]>;
  decode?: (file: Blob) => Promise<Float32Array>;
}

export function filePage(wasm?: FilePageWasmBackend) {
  document.title = "本地文件转字幕 · Sip";
  document.body.style.width = "auto";
  const ui = panel("本地音视频转字幕", true);
  ui.meter.hidden = true;
  ui.note.textContent = "选择浏览器可解码的音视频，可用本机 Sip 或浏览器离线 TinyASR 生成字幕，不写入书库。";
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "audio/*,video/*";
  ui.actions.before(input);
  let epoch = 0;
  let activeAbort: AbortController | null = null;
  const run = async () => {
    const file = input.files?.[0];
    if (!file) return;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    const turn = ++epoch;
    const active = () => turn === epoch && ui.active();
    const controller = new AbortController();
    activeAbort = controller;
    ui.meter.hidden = false;
    ui.meter.value = 0;
    ui.actions.replaceChildren();
    ui.body.replaceChildren();
    ui.button("取消", () => {
      epoch++;
      controller.abort();
      if (activeAbort === controller) activeAbort = null;
      ui.meter.hidden = true;
      ui.note.textContent = "已取消";
      ui.actions.replaceChildren();
      ui.button("重试", run);
    });
    ui.note.textContent = "正在解码 " + file.name;
    try {
      if (file.size > 256 * 1024 * 1024) throw new Error("超过 256 MB 的文件请在 Sip 桌面端打开");
      const settings = await loadSettings().catch(() => null);
      const asrDefault = (settings?.asrDefault ?? "").trim();

      let mode: "desktop" | "wasm" = "desktop";
      let model = "";
      if (asrDefault.startsWith("wasm:")) {
        if (!wasm) throw new Error("当前页面未加载浏览器离线识别引擎");
        const models = await wasm.listModels().catch(() => []);
        const chosen = pickInstalledWasm(models, asrDefault.slice(5) || settings?.wasmAsrModel);
        if (!chosen) throw new Error("请先在扩展「视频字幕与语音」下载浏览器离线 TinyASR 模型");
        mode = "wasm";
        model = chosen;
      } else {
        try {
          const opts = await voiceOptions("asr");
          model = opts.model;
          mode = "desktop";
        } catch (desktopErr) {
          if (wasm) {
            const models = await wasm.listModels().catch(() => []);
            const fallback = pickInstalledWasm(models, settings?.wasmAsrModel);
            if (fallback) {
              mode = "wasm";
              model = fallback;
            } else {
              throw desktopErr;
            }
          } else {
            throw desktopErr;
          }
        }
      }
      if (!active()) return;
      const audio = mode === "wasm" && wasm?.decode ? await wasm.decode(file) : await decode(file);
      if (!active()) return;
      const rows =
        mode === "wasm" && wasm
          ? await wasm.recognize(audio, model, {
              signal: controller.signal,
              onProgress: (p, cueCount) => {
                if (!active()) return;
                ui.meter.value = p;
                const countSuffix = cueCount > 0 ? `（已出 ${cueCount} 句）` : "";
                ui.note.textContent = `浏览器离线识别 · ${Math.round(100 * p)}%${countSuffix}`;
              },
            })
          : await recognize(audio, model, active, (p) => {
              ui.meter.value = p;
              ui.note.textContent = "本机识别 · " + Math.round(100 * p) + "%";
            });
      if (active()) {
        if (!rows.length) throw new Error("未识别到语音内容，可切换中/英文 TinyASR 模型后重试");
        ui.result(rows, file.name.replace(/\.[^.]+$/, ""));
      }
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") return;
      if (active()) ui.problem(e, run);
    } finally {
      if (activeAbort === controller) activeAbort = null;
    }
  };
  input.onchange = run;
}
