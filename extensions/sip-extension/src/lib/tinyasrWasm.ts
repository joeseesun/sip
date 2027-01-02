/**
 * [INPUT]: 扩展打包的 tinyasr.wasm (单线程 SIMD128)、Hugging Face / hf-mirror 按需下载的 .tzf.gz 与 silero_vad.onnx.gz。
 * [OUTPUT]: 提供浏览器端完全离线 TinyASR 模型管理（IndexedDB 缓存）、首端去静音修复与 16 kHz PCM 识别。
 * [POS]: Sip 扩展独立离线听写内核（不依赖桌面端与 SharedArrayBuffer），由 background.ts 经 SIP_WASM_VOICE 统一调度。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { CaptionCue } from "./types.ts";

export type WasmModelId = "tinyasr-zh" | "tinyasr-en";

export interface WasmModelSpec {
  id: WasmModelId;
  name: string;
  lang: string;
  sizeMb: number;
  remotePath: string;
  note: string;
}

export interface WasmModelStatus extends WasmModelSpec {
  installed: boolean;
  bytes: number;
}

export const WASM_MODELS: WasmModelSpec[] = [
  {
    id: "tinyasr-zh",
    name: "TinyASR 中文极速",
    lang: "zh-Hans",
    sizeMb: 36,
    remotePath: "models/zh.tzf.gz",
    note: "中英混读与日常口述兼顾，无需桌面端，缓存于浏览器",
  },
  {
    id: "tinyasr-en",
    name: "TinyASR 英文极速",
    lang: "en",
    sizeMb: 32,
    remotePath: "models/en-ru-uk.tzf.gz",
    note: "纯英文极速听写与跟读，无需桌面端，缓存于浏览器",
  },
];

const VAD_REMOTE_PATH = "models/silero_vad.onnx.gz";
const VAD_CACHE_KEY = "silero_vad.onnx";
const HF_REPO = "TelegramMessenger/TinyASR";
const MIRROR_HOSTS = ["hf-mirror.com", "huggingface.co"] as const;

const IDB_NAME = "sip-tinyasr-models";
const IDB_STORE = "files";
const IDB_VERSION = 1;

const SAMPLE_RATE = 16_000;
const CHUNK_SAMPLES = 80_000; // 5 s
const WIN_SAMPLES = SAMPLE_RATE / 100; // 10 ms
const LEAD_KEEP_SAMPLES = (SAMPLE_RATE * 12) / 100; // 120 ms
const ONSET_RMS = 0.008;
const ONSET_PEAK = 0.02;
const MIN_TZF_BYTES = 20 * 1_048_576;

export function isWasmModelId(value: string | undefined): value is WasmModelId {
  return value === "tinyasr-zh" || value === "tinyasr-en";
}

export function getWasmModelSpec(id: string): WasmModelSpec | undefined {
  return WASM_MODELS.find((m) => m.id === id);
}

/** 校验 .tzf 魔数（TZF1..TZF7）和最小文件体积。 */
export function looksLikeTzfBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MIN_TZF_BYTES) return false;
  if (bytes[0] !== 0x54 || bytes[1] !== 0x5a || bytes[2] !== 0x46) return false; // "TZF"
  return bytes[3] >= 0x31 && bytes[3] <= 0x37; // '1'..'7'
}

/**
 * 裁剪开头多余静音，保留最多 120 ms 前置缓冲，
 * 规避 TinyASR Transcription 分段模式 >=300 ms 开头静音吞首句问题。
 */
export function trimLeadingSilence(pcm: Float32Array): { audio: Float32Array; offsetSec: number } {
  if (pcm.length < WIN_SAMPLES) return { audio: pcm, offsetSec: 0 };
  let onset = -1;
  for (let start = 0; start < pcm.length; start += WIN_SAMPLES) {
    const end = Math.min(pcm.length, start + WIN_SAMPLES);
    let sumSq = 0;
    let peak = 0;
    for (let i = start; i < end; i += 1) {
      const s = pcm[i];
      const a = Math.abs(s);
      if (a > peak) peak = a;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / (end - start));
    if (rms >= ONSET_RMS || peak >= ONSET_PEAK) {
      onset = start;
      break;
    }
  }
  if (onset < 0) return { audio: pcm, offsetSec: 0 };
  const cut = Math.max(0, onset - LEAD_KEEP_SAMPLES);
  return {
    audio: cut > 0 ? pcm.subarray(cut) : pcm,
    offsetSec: cut / SAMPLE_RATE,
  };
}

