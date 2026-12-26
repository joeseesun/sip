/**
 * [INPUT]: 字幕控制器创建的播放器容器、字幕浮层和学习控件。
 * [OUTPUT]: YouTube 文字与悬浮工具分层。提供浮层标识、字幕显隐类和各平台共用样式。
 * [POS]: 集中维护字幕外观和控件显隐。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
const YT_STYLE_ID = "sip-ext-yt-style";
export const YT_OVERLAY_ID = "sip-ext-yt-overlay";
export const HIDE_NATIVE_CLASS = "sip-yt-hide-native";

export function ensureYtStyles(): void {
  if (document.getElementById(YT_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = YT_STYLE_ID;
  style.textContent = `
    .${HIDE_NATIVE_CLASS} .ytp-caption-window-container,
    .${HIDE_NATIVE_CLASS} .bpx-player-subtitle-panel-major-group,
    .${HIDE_NATIVE_CLASS} .player-timedtext-text-container {
      opacity: 0 !important;
      pointer-events: none !important;
    }
    #${YT_OVERLAY_ID} {
      position: absolute;
      left: 50%;
      bottom: 68px;
      transform: translateX(-50%);
      z-index: 60;
      max-width: 96%;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 5px;
      pointer-events: auto;
      text-align: center;
      --sip-yt-scale: 1;
    }
    .sip-yt-box {
      background: rgba(18, 16, 14, 0.82);
      backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 12px;
      padding: 8px 16px;
      color: #fff;
      font-family: "Noto Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.36);
    }
    .sip-yt-en {
      font-size: calc(19px * var(--sip-yt-scale, 1));
      line-height: 1.44;
      font-weight: 500;
      letter-spacing: 0.01em;
    }
    .sip-yt-word {
      cursor: pointer;
      border-radius: 4px;
      padding: 0 1px;
      transition: background-color 0.12s ease;
    }
    .sip-yt-word:hover { background: rgba(233, 111, 26, 0.42); }
    .sip-yt-word.saved {
      background: rgba(245, 158, 11, 0.3);
      text-decoration: underline;
      text-decoration-color: rgba(251, 191, 36, 0.88);
    }
    .sip-yt-zh {
      font-size: calc(15.5px * var(--sip-yt-scale, 1));
      line-height: 1.44;
      color: #f4efe8;
      margin-top: 3px;
      transition: filter 0.16s ease;
    }
    .sip-yt-zh.blurred { filter: blur(6px); cursor: pointer; }
    .sip-yt-zh.blurred:hover { filter: none; }
    .sip-yt-bar {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: nowrap;
      white-space: nowrap;
      justify-content: center;
      opacity: 0;
      transition: opacity 0.16s ease;
    }
    #${YT_OVERLAY_ID}:hover .sip-yt-bar,
    .sip-yt-bar.pinned { opacity: 1; }
    .sip-yt-btn {
      border: 1px solid rgba(255, 255, 255, 0.2);
      background: rgba(20, 18, 16, 0.86);
      color: #f5f2ed;
      border-radius: 999px;
      font-size: 11px;
      padding: 2px 9px;
      cursor: pointer;
      transition: background-color 0.12s ease, border-color 0.12s ease;
    }
    .sip-yt-btn:hover { background: rgba(48, 42, 36, 0.94); }
    .sip-yt-btn.active { background: #e96f1a; border-color: #e96f1a; color: #fff; }
    .sip-yt-cloze {
      display: inline-block; width: 88px; margin: 0 2px; padding: 0 5px;
      border: 1px solid rgba(255, 255, 255, 0.45); border-radius: 5px;
      background: rgba(255, 255, 255, 0.14); color: #fff; font-size: 0.92em;
      text-align: center; outline: none;
    }
    .sip-yt-cloze.ok { border-color: #4ade80; background: rgba(74, 222, 128, 0.25); color: #bbf7d0; }
    .sip-yt-cloze.err { border-color: #f87171; background: rgba(248, 113, 113, 0.24); }

    /* 换句仅替换文字，拖动手柄和设置面板独立定位。 */
    #sip-ext-yt-overlay.sip-yt-stage {
      width:max-content;max-width:calc(100% - 32px);bottom:auto;gap:0;pointer-events:none;
      text-shadow:0 1px 3px #000b,0 0 5px #0005;
    }
    #sip-ext-yt-overlay[hidden],.sip-yt-settings[hidden] {display:none!important}
    .sip-yt-stage .sip-yt-box {
      box-sizing:border-box;max-width:100%;pointer-events:auto;background:var(--sip-yt-bg);
      border:0;border-radius:7px;font-family:var(--sip-yt-font);padding:6px 14px;
      box-shadow:none;backdrop-filter:none;display:flex;gap:2px;flex-direction:column;
      overflow-wrap:anywhere;text-wrap:balance;
    }
    .sip-yt-stage .sip-yt-en,.sip-yt-stage .sip-yt-zh {font-family:inherit;line-height:1.32;margin:0;letter-spacing:0;font-weight:500}
    .sip-yt-stage .sip-yt-en {font-size:var(--sip-yt-source);color:white}
    .sip-yt-stage .sip-yt-word {padding:0}
    .sip-yt-stage .sip-yt-zh {font-size:var(--sip-yt-target);color:var(--sip-yt-color)}
    .sip-yt-stage[data-reverse=true] .sip-yt-zh {order:-1}
    .sip-yt-stage[data-mode=original] .sip-yt-zh,
    .sip-yt-stage[data-mode=translation] .sip-yt-en:has(+.sip-yt-zh) {display:none}
    .sip-yt-stage .sip-yt-bar {
      position:absolute;left:var(--yt-align);transform:translateX(calc(0% - var(--yt-align)));bottom:100%;padding:4px;background:#131315ee;border-radius:9px;
      gap:2px;max-width:var(--yt-toolbar-width,75vw);width:max-content;overflow:auto;scrollbar-width:thin;
      pointer-events:none;opacity:0;visibility:hidden;
    }
    .sip-yt-stage[data-top=true] .sip-yt-bar{top:100%;bottom:auto}
    .sip-yt-stage .sip-yt-btn {font:500 12px/24px system-ui;color:#fff;padding:0 6px;border:0;background:transparent;border-radius:5px}
    .sip-yt-stage.settings-open .sip-yt-bar {display:none}
    .sip-yt-stage .sip-yt-btn:hover {background:#ffffff32}
    .sip-yt-stage .sip-yt-btn.active {background:#b84910}
    .sip-yt-grip {
      position:absolute;top:100%;width:46px;height:23px;display:grid;place-items:center;
      background:#18181bea;color:#fff;border:0;border-radius:0 0 9px 9px;opacity:0;
      pointer-events:auto;touch-action:none;cursor:grab;padding:0;
    }
    .sip-yt-stage[data-top=true] .sip-yt-grip {bottom:100%;top:auto;border-radius:9px 9px 0 0}
    .sip-yt-stage:not(:has(.sip-yt-box)) .sip-yt-grip{display:none}
    .sip-yt-grip:active{cursor:grabbing}
    #sip-ext-yt-overlay.sip-yt-stage:is(:hover,:focus-within) :is(.sip-yt-bar,.sip-yt-grip){opacity:1;visibility:visible;pointer-events:auto}
    .sip-yt-entry {cursor:pointer;background:none;border:0;color:white;vertical-align:top;padding:0}
    #movie_player .sip-yt-entry.ytp-button {display:inline-flex;align-items:center;justify-content:center;align-self:center;min-width:44px;height:100%;margin:0;line-height:normal}
    #movie_player .sip-yt-entry.ytp-button span {box-sizing:content-box}
    .sip-yt-entry span {color:white;font:600 13px/21px system-ui;display:inline-block;border:1.5px solid #fffd;border-radius:5px;padding:0 4px;text-shadow:0 1px 3px #000}
    .sip-yt-entry:is(:hover,[aria-expanded=true]) span {background:#fff;color:#181818;text-shadow:none}
    .sip-yt-entry.floating {position:absolute;top:12px;right:14px;z-index:62;background:#121214b8;border-radius:7px;padding:5px}
    .ytp-autohide .sip-yt-entry.floating:not(:focus) {opacity:0}
    .sip-yt-settings {position:absolute;bottom:min(14%,64px);right:12px;width:min(330px,calc(100% - 24px));
      height:auto;max-height:calc(100% - min(14%,64px) - 12px);display:flex;flex-direction:column;z-index:110;}
    .ad-showing .sip-yt-stage,.ad-showing .sip-yt-entry {display:none!important}
  `;
  (document.head ?? document.documentElement).appendChild(style);
}
