import assert from "node:assert/strict";
import test from "node:test";
import { resolveWebMediaAsrRoute } from "../src/lib/webMediaAsrRouter.ts";
import {
  MAX_WASM_MEDIA_BYTES,
  decodeArrayBufferTo16kMono,
  resampleTo16kMono,
} from "../src/lib/wasmMediaTranscriber.ts";

test("resolveWebMediaAsrRoute handles explicit wasm preference", () => {
  assert.deepEqual(
    resolveWebMediaAsrRoute({
      asrDefault: "wasm:tinyasr-en",
      connected: true,
      installedWasmModels: ["tinyasr-zh", "tinyasr-en"],
      hasCloudKey: true,
      hasDirectMediaUrl: true,
    }),
    { engine: "wasm", modelId: "tinyasr-en" },
  );

  // Falls back to another installed WASM model if preferred one is missing
  assert.deepEqual(
    resolveWebMediaAsrRoute({
      asrDefault: "wasm:tinyasr-en",
      connected: false,
      installedWasmModels: ["tinyasr-zh"],
      hasCloudKey: true,
      hasDirectMediaUrl: true,
    }),
    { engine: "wasm", modelId: "tinyasr-zh" },
  );

  // Missing all WASM models reports unavailable instead of silently uploading to cloud
  const missing = resolveWebMediaAsrRoute({
    asrDefault: "wasm:tinyasr-zh",
    connected: false,
    installedWasmModels: [],
    hasCloudKey: true,
    hasDirectMediaUrl: true,
  });
  assert.equal(missing.engine, "unavailable");
  if (missing.engine === "unavailable") {
    assert.match(missing.reason, /TinyASR/);
  }

  // Protected stream routes to desktop when connected, else unavailable
  assert.deepEqual(
    resolveWebMediaAsrRoute({
      asrDefault: "wasm:tinyasr-zh",
      connected: true,
      installedWasmModels: ["tinyasr-zh"],
      hasCloudKey: false,
      hasDirectMediaUrl: false,
    }),
    { engine: "desktop" },
  );
  const enc = resolveWebMediaAsrRoute({
    asrDefault: "wasm:tinyasr-zh",
    connected: false,
    installedWasmModels: ["tinyasr-zh"],
    hasCloudKey: false,
    hasDirectMediaUrl: false,
  });
  assert.equal(enc.engine, "unavailable");
  if (enc.engine === "unavailable") {
    assert.match(enc.reason, /加密流/);
  }
});

test("resolveWebMediaAsrRoute respects explicit cloud preference", () => {
  assert.deepEqual(
    resolveWebMediaAsrRoute({
      asrDefault: "cloud:sf-1",
      connected: true,
      installedWasmModels: ["tinyasr-zh"],
      hasCloudKey: false,
      hasDirectMediaUrl: true,
    }),
    { engine: "cloud", profileId: "sf-1" },
  );

  assert.deepEqual(
    resolveWebMediaAsrRoute({
      asrDefault: "cloud:sf-1",
      connected: true,
      installedWasmModels: ["tinyasr-zh"],
      hasCloudKey: true,
      hasDirectMediaUrl: false,
    }),
    { engine: "desktop" },
  );

  const cloudEnc = resolveWebMediaAsrRoute({
    asrDefault: "cloud:sf-1",
    connected: false,
    installedWasmModels: ["tinyasr-zh"],
    hasCloudKey: true,
    hasDirectMediaUrl: false,
  });
  assert.equal(cloudEnc.engine, "unavailable");
});

