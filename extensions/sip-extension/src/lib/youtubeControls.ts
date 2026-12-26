/**
 * [INPUT]: 播放器传入字幕层、偏好与学习操作。storage 负责持久化。
 * [OUTPUT]: 管理 YouTube 控制栏入口、实时预览、字号调节、拖动与位置恢复。
 * [POS]: 播放器持有一份控件。字幕换句只替换文字，保留打开的面板和拖动状态。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { ExtSettings } from "./types.ts";
import { cbIcon } from "./companionPresentation.ts";
import { loadWenKai } from "./companionReading.ts";
import { sendBgMessage } from "./storage.ts";

type Style = NonNullable<ExtSettings["youtubeStyle"]>;
const defaults: Style = {
  mode: "dual",
  font: "sans",
  reverse: false,
  source: 20,
  target: 18,
  color: "white",
  background: 64,
  x: 50,
  y: 94,
};
const fonts = {
  sans: 'system-ui, "PingFang SC", sans-serif',
  serif: 'Georgia, "Songti SC", SimSun, serif',
  kai: '"Sip WenKai", "Kaiti SC", KaiTi, serif',
};
const colors = { white: "#fff", gold: "#ffd54f", mint: "#86efac" };
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));
const range = (key: string, label: string, min: number, max: number) =>
  `<label>${label}<input type="range" min="${min}" max="${max}" data-field="${key}"><output></output></label>`;
const group = (key: string, label: string, items: string[][]) =>
  `<div class="row"><span>${label}</span><div role="group" aria-label="${label}">${items.map(([v, l]) => `<button data-key="${key}" data-value="${v}">${l}</button>`).join("")}</div></div>`;

const panel = `<style>
:host{all:initial;color-scheme:dark;color:#fff;font:13px/1.45 system-ui,"PingFang SC",sans-serif}
*{box-sizing:border-box} button,input{font:inherit;cursor:pointer;color:inherit;accent-color:#ff944f;margin:0}
section{color:#fafafa;font:13px/1.45 system-ui,"PingFang SC",sans-serif;background:rgba(22,22,25,.97);border:1px solid #ffffff30;border-radius:15px;padding:12px 15px;box-shadow:0 8px 34px #0005;overflow:auto;max-height:100%;overscroll-behavior:contain}
header,footer,.row,label,[role=group]{display:flex;align-items:center;gap:8px}
header{font-size:15px;margin-bottom:10px} header strong{flex:1}
footer{margin-top:10px;border-top:1px solid #fff2;padding-top:9px;justify-content:space-between}
button{background:none;border:0;border-radius:7px;padding:5px 7px;display:inline-flex;align-items:center;justify-content:center;gap:4px;white-space:nowrap}
button:hover{background:#ffffff1c}button:focus-visible,input:focus-visible{outline:2px solid #ffac75}
button[aria-pressed=true]{background:#fff;color:#222;font-weight:600}
.row,label{margin:8px 0;color:#dbdbe0;min-height:24px}
[role=group]{flex:1;border-radius:9px;padding:3px;background:#ffffff10;gap:2px}
[role=group] button{flex:1;padding:4px 1px}
.row>span,label::before{flex:none}.row>span{width:52px}
input{min-width:0;flex:1}output{font:12px system-ui;font-variant-numeric:tabular-nums;width:36px;text-align:right}
.preview{padding:8px 4px;text-align:center;border-radius:9px;background:linear-gradient(125deg,#485b6d,#27373e 60%,#695043);overflow-wrap:anywhere;line-height:1.35;text-shadow:0 1px 3px #000}
.preview span{display:inline-block;padding:2px 9px;border-radius:5px;white-space:pre-line}
footer button{font-size:12px;color:#e0e0e4}footer button:last-child{color:#ffaf78}
.status{color:#ffbf90}
</style><section role="dialog" aria-label="Sip 字幕设置">
<header><strong>字幕设置</strong><button data-act="clip">${cbIcon("scissors", 14)}剪藏视频</button><button data-act="close" aria-label="关闭设置">${cbIcon("x", 16)}</button></header>
<div class="preview"><span></span></div>
${group("mode", "显示", [
  ["dual", "双语"],
  ["original", "原文"],
  ["translation", "译文"],
  ["off", "关闭"],
])}
${group("font", "字体", [
  ["sans", "黑体"],
  ["serif", "宋体"],
  ["kai", "文楷"],
])}
${range("source", "原文字号", 13, 34)}
${range("target", "译文字号", 13, 34)}
${group("reverse", "顺序", [
  ["false", "原文在上"],
  ["true", "译文在上"],
])}
${group("color", "译文", [
  ["white", "白色"],
  ["gold", "金黄"],
  ["mint", "薄荷"],
])}
${range("background", "背景浓度", 0, 95)}
${range("y", "垂直位置", 0, 100)}
<div class="status" role="status"></div>
<footer><button data-act="center">位置复原</button><button data-act="reset">恢复默认</button><button data-act="more">更多设置 ↗</button></footer>
</section>`;

export class YoutubeControls {
  private style = { ...defaults };
  private enabled = true;
  private button = document.createElement("button");
  private host = document.createElement("div");
  private root = this.host.attachShadow({ mode: "closed" });
  private dragging = false;
  private editing = false;
  private pending = 0;
  private scale = 1;
  private observer: MutationObserver;
  private bounds: ResizeObserver;

  private overlay: HTMLElement;
  constructor(player: HTMLElement, overlay: HTMLElement, clip: () => void) {
    this.overlay = overlay;
    this.button.type = "button";
    this.button.title = "Sip 字幕设置";
    this.button.setAttribute("aria-label", "Sip 字幕设置");
    this.button.setAttribute("aria-expanded", "false");
    this.button.innerHTML = "<span>双语</span>";
    this.host.className = "sip-ext-root sip-yt-settings";
    this.host.hidden = true;
    this.root.innerHTML = panel;
    player.append(this.host);
    const place = () => {
      const controls =
        player.querySelector(".ytp-right-controls-left") ?? player.querySelector(".ytp-right-controls");
      const target = controls ?? player;
      if (this.button.parentElement === target) return;
      this.button.className = "sip-ext-root sip-yt-entry " + (controls ? "ytp-button" : "floating");
      target.prepend(this.button);
    };
    place();
    this.bounds = new ResizeObserver(() =>
      this.overlay.style.setProperty("--yt-toolbar-width", Math.max(100, player.clientWidth - 32) + "px"),
    );
    this.bounds.observe(player);
    this.observer = new MutationObserver(() => {
      if (!this.button.isConnected || this.button.parentElement === player) place();
    });
    this.observer.observe(player, { childList: true, subtree: true });
    this.button.onclick = (e) => {
      e.stopPropagation();
      if (e.isTrusted) this.toggle();
    };
    this.root.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      const btn = (e.target as Element).closest("button");
      if (!btn) return;
      const { act, key, value } = btn.dataset;
      if (act === "close") return this.toggle(false);
      if (act === "clip") {
        this.toggle(false);
        clip();
        return;
      }
      if (act === "more") {
        void sendBgMessage({ type: "SIP_OPEN_OPTIONS_MEDIA" });
        return;
      }
      if (act === "center") Object.assign(this.style, { x: 50, y: 94 });
      if (act === "reset") {
        this.style = { ...defaults };
        this.scale = 1;
        this.enabled = true;
      }
      if (key === "mode") this.enabled = value !== "off";
      if (key && value !== "off")
        Object.assign(this.style, { [key]: key === "reverse" ? value === "true" : value });
      this.paint();
      this.save();
    });
    this.root.addEventListener("input", (e) => {
      const slider = e.target as HTMLInputElement;
      if (!e.isTrusted || !slider.dataset.field) return;
      this.editing = true;
      if (["source", "target"].includes(slider.dataset.field)) this.scale = 1;
      Object.assign(this.style, { [slider.dataset.field]: Number(slider.value) });
      this.paint();
    });
    const commit = () => {
      if (this.editing) {
        this.editing = false;
        this.save();
      }
    };
    this.root.addEventListener("change", commit);
    this.root.addEventListener("pointerup", commit);
    this.root.addEventListener("focusout", commit);
    for (const event of ["mousedown", "pointerdown", "click", "dblclick", "keyup", "wheel"]) {
      this.host.addEventListener(event, (e) => e.stopPropagation());
    }
    this.host.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") this.toggle(false);
    });
    document.addEventListener("pointerdown", this.outside, true);
    document.addEventListener("keydown", this.escape, true);
    const grip = document.createElement("button");
    grip.type = "button";
    grip.className = "sip-yt-grip";
    grip.title = "拖动字幕，双击复原";
    grip.setAttribute("aria-label", "移动字幕，可使用方向键");
    grip.innerHTML =
      '<svg width="20" height="14" viewBox="0 0 20 14" fill="currentColor">' +
      [5, 10, 15]
        .map((x) => `<circle cx="${x}" cy="4" r="1.4"/><circle cx="${x}" cy="10" r="1.4"/>`)
        .join("") +
      "</svg>";
    overlay.append(grip);
    let origin = { x: 0, y: 0, left: 0, top: 0 };
    grip.onpointerdown = (e) => {
      if (e.button !== 0 || !e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      origin = { x: e.clientX, y: e.clientY, left: this.style.x, top: this.style.y };
      this.dragging = true;
      grip.setPointerCapture(e.pointerId);
    };
    grip.onpointermove = (e) => {
      if (!this.dragging || !grip.hasPointerCapture(e.pointerId)) return;
      this.style.x = clamp(
        origin.left +
          (100 * (e.clientX - origin.x)) / Math.max(1, player.clientWidth - overlay.offsetWidth - 24),
        0,
        100,
      );
      this.style.y = clamp(
        origin.top +
          (100 * (e.clientY - origin.y)) / Math.max(1, player.clientHeight - overlay.offsetHeight - 96),
        0,
        100,
      );
      this.paint();
    };
    grip.onlostpointercapture = () => {
      if (this.dragging) {
        this.dragging = false;
        this.save();
      }
    };
    grip.onkeydown = (e) => {
      const delta: Record<string, number[]> = {
        ArrowUp: [0, -3],
        ArrowDown: [0, 3],
        ArrowLeft: [-3, 0],
        ArrowRight: [3, 0],
      };
      if (!delta[e.key]) return;
      e.preventDefault();
      e.stopPropagation();
      this.style.x = clamp(this.style.x + delta[e.key][0], 0, 100);
      this.style.y = clamp(this.style.y + delta[e.key][1], 0, 100);
      this.paint();
      this.save();
    };
    grip.ondblclick = (e) => {
      e.stopPropagation();
      this.style.x = 50;
      this.style.y = 94;
      this.paint();
      this.save();
    };
    for (const event of ["click", "mousedown", "mouseup"])
      grip.addEventListener(event, (e) => e.stopPropagation());
  }
  private outside = (e: Event) => {
    if (!this.host.hidden && !e.composedPath().includes(this.host) && !e.composedPath().includes(this.button))
      this.toggle(false, false);
  };
  private escape = (e: KeyboardEvent) => {
    if (!this.host.hidden && e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      this.toggle(false);
    }
  };
  toggle(open = this.host.hidden, focus = true) {
    this.host.hidden = !open;
    this.overlay.classList.toggle("settings-open", open);
    this.button.setAttribute("aria-expanded", String(open));
    if (open) this.root.querySelector<HTMLButtonElement>("[data-act=close]")?.focus({ preventScroll: true });
    else if (focus) this.button.focus({ preventScroll: true });
  }
  update(raw: ExtSettings["youtubeStyle"], scale: number, enabled: boolean) {
    if (this.dragging || this.editing || this.pending) return;
    this.enabled = enabled;
    this.scale = scale;
    const base = { ...defaults, ...raw };
    this.style = {
      ...base,
      source: clamp(base.source * scale, 13, 34),
      target: clamp(base.target * scale, 13, 34),
    };
    this.paint();
  }
  private paint() {
    const s = this.style;
    const layer = this.overlay;
    layer.hidden = !this.enabled;
    layer.style.setProperty("--yt-align", s.x + "%");
    layer.dataset.mode = s.mode;
    layer.dataset.reverse = String(s.reverse);
    layer.dataset.top = String(s.y < 40);
    if (s.font === "kai") loadWenKai(document);
    const font = fonts[s.font] || fonts.sans;
    const bg = `rgba(10,12,15,${s.background / 100})`;
    for (const [key, value] of Object.entries({
      font,
      bg,
      color: colors[s.color],
      source: s.source + "px",
      target: s.target + "px",
    })) {
      layer.style.setProperty("--sip-yt-" + key, value);
    }
    layer.style.left = `calc(${s.x}% + ${12 - 0.24 * s.x}px)`;
    layer.style.top = `calc(${s.y}% + ${28 - 0.96 * s.y}px)`;
    layer.style.transform = `translate(-${s.x}%, -${s.y}%)`;
    this.button.querySelector("span")!.textContent = this.enabled
      ? { dual: "双语", original: "原文", translation: "译文" }[s.mode]
      : "字幕";
    this.root.querySelectorAll<HTMLButtonElement>("[data-key]").forEach((b) => {
      const key = b.dataset.key as keyof Style;
      b.setAttribute(
        "aria-pressed",
        String(b.dataset.value === (key === "mode" && !this.enabled ? "off" : String(s[key]))),
      );
    });
    this.root.querySelectorAll<HTMLInputElement>("input").forEach((input) => {
      const key = input.dataset.field as keyof Style;
      input.value = String(s[key]);
      input.nextElementSibling!.textContent =
        input.value + (key === "target" || key === "source" ? "px" : "%");
    });
    const preview = this.root.querySelector<HTMLElement>(".preview span")!;
    preview.style.background = bg;
    preview.style.fontFamily = font;
    preview.replaceChildren();
    for (const isZh of [s.reverse, !s.reverse]) {
      if (s.mode === (isZh ? "original" : "translation")) continue;
      const line = document.createElement("div");
      line.textContent = isZh ? "留意每一个细节。" : "Notice the details.";
      line.style.fontSize = (isZh ? s.target : s.source) + "px";
      line.style.color = isZh ? colors[s.color] : "#fff";
      preview.append(line);
    }
  }
  private save() {
    this.pending++;
    const { source, target } = this.style;
    const patch = {
      youtubeStyle: { ...this.style, source: source / this.scale, target: target / this.scale },
      youtubeDualSubEnabled: this.enabled,
      youtubeFontScale: this.scale,
    };
    void sendBgMessage<{ ok: boolean }>({ type: "SIP_SAVE_SETTINGS", patch })
      .then((res) => {
        if (!res?.ok) throw new Error();
        this.root.querySelector(".status")!.textContent = "";
      })
      .catch(() => {
        this.root.querySelector(".status")!.textContent = "设置未保存，请重试";
      })
      .finally(() => this.pending--);
  }
  dispose() {
    document.removeEventListener("pointerdown", this.outside, true);
    document.removeEventListener("keydown", this.escape, true);
    this.bounds.disconnect();
    this.observer.disconnect();
    this.host.remove();
    this.button.remove();
  }
}
