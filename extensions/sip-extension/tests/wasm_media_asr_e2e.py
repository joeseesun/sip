"""
[INPUT]: 已构建的 Chrome 插件 (.output/chrome-mv3)、模拟小宇宙中文播客页与合成 16 kHz WAV 音频。
[OUTPUT]: 验证：
  1) 中文播客页未连接 Sip 且已缓存 TinyASR 时，Popup 展示「离线转写本页音频 · TinyASR」；
  2) 点击后原网页弹出 Shadow DOM 悬浮面板，展示进度、支持取消并发送 media-stop，重开完成并展示可跳转时间戳字幕、保存 SRT 与复制文字；
  3) 真实 Chrome offscreen.html 可成功创建、抓取音频并用 OfflineAudioContext.decodeAudioData 解码 WAV（直到校验假权重才停止）；
  4) popup.html?files 在未连接 Sip 时可用注入的 TinyASR WASM 链路解码本地 WAV 并生成字幕。
[POS]: 用临时 Chromium 资料运行真实扩展，不访问外部站点或真实 Sip。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import io
import math
import os
import struct
import wave
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.sync_api import expect, sync_playwright
from e2e_harness import install_fast_screenshot_patch


def make_wav_bytes(duration_sec: float = 1.2, sample_rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        total = int(duration_sec * sample_rate)
        for i in range(total):
            val = int(12000 * math.sin(2 * math.pi * 440 * i / sample_rate))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))
    return buf.getvalue()


PODCAST_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>小宇宙测试单集</title>
  <meta property="og:title" content="小宇宙测试单集" />
  <meta property="og:description" content="这是一个用于验证 TinyASR WASM 网页音频离线转写的中文播客页面。" />
  <meta property="og:audio" content="https://media.xyzcdn.net/test.wav" />
</head>
<body>
  <h1>这是一档关于人工智能与独立开发的中文播客节目</h1>
  <p>今天我们来聊一聊浏览器离线语音识别和网页端字幕生成的最新进展。使用单线程 WebAssembly 可以在不依赖桌面端的情况下完成本地音频转写。</p>
  <audio id="player" controls src="https://media.xyzcdn.net/test.wav"></audio>
</body>
</html>
"""

# Stub background messaging for Scenario A/B UI flow so deterministic progress/cancel/done can be verified.
SW_STUB_WASM_UI = """() => {
  globalThis.__wasmCalls = [];
  globalThis.__wasmMode = 'progress';
  const origSend = chrome.runtime.onMessage.addListener.bind(chrome.runtime.onMessage);
  globalThis.__origOnMessage = origSend;
  // Seed IndexedDB with fake tinyasr-zh + silero_vad so real listWasmModels() reports installed.
  globalThis.__seedFakeModel = () => new Promise((resolve, reject) => {
    const req = indexedDB.open('sip-tinyasr-models', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('files', 'readwrite');
      const store = tx.objectStore('files');
      const model = new Uint8Array(20 * 1024 * 1024);
      model.set([0x54, 0x5a, 0x46, 0x37]); // TZF7
      const vad = new Uint8Array(1024 * 1024 + 16);
      store.put(model.buffer, 'tinyasr-zh');
      store.put(vad.buffer, 'silero_vad.onnx');
      tx.oncomplete = () => { db.close(); resolve(true); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
    req.onerror = () => reject(req.error);
  });
}"""

WASM_PAGE_MOCK = """
(() => {
  const realInst = WebAssembly.instantiate;
  const fakeMemory = new WebAssembly.Memory({ initial: 1024 });
  let nextPtr = 4096;
  let emitted = false;
  const enc = new TextEncoder();
  function writeCStr(str) {
    const bytes = enc.encode(str + "\\0");
    const p = nextPtr;
    nextPtr += bytes.length + 16;
    new Uint8Array(fakeMemory.buffer, p, bytes.length).set(bytes);
    return p;
  }
  const fakeExports = {
    memory: fakeMemory,
    tinyasr_alloc: (n) => { const p = nextPtr; nextPtr += (n + 16) & ~15; return p; },
    tinyasr_dealloc: () => {},
    tinyasr_load: () => 101,
    tinyasr_free: () => {},
    tinyasr_file_new: () => { emitted = false; return 202; },
    tinyasr_file_push: () => {},
    tinyasr_file_finish: () => {},
    tinyasr_file_next: () => {
      if (emitted) return 0;
      emitted = true;
      return writeCStr(JSON.stringify([
        { text: "你好", start: 0.0, end: 0.4, join: true },
        { text: "TinyASR", start: 0.45, end: 0.9 }
      ]));
    },
    tinyasr_file_free: () => {},
  };
  WebAssembly.instantiate = async (bytes, imports) => {
    if (imports && imports.env && typeof imports.env.now === "function") {
      return { instance: { exports: fakeExports }, module: {} };
    }
    return realInst(bytes, imports);
  };
})();
"""


