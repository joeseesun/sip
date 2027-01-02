/**
 * [INPUT]: 用户 ASR 默认偏好、本机连接状态、已安装的浏览器离线 TinyASR 模型列表、云端 Key 与直链媒体状态。
 * [OUTPUT]: 纯函数计算网页音视频转写应走 TinyASR WASM、云端 ASR、Sip 桌面端或给出不可用提示。
 * [POS]: 零 DOM 依赖，供 background.ts、popup/main.ts、voicePanel.ts 与单元测试共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { WasmModelId } from "./tinyasrWasm.ts";

export type WebMediaAsrRoute =
  | { engine: "wasm"; modelId: WasmModelId }
  | { engine: "cloud"; profileId?: string }
  | { engine: "desktop" }
  | { engine: "unavailable"; reason: string };

export interface WebMediaAsrRouteInput {
  asrDefault?: string;
  wasmAsrModel?: string;
  connected: boolean;
  installedWasmModels: WasmModelId[];
  hasCloudKey: boolean;
  hasDirectMediaUrl: boolean;
}

export function resolveWebMediaAsrRoute(input: WebMediaAsrRouteInput): WebMediaAsrRoute {
  const def = (input.asrDefault ?? "").trim();
  const pickWasm = (preferred?: string): WasmModelId | null => {
    if (preferred && (input.installedWasmModels as string[]).includes(preferred)) {
      return preferred as WasmModelId;
    }
    return input.installedWasmModels[0] ?? null;
  };

  if (def.startsWith("wasm:")) {
    if (!input.hasDirectMediaUrl) {
      if (input.connected) return { engine: "desktop" };
      return {
        engine: "unavailable",
        reason: "当前视频为加密流，浏览器离线 TinyASR 无法直接读取。请连接 Sip 桌面端转写，或下载音视频后在「本地文件转字幕」离线识别。",
      };
    }
    const modelId = pickWasm(def.slice(5) || input.wasmAsrModel);
    if (modelId) return { engine: "wasm", modelId };
    return {
      engine: "unavailable",
      reason: "请先在扩展「视频字幕与语音」下载浏览器离线 TinyASR 模型",
    };
  }

  if (def.startsWith("cloud:")) {
    if (input.hasDirectMediaUrl) {
      const profileId = def.slice(6).trim();
      return { engine: "cloud", ...(profileId ? { profileId } : {}) };
    }
    if (input.connected) return { engine: "desktop" };
    return {
      engine: "unavailable",
      reason: "当前视频为加密流，需连接 Sip 桌面端转写。",
    };
  }

  if (input.connected) return { engine: "desktop" };

  if (!input.hasDirectMediaUrl) {
    return {
      engine: "unavailable",
      reason: "请先连接本机 Sip 以转写当前视频流",
    };
  }

  const fallbackWasm = pickWasm(input.wasmAsrModel);
  if (fallbackWasm) return { engine: "wasm", modelId: fallbackWasm };

  if (input.hasCloudKey) return { engine: "cloud" };

  return {
    engine: "unavailable",
    reason: "未连接本机 Sip。可在扩展「视频字幕与语音」下载 32–36 MB 浏览器离线 TinyASR 模型免费转写，或配置云端 ASR Key。",
  };
}