interface RawWord {
  text: string;
  start: number;
  end: number;
  join?: boolean;
}

export function wordsToCues(words: RawWord[], offsetSec: number): CaptionCue[] {
  if (!words.length) return [];
  let text = "";
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (!w?.text) continue;
    const shouldJoin = w.join === true;
    if (i > 0 && !shouldJoin && text.length > 0 && !text.endsWith("\n")) {
      text += " ";
    }
    text += w.text;
  }
  const clean = text.trim();
  if (!clean) return [];
  const start = Math.max(0, (words[0]?.start ?? 0) + offsetSec);
  const end = Math.max(start, (words[words.length - 1]?.end ?? start) + offsetSec);
  return [{ start, end, text: clean }];
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("无法打开浏览器模型存储"));
  });
}

async function idbGet(key: string): Promise<ArrayBuffer | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readonly");
    const req = tx.objectStore(IDB_STORE).get(key);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as ArrayBuffer | undefined) ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error ?? new Error("读取缓存失败"));
    };
  });
}

async function idbPut(key: string, data: ArrayBuffer): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(data, key);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("写入浏览器缓存失败"));
    };
  });
}

async function idbDelete(key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).delete(key);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("删除缓存失败"));
    };
  });
}

async function idbSize(key: string): Promise<number> {
  const buf = await idbGet(key);
  return buf ? buf.byteLength : 0;
}