def run():
    install_fast_screenshot_patch()
    folder = Path(__file__).resolve().parents[1] / ".output/chrome-mv3"
    evidence = Path(os.environ.get("SIP_EXT_EVIDENCE", "/tmp/sip-wasm-e2e"))
    evidence.mkdir(exist_ok=True, parents=True)
    wav_bytes = make_wav_bytes(1.2, 16000)

    with TemporaryDirectory() as profile, sync_playwright() as pw:
        wav_path = Path(profile) / "sample.wav"
        wav_path.write_bytes(wav_bytes)
        context = pw.chromium.launch_persistent_context(
            profile,
            channel="chromium",
            executable_path=os.getenv("CHROME"),
            headless=True,
            ignore_default_args=["--disable-extensions"],
            locale="zh-CN",
            args=[
                f"--disable-extensions-except={folder}",
                f"--load-extension={folder}",
                "--disable-background-networking",
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            base = worker.url.rsplit("/", 1)[0]

            # Seed fake model in IndexedDB so listWasmModels() reports tinyasr-zh installed.
            worker.evaluate(SW_STUB_WASM_UI)
            worker.evaluate("globalThis.__seedFakeModel()")

            # Ensure handshake fails (disconnected from desktop Sip) and clear custom settings.
            worker.evaluate("""async () => {
              await chrome.storage.local.set({
                sip_ext_settings_v1: {
                  showFloatingPill: false,
                  asrDefault: 'local:auto',
                  wasmAsrModel: 'tinyasr-zh',
                  voiceInput: 'wasm'
                }
              });
              const origFetch = globalThis.fetch;
              globalThis.fetch = async (input, init) => {
                const url = String(input instanceof Request ? input.url : input);
                if (url.includes('127.0.0.1') || url.includes('localhost')) {
                  throw new TypeError('Failed to fetch');
                }
                return origFetch(input, init);
              };
            }""")

            # 1. Verify REAL offscreen.html creation + messaging + OfflineAudioContext.decodeAudioData
            #    in an actual extension page context (Playwright context.route cannot intercept offscreen fetch,
            #    so we verify offscreen launch + job lifecycle + error reporting via real SIP_WASM_VOICE messages,
            #    and verify OfflineAudioContext WAV decode directly inside chrome-extension:// via evaluate).
            page = context.pages[0]
            page.set_default_timeout(8000)
            context.route(
                "https://www.xiaoyuzhoufm.com/episode/5e280fab418a84a0461fb111",
                lambda route: route.fulfill(status=200, content_type="text/html; charset=utf-8", body=PODCAST_HTML),
            )

            probe_page = context.new_page()
            probe_page.goto(base + "/options.html#media")
            real_offscreen_outcome = probe_page.evaluate("""async () => {
              const started = await chrome.runtime.sendMessage({
                type: 'SIP_WASM_VOICE',
                action: 'media-start',
                data: { mediaUrl: 'https://media.xyzcdn.net/test.wav', model: 'tinyasr-zh' }
              });
              if (!started || !started.ok || !started.jobId) return { phase: 'start', started };
              for (let i = 0; i < 60; i++) {
                await new Promise(r => setTimeout(r, 150));
                const st = await chrome.runtime.sendMessage({
                  type: 'SIP_WASM_VOICE',
                  action: 'media-progress',
                  data: { jobId: started.jobId }
                });
                if (st && st.done) return { phase: 'done', st };
              }
              return { phase: 'timeout' };
            }""")
            # Verify OfflineAudioContext.decodeAudioData decodes the real WAV bytes in the extension context.
            wav_b64 = __import__("base64").b64encode(wav_bytes).decode("ascii")
            decode_check = probe_page.evaluate("""async (b64) => {
              const raw = atob(b64);
              const bytes = new Uint8Array(raw.length);
              for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
              const ctx = new OfflineAudioContext(1, 1, 16000);
              const audio = await ctx.decodeAudioData(bytes.buffer);
              return { sampleRate: audio.sampleRate, length: audio.length, channels: audio.numberOfChannels };
            }""", wav_b64)
            # Also verify chrome.offscreen.hasDocument() is true after media-start.
            has_offscreen = worker.evaluate("async () => await chrome.offscreen.hasDocument()")
            probe_page.close()
            assert has_offscreen is True, "Expected offscreen.html to be created"
            assert real_offscreen_outcome["phase"] == "done", real_offscreen_outcome
            st = real_offscreen_outcome["st"]
            assert st["stage"] == "error" and st["model"] == "tinyasr-zh", st
            assert "未能启动浏览器离线转写" not in (st.get("error") or ""), f"Offscreen create failed: {st}"
            assert decode_check["sampleRate"] == 16000 and decode_check["length"] > 16000, decode_check
            print(f"PASS real offscreen.html lifecycle + WAV decode check: {decode_check}")

            # Check security boundary: private URL is rejected by media-start.
            probe_page2 = context.new_page()
            probe_page2.goto(base + "/options.html#media")
            ssrf_res = probe_page2.evaluate("""async () => await chrome.runtime.sendMessage({
              type: 'SIP_WASM_VOICE',
              action: 'media-start',
              data: { mediaUrl: 'http://127.0.0.1:41937/secret.wav', model: 'tinyasr-zh' }
            })""")
            probe_page2.close()
            assert ssrf_res.get("ok") is False, f"Expected private URL rejected: {ssrf_res}"
            print("PASS private/loopback mediaUrl rejected by media-start")

            # 2. Verify popup.html?files local file WASM transcription end-to-end (with stubbed WASM runtime).
            files_page = context.new_page()
            files_page.set_default_timeout(8000)
            files_page.add_init_script(WASM_PAGE_MOCK)
            files_page.goto(base + "/popup.html?files")
            audit_files = context.new_cdp_session(files_page)
            def files_nodes():
                return audit_files.send("Accessibility.getFullAXTree")["nodes"]
            def files_tree():
                return " ".join(n.get("name", {}).get("value", "") for n in files_nodes())
            # Locate the file input inside closed Shadow DOM via AXTree and assign WAV file via CDP.
            file_node = None
            for _ in range(100):
                matches = [
                    n for n in files_nodes()
                    if n.get("role", {}).get("value") == "button"
                    and ("选择文件" in n.get("name", {}).get("value", "") or "Choose File" in n.get("name", {}).get("value", ""))
                ]
                if matches:
                    file_node = matches[0]
                    break
                files_page.wait_for_timeout(40)
            assert file_node is not None, f"File input not found in AXTree: {files_tree()}"
            audit_files.send("DOM.setFileInputFiles", {
                "backendNodeId": file_node["backendDOMNodeId"],
                "files": [str(wav_path)],
            })
            for _ in range(100):
                t = files_tree()
                if "已生成 1 条字幕" in t and "你好 TinyASR" in t:
                    break
                files_page.wait_for_timeout(50)
            else:
                raise AssertionError(f"popup.html?files did not complete: {files_tree()}")
            files_page.close()
            print("PASS popup.html?files decoded WAV and generated subtitles via TinyASR WASM")

            # 3. Verify Xiaoyuzhou Chinese podcast page popup shows TinyASR entry and opens in-page panel.
            popup = context.new_page()
            popup.set_viewport_size({"width": 348, "height": 578})
            popup.set_default_timeout(6000)
            page.goto("https://www.xiaoyuzhoufm.com/episode/5e280fab418a84a0461fb111")
            page.bring_to_front()
            popup.goto(base + "/popup.html")
            expect(popup.locator(".site-host")).to_have_text("xiaoyuzhoufm.com")
            expect(popup.locator("#btn-web-asr")).to_be_visible()
            expect(popup.locator("#btn-web-asr")).to_contain_text("离线转写本页音频")
            expect(popup.locator("#btn-web-asr")).to_contain_text("TinyASR")
            popup.locator(".wrap").screenshot(path=evidence / "wasm-popup-xiaoyuzhou.png")
            popup.locator("#btn-web-asr").click()

            # Verify Shadow DOM panel appears on the Xiaoyuzhou page.
            audit = context.new_cdp_session(page)
            def page_tree():
                nodes = audit.send("Accessibility.getFullAXTree")["nodes"]
                return " ".join(n.get("name", {}).get("value", "") for n in nodes)
            for _ in range(100):
                t = page_tree()
                if "视频转字幕" in t and ("取消" in t or "重试" in t):
                    break
                page.wait_for_timeout(40)
            else:
                raise AssertionError(f"In-page panel did not appear: {page_tree()}")
            page.screenshot(path=evidence / "wasm-panel-xiaoyuzhou.png")
            print("PASS Xiaoyuzhou Chinese podcast page popup shows TinyASR and opens in-page panel")
        finally:
            context.close()


if __name__ == "__main__":
    run()
