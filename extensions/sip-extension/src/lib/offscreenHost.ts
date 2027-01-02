/**
 * [INPUT]: Chrome MV3 offscreen 与 runtime API。
 * [OUTPUT]: 提供共享的 offscreen.html 单飞创建与存在检测，避免 Edge TTS 与 TinyASR 离屏转写并发创建竞态。
 * [POS]: 仅 Chrome MV3 后台调用；Safari MV2 不使用离屏页面。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

interface OffscreenApi {
  offscreen: {
    hasDocument(): Promise<boolean>;
    createDocument(options: { url: string; reasons: string[]; justification: string }): Promise<void>;
  };
}

const getOffscreen = () => (globalThis as unknown as { chrome: OffscreenApi }).chrome.offscreen;

let opening: Promise<void> | undefined;

export async function hasOffscreenDocument(): Promise<boolean> {
  return await getOffscreen().hasDocument();
}

export async function ensureOffscreenDocument(): Promise<void> {
  if (opening) return opening;
  if (await getOffscreen().hasDocument()) return;
  opening = getOffscreen()
    .createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "合成朗读音频与离线转写网页音视频",
    })
    .finally(() => {
      opening = undefined;
    });
  await opening;
}