async function downloadAndGunzip(
  remotePath: string,
  onProgress?: (fraction: number) => void,
): Promise<Uint8Array> {
  let lastErr: unknown = new Error("下载失败");
  for (const host of MIRROR_HOSTS) {
    const url = `https://${host}/${HF_REPO}/resolve/main/${remotePath}`;
    try {
      const res = await fetch(url);
      if (!res.ok || !res.body) {
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      const total = Number(res.headers.get("content-length") || 0);
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          if (onProgress && total > 0) {
            onProgress(Math.min(0.92, received / total));
          }
        }
      }
      const gzBlob = new Blob(chunks as BlobPart[]);
      if (typeof DecompressionStream !== "function") {
        throw new Error("当前浏览器不支持 gzip 流式解压");
      }
      const ds = new DecompressionStream("gzip");
      const decompressed = await new Response(gzBlob.stream().pipeThrough(ds)).arrayBuffer();
      if (onProgress) onProgress(1);
      return new Uint8Array(decompressed);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("下载离线语音模型失败");
}

export async function listWasmModels(): Promise<WasmModelStatus[]> {
  const out: WasmModelStatus[] = [];
  for (const spec of WASM_MODELS) {
    const bytes = await idbSize(spec.id).catch(() => 0);
    out.push({ ...spec, installed: bytes >= MIN_TZF_BYTES, bytes });
  }
  return out;
}

export async function hasInstalledWasmModel(preferred?: string): Promise<WasmModelId | null> {
  const list = await listWasmModels();
  if (preferred && isWasmModelId(preferred)) {
    const match = list.find((m) => m.id === preferred && m.installed);
    if (match) return match.id;
  }
  return list.find((m) => m.installed)?.id ?? null;
}

export async function installWasmModel(
  id: WasmModelId,
  onProgress?: (fraction: number, message: string) => void,
): Promise<void> {
  const spec = getWasmModelSpec(id);
  if (!spec) throw new Error("未知离线模型");

  const existingVad = await idbSize(VAD_CACHE_KEY).catch(() => 0);
  if (existingVad < 1_000_000) {
    onProgress?.(0.02, "正在准备语音活动检测组件…");
    const vadBytes = await downloadAndGunzip(VAD_REMOTE_PATH);
    await idbPut(VAD_CACHE_KEY, vadBytes.buffer.slice(vadBytes.byteOffset, vadBytes.byteOffset + vadBytes.byteLength) as ArrayBuffer);
  }

  onProgress?.(0.05, `正在下载 ${spec.name}（约 ${spec.sizeMb} MB）…`);
  const bytes = await downloadAndGunzip(spec.remotePath, (f) => {
    onProgress?.(0.05 + f * 0.9, `正在下载 ${spec.name}… ${Math.round(f * 100)}%`);
  });
  if (!looksLikeTzfBytes(bytes)) {
    throw new Error("模型文件校验失败，请重试");
  }
  await idbPut(id, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  onProgress?.(1, `${spec.name} 已就绪`);
}

let wasmLock: Promise<void> = Promise.resolve();

function withWasmLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = wasmLock.then(fn, fn);
  wasmLock = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function freeLoadedModelLocked(id?: WasmModelId): void {
  if (!loadedModelPtr || !wasmExports) return;
  if (id && loadedModelId !== id) return;
  wasmExports.tinyasr_free(loadedModelPtr);
  loadedModelPtr = 0;
  loadedModelId = null;
}

/** 仅释放内存中的模型指针，不删除 IndexedDB 缓存。 */
export function unloadWasmModel(id?: WasmModelId): Promise<void> {
  return withWasmLock(async () => {
    freeLoadedModelLocked(id);
  });
}

export function removeWasmModel(id: WasmModelId): Promise<void> {
  return withWasmLock(async () => {
    await idbDelete(id);
    freeLoadedModelLocked(id);
  });
}

interface TinyAsrExports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(n: number): number;
  tinyasr_dealloc(ptr: number, n: number): void;
  tinyasr_load(asrPtr: number, asrLen: number, vadPtr: number, vadLen: number, errPtr: number, errLen: number): number;
  tinyasr_free(modelPtr: number): void;
  tinyasr_file_new(modelPtr: number, langPtr: number, beam: number, errPtr: number, errLen: number): number;
  tinyasr_file_push(filePtr: number, pcmPtr: number, nSamples: number): void;
  tinyasr_file_finish(filePtr: number): void;
  tinyasr_file_next(filePtr: number): number;
  tinyasr_file_free(filePtr: number): void;
}

let wasmExports: TinyAsrExports | null = null;
let loadedModelId: WasmModelId | null = null;
let loadedModelPtr = 0;
let wasmInitPromise: Promise<TinyAsrExports> | null = null;

function extUrl(path: string): string {
  const g = globalThis as {
    browser?: { runtime?: { getURL?: (p: string) => string } };
    chrome?: { runtime?: { getURL?: (p: string) => string } };
  };
  const fn = g.browser?.runtime?.getURL ?? g.chrome?.runtime?.getURL;
  if (typeof fn !== "function") throw new Error("无法定位扩展资源");
  return fn(path);
}

async function ensureWasm(): Promise<TinyAsrExports> {
  if (wasmExports) return wasmExports;
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      const res = await fetch(extUrl("tinyasr.wasm"));
      if (!res.ok) throw new Error("加载 tinyasr.wasm 失败");
      const bytes = await res.arrayBuffer();
      const mod = await WebAssembly.instantiate(bytes, {
        env: { now: () => performance.now() / 1000 },
      });
      wasmExports = mod.instance.exports as unknown as TinyAsrExports;
      return wasmExports;
    })().catch((err) => {
      wasmInitPromise = null;
      throw err;
    });
  }
  return wasmInitPromise;
}

function readCString(mem: WebAssembly.Memory, ptr: number): string {
  if (!ptr) return "";
  const u8 = new Uint8Array(mem.buffer, ptr);
  let end = 0;
  while (end < u8.length && u8[end] !== 0) end += 1;
  return new TextDecoder().decode(u8.subarray(0, end));
}

function withBytes<T>(x: TinyAsrExports, bytes: Uint8Array, fn: (ptr: number) => T): T {
  const ptr = x.tinyasr_alloc(bytes.byteLength);
  try {
    new Uint8Array(x.memory.buffer, ptr, bytes.byteLength).set(bytes);
    return fn(ptr);
  } finally {
    x.tinyasr_dealloc(ptr, bytes.byteLength);
  }
}

function withCString<T>(x: TinyAsrExports, str: string, fn: (ptr: number) => T): T {
  const encoded = new TextEncoder().encode(str + "\0");
  return withBytes(x, encoded, fn);
}

function withPcm<T>(x: TinyAsrExports, pcm: Float32Array, fn: (ptr: number) => T): T {
  const byteLen = pcm.length * 4;
  const ptr = x.tinyasr_alloc(byteLen);
  try {
    new Float32Array(x.memory.buffer, ptr, pcm.length).set(pcm);
    return fn(ptr);
  } finally {
    x.tinyasr_dealloc(ptr, byteLen);
  }
}

