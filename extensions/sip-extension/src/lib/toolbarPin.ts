/**
 * [INPUT]: Chrome MV3 安装事件和工具栏状态。
 * [OUTPUT]: 首装时按需打开固定指南。弹窗按实际状态显示入口。
 * [POS]: 后台、弹窗和指南共用。固定选择只由浏览器保存。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
type ChromeApi = typeof import("@wxt-dev/browser").browser;

export function toolbarApi() {
  const api = (globalThis as { chrome?: ChromeApi }).chrome;
  return api?.runtime?.getManifest?.().manifest_version === 3 ? api : undefined;
}

export async function readPin(api: ChromeApi): Promise<boolean | undefined> {
  try {
    return (await api.action.getUserSettings()).isOnToolbar;
  } catch {
    // 旧浏览器不能查询时仍可手动查看图示。
    return undefined;
  }
}

export function registerPinGuide() {
  const api = toolbarApi();
  if (!api) return;
  api.runtime.onInstalled.addListener(async ({ reason }) => {
    if (reason !== "install" || await readPin(api) === true) return;
    try {
      await api.tabs.create({ url: api.runtime.getURL("welcome.html") });
    } catch {
      // 浏览器拒绝开页时，保留弹窗入口。不在下次启动重试。
    }
  });
}

export async function showPinLink(slot: HTMLElement) {
  const api = toolbarApi();
  if (!api || await readPin(api) === true || !slot.isConnected) return;
  const link = document.createElement("a");
  link.href = api.runtime.getURL("welcome.html");
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "如何固定";
  link.className = "popup-foot-link";
  slot.replaceWith(link);
}
