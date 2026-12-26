/**
 * [INPUT]: mascot 绘制歪头猫。toolbarPin 提供 Chrome MV3 接口和固定状态。
 * [OUTPUT]: 演示拼图与图钉位置。提供详情入口和关闭动作。
 * [POS]: 独立扩展页。只以 Chrome 的实际固定状态显示成功。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { bindMascot, mascot } from "./mascot.ts";
import { readPin, toolbarApi } from "../../lib/toolbarPin.ts";

const paths = {
  puzzle: "M20 13V8a2 2 0 0 0-2-2h-4a2.5 2.5 0 1 0-5 0H5a2 2 0 0 0-2 2v4a2.5 2.5 0 1 1 0 5v4h5a2.5 2.5 0 1 1 5 0h5a2 2 0 0 0 2-2v-1a2.5 2.5 0 1 0 0-5Z",
  pin: "M7 3h10M9 3v7l-3 4v2h12v-2l-3-4V3M12 16v6",
  check: "m5 12 4 4L19 6",
  arrow: "M5 19 19 5M6 5h13v13",
  star: "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9L7.5 14 3 9.6l6.2-.9Z",
  more: "M12 5v.2M12 12v.2M12 19v.2",
  close: "m6 6 12 12M6 18 18 6",
  replay: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
};
function icon(name: keyof typeof paths) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-linecap="round" stroke-linejoin="round" stroke-width="${name === "more" ? 3.4 : 1.8}"><path d="${paths[name]}"/></svg>`;
}
const logo = '<img src="/icon/128.png" alt="" width="32" height="32">';
const app = document.querySelector<HTMLElement>("#app")!;
app.innerHTML = `
  <header>
    <div class="brand">${logo} Sip <span>细品</span></div>
    <button id="skip" class="setup">暂时跳过 ${icon("close")}</button>
  </header>
  <main>
    <section>
      <div role="status" aria-atomic="true">
        <p class="state">${icon("check")}<span id="state">Sip 已安装</span></p>
        <h1 id="title">把 Sip 固定到<em>工具栏</em></h1>
      </div>
      <p class="intro setup">读网页时，点一下 Sip 就能翻译、伴读或剪藏。</p>
      <ol class="setup">
        <li>点击 Chrome 右上角的 <b>${icon("puzzle")} 扩展程序</b></li>
        <li>找到 <b>${logo} Sip · 细品</b>，点击右侧的 <b>${icon("pin")} 图钉</b></li>
      </ol>
      <div class="setup help">
        <button id="details">找不到图钉？到扩展详情中固定 ${icon("arrow")}</button>
        <p id="hint" hidden>在详情页打开「固定到工具栏」开关。</p>
      </div>
      <div class="success">
        <p class="intro">打开一篇文章，点击地址栏旁的 Sip 图标，<br>就可以开始翻译、伴读或剪藏了。</p>
        <button id="finish">完成</button>
      </div>
    </section>
    <figure>
      <div class="drawing">
        ${mascot}
        <div class="window" aria-hidden="true">
          <div class="tabbar"><i></i><i></i><i></i></div>
          <div class="toolbar">
            <div class="address">${icon("star")}</div>
            <div class="target success">${logo}</div>
            <div class="target puzzle">${icon("puzzle")}</div>
            <div class="avatar"></div>${icon("more")}
          </div>
          <div class="paper"><i></i><i></i><i></i><i></i><i></i><i></i></div>
        </div>
        <div class="menu setup" aria-hidden="true">
          <div class="label">扩展程序 ${icon("close")}</div>
          <div class="item">${logo} Sip · 细品 <div class="target pin">${icon("pin")}</div>${icon("more")}</div>
        </div>
        <svg aria-hidden="true" class="pointer" viewBox="0 0 32 36"><path d="M3 3 28 19 17 20 23 31 17 34 11 23 3 31Z" stroke-linejoin="round" stroke-width="2.4"/></svg>
      </div>
      <figcaption><span>工具栏示意</span><button id="replay" class="setup">${icon("replay")} 重播演示</button></figcaption>
    </figure>
  </main>`;

bindMascot();
const api = toolbarApi()!;
const title = document.getElementById("title")!;
const finish = document.getElementById("finish")!;
const skip = document.getElementById("skip")!;
const hint = document.getElementById("hint")!;
const pointer = document.querySelector<SVGElement>(".pointer")!;

function showState(pinned: boolean) {
  if (app.dataset.pinned === String(pinned)) return;
  const hadFocus = document.activeElement instanceof HTMLButtonElement;
  const start = app.querySelector(".item img")!.getBoundingClientRect();
  app.dataset.pinned = String(pinned);
  document.getElementById("state")!.textContent = pinned ? "固定成功" : "Sip 已安装";
  title.innerHTML = pinned ? "Sip 已在<em>工具栏</em>上" : "把 Sip 固定到<em>工具栏</em>";
  if (pinned && start.width && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const target = app.querySelector<HTMLElement>(".target.success")!;
    const end = target.querySelector("img")!.getBoundingClientRect();
    target.style.setProperty("--from-x", (start.left - end.left) + "px");
    target.style.setProperty("--from-y", (start.top - end.top) + "px");
    target.classList.add("arrive");
  }
  if (hadFocus && document.activeElement?.id !== "cat") (pinned ? finish : skip).focus({ preventScroll: true });
}

// 先监听再读取。迟到的查询结果不能覆盖用户刚刚切换的状态。
let revision = 0;
async function refresh() {
  const request = ++revision;
  const pinned = await readPin(api);
  if (request === revision && pinned !== undefined) showState(pinned);
}
api.action?.onUserSettingsChanged?.addListener(({ isOnToolbar }) => {
  if (isOnToolbar === undefined) return;
  revision++;
  showState(isOnToolbar);
});
window.addEventListener("focus", refresh);
// 从扩展详情切回指南时再播放庆祝动画。
app.classList.toggle("away", document.hidden);
document.addEventListener("visibilitychange", () => {
  app.classList.toggle("away", document.hidden);
  if (!document.hidden) void refresh();
});
if (!api.action?.onUserSettingsChanged && typeof api.action?.getUserSettings === "function") {
  // 旧版 Chrome 展开工具栏菜单时页面不一定失焦。
  window.setInterval(() => { if (!document.hidden) void refresh(); }, 1500);
}
void refresh();

skip.onclick = finish.onclick = () => window.close();
document.getElementById("details")!.onclick = async () => {
  hint.hidden = false;
  try {
    await api.tabs.create({ url: `chrome://extensions/?id=${api.runtime.id}` });
  } catch {
    hint.textContent = "请打开 Chrome 的「管理扩展程序」，在 Sip 详情中开启「固定到工具栏」。";
  }
};
document.getElementById("replay")!.onclick = () => {
  for (const animation of pointer.getAnimations()) {
    animation.currentTime = 0;
    animation.play();
  }
};
