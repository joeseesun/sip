/**
 * [INPUT]: 公开网页音视频直链、已下载的 TinyASR 模型 ID、可选进度回调与 AbortSignal。
 * [OUTPUT]: 在带 Web Audio 的扩展上下文中下载、限流、解码、重采样到 16 kHz 单声道并调用 TinyASR WASM 生成字幕。
 * [POS]: 由 Chrome offscreen.html、Safari MV2 后台页与 popup.html?files 复用；禁止被内容脚本静态引入。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { recognizeWithWasm, type WasmModelId } from "./tinyasrWasm.ts";
import type { CaptionCue } from "./types.ts";

export const MAX_WASM_MEDIA_BYTES = 128 * 1024 * 1024;
const TARGET_SAMPLE_RATE = 16_000;

export interface WasmMediaProgress {
  stage: "downloading" | "decoding" | "transcribing";
  progress: number;
  message: string;
}

export interface WasmMediaResult {
  cues: CaptionCue[];
  model: WasmModelId;
  durationSec: number;
}

/**
 * 将任意声道数与采样率的 PCM 混音并线性重采样为 16 kHz 单声道。
 * 兼容 Safari WebKit 下 OfflineAudioContext.decodeAudioData 可能保留原始采样率的情况。
 */
export function resampleTo16kMono(channels: Float32Array[], sampleRate: number): Float32Array {
  if (!channels.length) return new Float32Array(0);
  const srcLen = channels[0].length;
  if (srcLen === 0) return new Float32Array(0);

  const mono = new Float32Array(srcLen);
  const chCount = channels.length;
  for (let ch = 0; ch < chCount; ch += 1) {
    const data = channels[ch];
    const n = Math.min(srcLen, data.length);
    for (let i = 0; i < n; i += 1) {
      mono[i] += data[i] / chCount;
    }
  }

  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate === TARGET_SAMPLE_RATE) {
    return mono;
  }

  const ratio = sampleRate / TARGET_SAMPLE_RATE;
  const dstLen = Math.max(1, Math.round(srcLen / ratio));
  const out = new Float32Array(dstLen);
  for (let i = 0; i < dstLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = mono[Math.min(idx, srcLen - 1)];
    const b = mono[Math.min(idx + 1, srcLen - 1)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export async function decodeArrayBufferTo16kMono(ab: ArrayBuffer): Promise<Float32Array> {
  let audio: AudioBuffer;
  try {
    const ctx = new OfflineAudioContext(1, 1, TARGET_SAMPLE_RATE);
    audio = await ctx.decodeAudioData(ab);
  } catch {
    throw new Error("无法解码此网页音频格式，请安装 Sip 桌面端转写");
  }
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < audio.numberOfChannels; ch += 1) {
    channels.push(audio.getChannelData(ch));
  }
  return resampleTo16kMono(channels, audio.sampleRate);
}

export async function transcribeMediaUrlWithWasm(opts: {
  mediaUrl: string;
  modelId: WasmModelId;
  onProgress?: (p: WasmMediaProgress) => void;
  signal?: AbortSignal;
}): Promise<WasmMediaResult> {
  const { mediaUrl, modelId, onProgress, signal } = opts;

  onProgress?.({ stage: "downloading", progress: 0.02, message: "正在读取网页音频…" });
  const res = await fetch(mediaUrl, { signal });
  if (!res.ok) {
    throw new Error(`读取网页音频失败（HTTP ${res.status}），受保护流请连接 Sip 桌面端`);
  }
  const contentType = (res.headers.get("content-type") ?? "").trim().toLowerCase();
  if (contentType.startsWith("text/html")) {
    throw new Error("此链接返回网页而非音频流，请连接 Sip 桌面端转写");
  }
  const declaredLen = Number(res.headers.get("content-length") ?? 0);
  if (declaredLen > MAX_WASM_MEDIA_BYTES) {
    throw new Error("音频超过 128 MB，请使用 Sip 桌面端转写");
  }

  let audioBuffer: ArrayBuffer;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        received += value.byteLength;
        if (received > MAX_WASM_MEDIA_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error("音频超过 128 MB，请使用 Sip 桌面端转写");
        }
        chunks.push(value);
        if (declaredLen > 0) {
          const frac = Math.min(1, received / declaredLen);
          onProgress?.({
            stage: "downloading",
            progress: 0.02 + frac * 0.23,
            message: `正在下载网页音频… ${Math.round(frac * 100)}%`,
          });
        } else {
          const mb = (received / 1_048_576).toFixed(1);
          onProgress?.({
            stage: "downloading",
            progress: 0.12,
            message: `正在下载网页音频… ${mb} MB`,
          });
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    audioBuffer = merged.buffer;
  } else {
    audioBuffer = await res.arrayBuffer();
    if (audioBuffer.byteLength > MAX_WASM_MEDIA_BYTES) {
      throw new Error("音频超过 128 MB，请使用 Sip 桌面端转写");
    }
  }

  if (signal?.aborted) {
    throw new DOMException("已取消离线转写", "AbortError");
  }

  onProgress?.({ stage: "decoding", progress: 0.28, message: "正在解码音频…" });
  const pcm = await decodeArrayBufferTo16kMono(audioBuffer);
  if (signal?.aborted) {
    throw new DOMException("已取消离线转写", "AbortError");
  }

  onProgress?.({ stage: "transcribing", progress: 0.3, message: "正在浏览器离线识别（TinyASR）…" });
  const cues = await recognizeWithWasm(pcm, modelId, {
    signal,
    onProgress: (fraction, cueCount) => {
      const pct = Math.round(fraction * 100);
      const countSuffix = cueCount > 0 ? `（已出 ${cueCount} 句）` : "";
      onProgress?.({
        stage: "transcribing",
        progress: 0.3 + fraction * 0.68,
        message: `浏览器离线识别 · ${pct}%${countSuffix}`,
      });
    },
  });

  if (cues.length === 0) {
    throw new Error("未识别到语音内容，可切换中/英文 TinyASR 模型后重试");
  }

  return {
    cues,
    model: modelId,
    durationSec: pcm.length / TARGET_SAMPLE_RATE,
  };
}