test("resolveWebMediaAsrRoute handles default local:auto routing and fallbacks", () => {
  assert.deepEqual(
    resolveWebMediaAsrRoute({
      asrDefault: "local:auto",
      connected: true,
      installedWasmModels: ["tinyasr-zh"],
      hasCloudKey: true,
      hasDirectMediaUrl: true,
    }),
    { engine: "desktop" },
  );

  // Disconnected with direct URL prefers installed WASM (preferred model first)
  assert.deepEqual(
    resolveWebMediaAsrRoute({
      asrDefault: "local:auto",
      wasmAsrModel: "tinyasr-en",
      connected: false,
      installedWasmModels: ["tinyasr-zh", "tinyasr-en"],
      hasCloudKey: true,
      hasDirectMediaUrl: true,
    }),
    { engine: "wasm", modelId: "tinyasr-en" },
  );

  // Disconnected without WASM falls back to cloud when configured
  assert.deepEqual(
    resolveWebMediaAsrRoute({
      asrDefault: "local:auto",
      connected: false,
      installedWasmModels: [],
      hasCloudKey: true,
      hasDirectMediaUrl: true,
    }),
    { engine: "cloud" },
  );

  // Disconnected without WASM or cloud reports unavailable with guidance
  const none = resolveWebMediaAsrRoute({
    asrDefault: "",
    connected: false,
    installedWasmModels: [],
    hasCloudKey: false,
    hasDirectMediaUrl: true,
  });
  assert.equal(none.engine, "unavailable");
  if (none.engine === "unavailable") {
    assert.match(none.reason, /TinyASR/);
    assert.match(none.reason, /云端/);
  }

  // Disconnected without direct URL cannot use WASM or cloud
  assert.equal(
    resolveWebMediaAsrRoute({
      asrDefault: "local:auto",
      connected: false,
      installedWasmModels: ["tinyasr-zh"],
      hasCloudKey: true,
      hasDirectMediaUrl: false,
    }).engine,
    "unavailable",
  );
});

test("resampleTo16kMono mixes stereo and resamples accurately", () => {
  // 16k passthrough with stereo averaging
  const l16 = new Float32Array([0.2, 0.4, 0.6, 0.8]);
  const r16 = new Float32Array([0.6, 0.4, 0.2, 0.0]);
  const mono16 = resampleTo16kMono([l16, r16], 16_000);
  assert.equal(mono16.length, 4);
  for (const v of mono16) assert.ok(Math.abs(v - 0.4) < 1e-6);

  // 48k -> 16k linear downsample (ratio = 3)
  const src48 = new Float32Array(48);
  for (let i = 0; i < src48.length; i += 1) src48[i] = i / 48;
  const out48 = resampleTo16kMono([src48], 48_000);
  assert.equal(out48.length, 16);
  assert.ok(Math.abs(out48[0] - 0) < 1e-6);
  assert.ok(Math.abs(out48[5] - 15 / 48) < 1e-5);

  // 44.1k -> 16k (1 second)
  const src44 = new Float32Array(44_100).fill(0.25);
  const out44 = resampleTo16kMono([src44, src44], 44_100);
  assert.equal(out44.length, 16_000);
  assert.ok(Math.abs(out44[8000] - 0.25) < 1e-6);

  // Empty inputs
  assert.equal(resampleTo16kMono([], 16_000).length, 0);
  assert.equal(resampleTo16kMono([new Float32Array(0)], 48_000).length, 0);
});

test("MAX_WASM_MEDIA_BYTES is 128 MB and decode errors are friendly", async () => {
  assert.equal(MAX_WASM_MEDIA_BYTES, 128 * 1024 * 1024);
  const prev = (globalThis as Record<string, unknown>).OfflineAudioContext;
  (globalThis as Record<string, unknown>).OfflineAudioContext = class {
    async decodeAudioData() {
      throw new Error("corrupt");
    }
  };
  try {
    await assert.rejects(
      decodeArrayBufferTo16kMono(new ArrayBuffer(8)),
      /无法解码此网页音频格式/,
    );
  } finally {
    if (prev === undefined) {
      delete (globalThis as Record<string, unknown>).OfflineAudioContext;
    } else {
      (globalThis as Record<string, unknown>).OfflineAudioContext = prev;
    }
  }
});