async function ensureModelLoaded(id: WasmModelId): Promise<{ x: TinyAsrExports; modelPtr: number; lang: string }> {
  const spec = getWasmModelSpec(id);
  if (!spec) throw new Error("未知离线模型");
  const x = await ensureWasm();
  if (loadedModelId === id && loadedModelPtr) {
    return { x, modelPtr: loadedModelPtr, lang: spec.lang };
  }
  const [asrBuf, vadBuf] = await Promise.all([idbGet(id), idbGet(VAD_CACHE_KEY)]);
  if (!asrBuf || asrBuf.byteLength < MIN_TZF_BYTES) {
    throw new Error(`请先在扩展「视频字幕与语音」下载 ${spec.name}`);
  }
  if (!vadBuf || vadBuf.byteLength < 1_000_000) {
    throw new Error("缺少语音检测组件，请重新下载离线模型");
  }
  if (loadedModelPtr) {
    x.tinyasr_free(loadedModelPtr);
    loadedModelPtr = 0;
    loadedModelId = null;
  }
  const asrBytes = new Uint8Array(asrBuf);
  const vadBytes = new Uint8Array(vadBuf);
  const errPtr = x.tinyasr_alloc(256);
  try {
    const ptr = withBytes(x, asrBytes, (aPtr) =>
      withBytes(x, vadBytes, (vPtr) =>
        x.tinyasr_load(aPtr, asrBytes.byteLength, vPtr, vadBytes.byteLength, errPtr, 256),
      ),
    );
    if (!ptr) {
      const reason = readCString(x.memory, errPtr) || "模型加载失败";
      throw new Error(reason);
    }
    loadedModelPtr = ptr;
    loadedModelId = id;
    return { x, modelPtr: ptr, lang: spec.lang };
  } finally {
    x.tinyasr_dealloc(errPtr, 256);
  }
}

export interface WasmRecognizeOptions {
  onProgress?: (fraction: number, cueCount: number) => void;
  signal?: AbortSignal;
}

function createAbortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("已取消离线识别", "AbortError");
  }
  const err = new Error("已取消离线识别");
  err.name = "AbortError";
  return err;
}

export function recognizeWithWasm(
  pcm: Float32Array,
  modelId: WasmModelId,
  options?: WasmRecognizeOptions,
): Promise<CaptionCue[]> {
  return withWasmLock(async () => {
    if (options?.signal?.aborted) throw createAbortError();
    if (pcm.length < 1600) {
      options?.onProgress?.(1, 0);
      return [];
    }
    const { x, modelPtr, lang } = await ensureModelLoaded(modelId);
    if (options?.signal?.aborted) throw createAbortError();
    const { audio, offsetSec } = trimLeadingSilence(pcm);
    const errPtr = x.tinyasr_alloc(256);
    let filePtr = 0;
    try {
      filePtr = withCString(x, lang, (lPtr) => x.tinyasr_file_new(modelPtr, lPtr, 4, errPtr, 256));
      if (!filePtr) {
        throw new Error(readCString(x.memory, errPtr) || "初始化离线识别失败");
      }
      const cues: CaptionCue[] = [];
      const drain = () => {
        for (;;) {
          const resPtr = x.tinyasr_file_next(filePtr);
          if (!resPtr) break;
          const raw = readCString(x.memory, resPtr);
          if (!raw) continue;
          const words = JSON.parse(raw) as RawWord[];
          cues.push(...wordsToCues(words, offsetSec));
        }
      };
      const yieldBetweenChunks = audio.length > CHUNK_SAMPLES;
      for (let off = 0; off < audio.length; off += CHUNK_SAMPLES) {
        if (options?.signal?.aborted) throw createAbortError();
        const chunk = audio.subarray(off, Math.min(off + CHUNK_SAMPLES, audio.length));
        withPcm(x, chunk, (pPtr) => x.tinyasr_file_push(filePtr, pPtr, chunk.length));
        drain();
        options?.onProgress?.(Math.min(0.99, (off + chunk.length) / audio.length), cues.length);
        if (yieldBetweenChunks && off + chunk.length < audio.length) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
      if (options?.signal?.aborted) throw createAbortError();
      x.tinyasr_file_finish(filePtr);
      drain();
      options?.onProgress?.(1, cues.length);
      return cues;
    } finally {
      if (filePtr) x.tinyasr_file_free(filePtr);
      x.tinyasr_dealloc(errPtr, 256);
    }
  });
}
