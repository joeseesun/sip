/**
 * [INPUT]: 后台发来的 EDGE_SPEAK、WASM_MEDIA_START、WASM_MEDIA_STOP、WASM_MEDIA_UNLOAD 消息。
 * [OUTPUT]: 合成微软在线语音音频，或在离屏页面下载/解码/运行 TinyASR WASM 并节流回报进度与字幕。
 * [POS]: 离屏页面，由 offscreenHost.ts 按需单飞打开；严格校验仅接受本扩展后台消息。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { synthesizeEdge } from "../../lib/edgeTts.ts";
import { unloadWasmModel, type WasmModelId } from "../../lib/tinyasrWasm.ts";
import { transcribeMediaUrlWithWasm } from "../../lib/wasmMediaTranscriber.ts";

interface RuntimeApi {
  id: string;
  sendMessage(message: unknown): Promise<unknown> | void;
  onMessage: {
    addListener(
      listener: (
        message: Record<string, unknown>,
        sender: { id?: string; tab?: unknown },
        reply: (value: unknown) => void,
      ) => boolean,
    ): void;
  };
}

const { runtime } = (globalThis as unknown as { chrome: { runtime: RuntimeApi } }).chrome;

const activeJobs = new Map<string, AbortController>();

function emitMediaEvent(event: Record<string, unknown>): void {
  try {
    const res = runtime.sendMessage({ type: "WASM_MEDIA_EVENT", ...event });
    if (res && typeof (res as Promise<unknown>).catch === "function") {
      void (res as Promise<unknown>).catch(() => {});
    }
  } catch {
    // 后台暂不可达时忽略
  }
}

runtime.onMessage.addListener((message, sender, reply) => {
  // 只接受后台的请求。网页中的内容脚本带有 tab。
  if (sender.id !== runtime.id || sender.tab) return false;
  const type = message?.type;
  if (type === "EDGE_SPEAK") {
    synthesizeEdge(String(message.text ?? ""), String(message.voice ?? ""), Number(message.rate ?? 1))
      .then((clip) => reply({ clip }), (error: Error) => reply({ error: error.message }));
    return true;
  }
  if (type === "WASM_MEDIA_START") {
    const jobId = String(message.jobId ?? "").trim();
    const mediaUrl = String(message.mediaUrl ?? "").trim();
    const modelId = String(message.modelId ?? "").trim() as WasmModelId;
    if (!jobId || !mediaUrl || (modelId !== "tinyasr-zh" && modelId !== "tinyasr-en")) {
      reply({ ok: false, error: "离线转写参数无效" });
      return false;
    }
    const prev = activeJobs.get(jobId);
    if (prev) prev.abort();
    const controller = new AbortController();
    activeJobs.set(jobId, controller);
    reply({ ok: true });

    let lastSentAt = 0;
    let lastStage = "";
    void transcribeMediaUrlWithWasm({
      mediaUrl,
      modelId,
      signal: controller.signal,
      onProgress: (p) => {
        const now = Date.now();
        if (p.stage === lastStage && now - lastSentAt < 250 && p.progress < 0.99) return;
        lastStage = p.stage;
        lastSentAt = now;
        emitMediaEvent({
          jobId,
          done: false,
          stage: p.stage,
          progress: p.progress,
          message: p.message,
          model: modelId,
        });
      },
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        emitMediaEvent({
          jobId,
          done: true,
          stage: "done",
          progress: 1,
          message: "识别完成",
          segments: res.cues,
          model: res.model,
        });
      })
      .catch((err) => {
        if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) return;
        emitMediaEvent({
          jobId,
          done: true,
          stage: "error",
          progress: 0,
          message: "",
          error: err instanceof Error ? err.message : "浏览器离线识别失败",
          model: modelId,
        });
      })
      .finally(() => {
        if (activeJobs.get(jobId) === controller) {
          activeJobs.delete(jobId);
        }
      });
    return false;
  }
  if (type === "WASM_MEDIA_STOP") {
    const jobId = String(message.jobId ?? "").trim();
    const controller = activeJobs.get(jobId);
    if (controller) {
      controller.abort();
      activeJobs.delete(jobId);
    }
    reply({ ok: true });
    return false;
  }
  if (type === "WASM_MEDIA_UNLOAD") {
    const raw = String(message.model ?? "").trim();
    const modelId = raw === "tinyasr-zh" || raw === "tinyasr-en" ? raw : undefined;
    void unloadWasmModel(modelId).then(
      () => reply({ ok: true }),
      () => reply({ ok: false }),
    );
    return true;
  }
  return false;
});
