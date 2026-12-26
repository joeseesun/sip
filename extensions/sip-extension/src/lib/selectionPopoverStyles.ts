/**
 * [INPUT]: floatingCard 的通用手势和图钉样式。
 * [OUTPUT]: 选区卡与短驻操作条共用的影子树样式。
 * [POS]: 仅控制网页选区界面。数据和事件留在控制器。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { FLOATING_CARD_CSS } from "./floatingCard.ts";

export const SELECTION_POPOVER_CSS = `
      ${FLOATING_CARD_CSS}
      :host { all: initial; }
      * { box-sizing: border-box; font-family: "Noto Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; }
      button:focus-visible, input:focus-visible, textarea:focus-visible {
        outline: 2px solid #e96f1a;
        outline-offset: 2px;
      }
      .pill {
        z-index: 1;
        pointer-events: auto;
        position: fixed;
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 3px;
        border-radius: 999px;
        border: 1px solid rgba(36, 31, 26, 0.14);
        background: #fffdf9;
        color: #241f1a;
        box-shadow: 0 8px 24px rgba(24, 18, 12, 0.14), 0 1px 3px rgba(24, 18, 12, 0.06);
      }
      .pill-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 26px;
        padding: 0 10px;
        border: none;
        border-radius: 999px;
        background: transparent;
        color: inherit;
        font-size: 12px;
        font-weight: 600;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.12s ease, color 0.12s ease;
      }
      .pill-btn svg { flex-shrink: 0; opacity: 0.84; }
      .pill-btn:hover { background: rgba(233, 111, 26, 0.1); color: #b54e0b; }
      .pill-btn:active { opacity: 0.75; }
      .pill-btn[data-pill-act="highlight"] svg { color: #d97706; opacity: 1; }
      .pill-btn[data-pill-act="ask"] svg { color: #e96f1a; opacity: 1; }
      .pill-sep {
        width: 1px;
        height: 14px;
        background: rgba(36, 31, 26, 0.12);
        flex-shrink: 0;
      }
      .pill [hidden] { display: none !important; }
      .pill.hl-dock {
        flex-direction: column;
        align-items: stretch;
        gap: 7px;
        border-radius: 14px;
        border: 1px solid rgba(36, 31, 26, 0.08);
        padding: 6px 8px 8px;
        min-width: 240px;
        max-width: min(360px, calc(100vw - 16px));
        box-shadow: 0 10px 28px rgba(24, 18, 12, 0.11), 0 1px 3px rgba(24, 18, 12, 0.05);
      }
      .hl-dock-row {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        min-height: 26px;
      }
      .hl-dock-status {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 0 8px 0 6px;
        font-size: 12px;
        font-weight: 600;
        color: #15803d;
        white-space: nowrap;
      }
      .hl-dock-btn {
        border: none;
        border-radius: 999px;
        background: transparent;
        color: #6d655c;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 550;
        height: 26px;
        padding: 0 8px;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 0.12s ease, color 0.12s ease, opacity 0.12s ease;
      }
      .hl-dock-btn:hover { background: rgba(36, 31, 26, 0.06); color: #241f1a; }
      .hl-dock-btn:active { opacity: 0.72; }
      .hl-dock-btn:disabled { opacity: 0.5; cursor: default; }
      .hl-dock-note {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 0 1px;
      }
      .pill-note-input {
        flex: 1;
        min-width: 224px;
        height: 30px;
        border-radius: 9px;
        border: 1px solid rgba(36, 31, 26, 0.08);
        background: rgba(36, 31, 26, 0.035);
        color: #241f1a;
        font-family: inherit;
        font-size: 12px;
        padding: 0 10px;
        outline: none;
        transition: border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease;
      }
      .pill-note-input::placeholder { color: rgba(36, 31, 26, 0.42); }
      .pill-note-input:hover {
        border-color: rgba(36, 31, 26, 0.14);
        background: rgba(36, 31, 26, 0.02);
      }
      .pill-note-input:focus {
        background: #fff;
        border-color: rgba(233, 111, 26, 0.38);
        box-shadow: 0 0 0 2.5px rgba(233, 111, 26, 0.1);
        outline: none;
      }
      .pill-note-input:focus-visible { outline: none; }
      .pill-note-save {
        flex-shrink: 0;
        height: 30px;
        padding: 0 12px;
        border: none;
        border-radius: 9px;
        background: #e96f1a;
        color: #fff;
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 0.12s ease, opacity 0.12s ease;
      }
      .pill-note-save:hover { background: #d96414; }
      .pill-note-save:active { opacity: 0.8; }
      .pill-note-save:disabled { opacity: 0.55; cursor: default; }
      .hl-dock-msg {
        font-size: 11.5px;
        padding: 0 6px 2px;
        color: #6d655c;
      }
      .hl-dock-msg.ok { color: #15803d; }
      .hl-dock-msg.err { color: #b45309; }
      .card {
        pointer-events: auto;
        position: fixed;
        width: 380px;
        max-width: calc(100vw - 20px);
        max-height: min(580px, calc(100vh - 20px));
        display: flex;
        flex-direction: column;
        border-radius: 16px;
        border: 1px solid rgba(36, 31, 26, 0.09);
        background: #fffdf9;
        color: #241f1a;
        box-shadow: 0 18px 44px rgba(20, 15, 10, 0.16), 0 2px 8px rgba(20, 15, 10, 0.06);
        overflow: hidden;
      }
      .card.card-term {
        width: 432px;
      }
      .card:focus, .card:focus-visible { outline: none; }
      @media (prefers-color-scheme: dark) {
        .pill { background: #23201c; color: #f5f2ed; border-color: rgba(255, 255, 255, 0.14); }
        .pill-btn:hover { background: rgba(233, 111, 26, 0.2); color: #ffab6e; }
        .pill-sep { background: rgba(255, 255, 255, 0.14); }
        .hl-dock-status, .hl-dock-msg.ok { color: #4ade80; }
        .hl-dock-msg.err { color: #fbbf24; }
        .pill.hl-dock { border-color: rgba(255, 255, 255, 0.09); }
        .hl-dock-btn { color: #bfb6ac; }
        .hl-dock-btn:hover { background: rgba(255, 255, 255, 0.09); color: #fff; }
        .pill-note-input { background: rgba(255, 255, 255, 0.055); color: #f5f2ed; border-color: rgba(255, 255, 255, 0.09); }
        .pill-note-input::placeholder { color: rgba(245, 242, 237, 0.42); }
        .pill-note-input:focus { background: rgba(255, 255, 255, 0.08); border-color: rgba(233, 111, 26, 0.48); box-shadow: 0 0 0 2.5px rgba(233, 111, 26, 0.16); }
        .card { background: #1e1c19; color: #f5f2ed; border-color: rgba(255, 255, 255, 0.11); box-shadow: 0 18px 44px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.28); }
        .box { background: rgba(255, 255, 255, 0.05) !important; border-color: rgba(255, 255, 255, 0.09) !important; }
        .chip { background: rgba(255, 255, 255, 0.07) !important; border-color: rgba(255, 255, 255, 0.1) !important; color: #e5dfd8 !important; }
        .btn-pri.is-done { background: rgba(74, 222, 128, 0.16) !important; color: #86efac !important; border-color: rgba(74, 222, 128, 0.3) !important; opacity: 1 !important; }
        .btn-sec { background: rgba(255, 255, 255, 0.08) !important; color: #f5f2ed !important; border-color: rgba(255, 255, 255, 0.12) !important; }
        .btn-sec:hover { background: rgba(255, 255, 255, 0.14) !important; }
        .btn-ghost { color: rgba(245, 242, 237, 0.72) !important; }
        .btn-ghost:hover:not(:disabled) { background: rgba(255, 255, 255, 0.09) !important; color: #fff !important; }
        .meta-btn { color: rgba(245, 242, 237, 0.56) !important; }
        .meta-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.08) !important; color: #f5f2ed !important; }
        .meta-btn.active { background: rgba(233, 111, 26, 0.22) !important; color: #ffab6e !important; }
        .engine-menu { background: #282521 !important; border-color: rgba(255, 255, 255, 0.1) !important; }
        .engine-opt { color: #c7bfb6 !important; }
        .engine-opt:hover { background: rgba(255, 255, 255, 0.08) !important; color: #fff !important; }
        .engine-opt.active { background: rgba(255, 255, 255, 0.12) !important; color: #fff !important; }
        .engine-check { border-color: rgba(255, 255, 255, 0.25) !important; }
        .engine-check.checked { background: #e96f1a !important; border-color: #e96f1a !important; }
        .orig-strip { background: rgba(255, 255, 255, 0.05) !important; border-color: rgba(255, 255, 255, 0.09) !important; color: #e5dfd8 !important; }
        .orig-strip:hover { background: rgba(255, 255, 255, 0.08) !important; }
        .orig-tag { background: rgba(255, 255, 255, 0.1) !important; color: #d6d0c9 !important; }
        .tr-stack { background: #1e1c19 !important; border-color: rgba(255, 255, 255, 0.1) !important; }
        .tr-block + .tr-block { border-color: rgba(255, 255, 255, 0.08) !important; }
        .tr-block.is-primary { background: rgba(233, 111, 26, 0.09) !important; }
        .vocab-bar { background: rgba(255, 255, 255, 0.04) !important; border-color: rgba(255, 255, 255, 0.09) !important; }
        .vocab-bar.is-due { background: rgba(233, 111, 26, 0.12) !important; border-color: rgba(233, 111, 26, 0.28) !important; }
        .vocab-toggle { color: rgba(245, 242, 237, 0.65) !important; }
        .vocab-toggle:hover { background: rgba(255, 255, 255, 0.08) !important; color: #f5f2ed !important; }
        .atlas-meta { border-color: rgba(255, 255, 255, 0.08) !important; }
        .atlas-tip { color: rgba(245, 242, 237, 0.64) !important; }
        .audio-pill.playing, .audio-pill.loading { background: rgba(233, 111, 26, 0.18) !important; color: #ffab6e !important; border-color: rgba(233, 111, 26, 0.42) !important; }
        .tr-adopt { background: rgba(255, 255, 255, 0.08) !important; color: #e5dfd8 !important; }
        .tr-adopt:hover { background: rgba(233, 111, 26, 0.22) !important; color: #ffab6e !important; }
        .tts-bar { background: rgba(233, 111, 26, 0.14) !important; border-color: rgba(233, 111, 26, 0.3) !important; color: #f5f2ed !important; }
        .tts-bar.err { background: rgba(239, 68, 68, 0.14) !important; border-color: rgba(248, 113, 113, 0.28) !important; color: #fca5a5 !important; }
        .tts-stop { color: #ffab6e !important; }
        .icon-btn.speaking { color: #ffab6e !important; background: rgba(233, 111, 26, 0.22) !important; }
        .followup-bar { background: rgba(255, 255, 255, 0.05) !important; border-color: rgba(255, 255, 255, 0.12) !important; }
        .followup-bar:focus-within { background: rgba(255, 255, 255, 0.08) !important; border-color: rgba(233, 111, 26, 0.6) !important; }
        .followup-send { background: rgba(255, 255, 255, 0.12) !important; color: rgba(245, 242, 237, 0.8) !important; }
        .followup-send.has-text, .followup-send:hover { background: #e96f1a !important; color: #fff !important; }
        .foot { border-color: rgba(255, 255, 255, 0.07) !important; }
        .fsrs-btn { background: rgba(255, 255, 255, 0.06) !important; color: #e5dfd8 !important; border-color: rgba(255, 255, 255, 0.12) !important; }
        .fsrs-btn:hover:not(:disabled) { background: rgba(233, 111, 26, 0.18) !important; color: #ffab6e !important; border-color: rgba(255, 171, 110, 0.42) !important; }
        .audio-pill { background: rgba(255, 255, 255, 0.08) !important; color: #efeae4 !important; border-color: rgba(255, 255, 255, 0.12) !important; }
        .ctx-item { background: rgba(255, 255, 255, 0.04) !important; border-color: rgba(255, 255, 255, 0.08) !important; }
        .hl-note-input { background: rgba(255, 255, 255, 0.06) !important; color: #f5f2ed !important; border-color: rgba(255, 255, 255, 0.09) !important; }
        .hl-note-input:focus { background: rgba(255, 255, 255, 0.09) !important; border-color: rgba(233, 111, 26, 0.48) !important; box-shadow: 0 0 0 2.5px rgba(233, 111, 26, 0.16) !important; }
        .hl-dot.active { border-color: #1e1c19 !important; box-shadow: 0 0 0 1.5px rgba(245, 242, 237, 0.72) !important; }
      }
      .head {
        position: relative;
        display: flex; flex-direction: column; gap: 4px;
        padding: 15px 15px 4px;
      }
      .icon-btn.speaking, .icon-btn.active { opacity: 1; color: #e96f1a; background: rgba(233, 111, 26, 0.12); }
      .font-btn {
        position: relative; width: 26px; font-size: 11.5px; font-weight: 700; letter-spacing: -0.02em;
      }
      .font-btn[data-tip]::after {
        content: attr(data-tip);
        position: absolute; top: calc(100% + 5px); right: 0;
        padding: 3px 7px; border-radius: 6px;
        background: #241f1a; color: #fffdf9;
        font-size: 10.5px; font-weight: 500; line-height: 1.3; letter-spacing: 0;
        white-space: nowrap; pointer-events: none;
        opacity: 0; transition: opacity 0.12s ease; z-index: 20;
      }
      .font-btn[data-tip]:hover::after, .font-btn[data-tip]:focus-visible::after { opacity: 1; }
      @media (prefers-color-scheme: dark) {
        .font-btn[data-tip]::after { background: #f5f2ed; color: #1e1c19; }
        .icon-btn.active { color: #ffab6e !important; background: rgba(233, 111, 26, 0.22) !important; }
      }
      .head-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .head-sub { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
      .title-row { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; flex-wrap: wrap; }
      .term { font-size: calc(18.5px * var(--pop-fs, 1)); font-weight: 700; word-break: break-word; letter-spacing: -0.015em; }
      .ipa-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
      .ipa { font-size: calc(12px * var(--pop-fs, 1)); font-family: ui-monospace, SFMono-Regular, monospace; opacity: 0.68; white-space: nowrap; }
      .audio-pill {
        border: 1px solid rgba(36, 31, 26, 0.12); background: #fff; color: #3d352e;
        border-radius: 999px; height: 24px; padding: 0 8px; font-size: calc(11.5px * var(--pop-fs, 1)); font-weight: 600; cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center; gap: 3.5px;
        transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
      }
      .audio-pill:hover { background: rgba(36, 31, 26, 0.05); border-color: rgba(36, 31, 26, 0.22); }
      .audio-pill:active { opacity: 0.78; }
      .audio-pill.loading { background: rgba(233, 111, 26, 0.09); border-color: rgba(233, 111, 26, 0.3); color: #b54e0b; }
      .audio-pill.loading .aud-spk { animation: pop-aud-pulse 0.9s ease-in-out infinite; }
      .audio-pill.playing { background: rgba(233, 111, 26, 0.11); border-color: rgba(233, 111, 26, 0.42); color: #b54e0b; }
      .audio-pill:disabled { opacity: 0.55; cursor: default; }
      .aud-ico {
        width: 11px; height: 11px; flex-shrink: 0;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .aud-spk { display: inline-flex; align-items: center; justify-content: center; }
      .audio-pill.playing .aud-spk { display: none; }
      .aud-eq {
        display: none; align-items: flex-end; justify-content: center;
        gap: 1.5px; width: 11px; height: 10px;
      }
      .audio-pill.playing .aud-eq { display: inline-flex; }
      .aud-eq span {
        width: 2px; height: 100%; border-radius: 999px;
        background: currentColor; transform-origin: center bottom;
        animation: pop-eq-bar 0.85s ease-in-out infinite;
      }
      .aud-eq span:nth-child(1) { animation-delay: 0s; }
      .aud-eq span:nth-child(2) { animation-delay: 0.18s; }
      .aud-eq span:nth-child(3) { animation-delay: 0.36s; }
      @keyframes pop-eq-bar {
        0%, 100% { transform: scaleY(0.28); }
        50% { transform: scaleY(0.96); }
      }
      @keyframes pop-aud-pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.35; }
      }
      @media (prefers-reduced-motion: reduce) {
        .audio-pill.loading .aud-spk, .aud-eq span { animation: none; }
        .aud-eq span:nth-child(1) { transform: scaleY(0.55); }
        .aud-eq span:nth-child(2) { transform: scaleY(0.95); }
        .aud-eq span:nth-child(3) { transform: scaleY(0.65); }
      }
      .icon-btn {
        border: none; background: transparent; color: inherit; opacity: 0.6; cursor: pointer;
        width: 24px; height: 24px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center;
        flex-shrink: 0; transition: background-color 0.12s ease, opacity 0.12s ease;
      }
      .icon-btn:hover { opacity: 1; background: rgba(36, 31, 26, 0.06); }
      .icon-btn:active { opacity: 0.72; }
      .tr-meta {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        margin-top: 2px;
      }
      .tr-meta-left { display: inline-flex; align-items: center; gap: 2px; min-width: 0; }
      .meta-btn {
        height: 24px; padding: 0 6px; border: none; border-radius: 7px;
        background: transparent; color: rgba(36, 31, 26, 0.56);
        font-size: 11.5px; font-weight: 500; cursor: pointer;
        display: inline-flex; align-items: center; gap: 4px; white-space: nowrap;
        transition: background-color 0.12s ease, color 0.12s ease;
      }
      .meta-btn.icon-only { width: 24px; padding: 0; justify-content: center; }
      .meta-btn:hover:not(:disabled) { background: rgba(36, 31, 26, 0.06); color: #241f1a; }
      .meta-btn:active:not(:disabled) { opacity: 0.72; }
      .meta-btn.active { background: rgba(233, 111, 26, 0.1); color: #b54e0b; }
      .meta-btn:disabled { opacity: 0.45; cursor: default; }
      .engine-menu {
        margin-top: 2px; padding: 6px; border-radius: 11px;
        background: #faf6f0; border: 1px solid rgba(36, 31, 26, 0.09);
        display: flex; flex-direction: column; gap: 5px;
      }
      .engine-menu-hint { font-size: 10.5px; opacity: 0.6; padding: 0 3px; }
      .engine-menu-grid { display: flex; flex-wrap: wrap; gap: 4px; }
      .engine-opt {
        border: 1px solid transparent; background: transparent; color: #5c534a;
        font-size: 11.5px; font-weight: 500; padding: 4px 8px; border-radius: 7px;
        display: inline-flex; align-items: center; gap: 5px;
        cursor: pointer; transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
      }
      .engine-opt:hover { background: rgba(36, 31, 26, 0.06); color: #241f1a; }
      .engine-opt.active { background: #fff; color: #241f1a; font-weight: 600; border-color: rgba(36, 31, 26, 0.08); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05); }
      .engine-opt[aria-disabled="true"] { cursor: default; }
      .engine-check {
        width: 13px; height: 13px; border-radius: 4px; flex-shrink: 0;
        border: 1.5px solid rgba(36, 31, 26, 0.25); background: transparent;
        display: inline-flex; align-items: center; justify-content: center; color: #fff;
      }
      .engine-check.checked { background: #e96f1a; border-color: #e96f1a; }
      .meta-btn.ok { color: #15803d; }
      .orig-strip {
        width: 100%; border: 1px solid rgba(36, 31, 26, 0.08); background: #f8f4ee;
        color: inherit; border-radius: 9px; padding: 5px 8px; cursor: pointer;
        display: flex; align-items: center; gap: 6px; text-align: left;
        transition: background-color 0.12s ease, border-color 0.12s ease;
      }
      .orig-strip:hover { background: #f2ece3; border-color: rgba(36, 31, 26, 0.14); }
      .orig-strip.expanded { align-items: flex-start; padding: 7px 9px; }
      .orig-tag {
        flex-shrink: 0; padding: 1px 5px; border-radius: 4px;
        background: rgba(36, 31, 26, 0.08); color: #5c534a;
        font-size: 10px; font-weight: 600; line-height: 1.4;
      }
      .orig-preview {
        flex: 1; min-width: 0; font-size: 11.8px; line-height: 1.48; opacity: 0.78;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .orig-strip.expanded .orig-preview { white-space: pre-wrap; overflow: visible; word-break: break-word; opacity: 0.88; }
      .orig-chevron { flex-shrink: 0; opacity: 0.5; margin-top: 2px; transition: transform 0.15s ease; }
      .orig-strip.expanded .orig-chevron { transform: rotate(180deg); }
      .tr-stack {
        display: flex; flex-direction: column;
        border-radius: 11px; border: 1px solid rgba(36, 31, 26, 0.09);
        background: #fffdf9; overflow: hidden;
      }
      .tr-block {
        padding: 9px 11px; background: transparent; border: none;
        display: flex; flex-direction: column; gap: 4px;
      }
      .tr-block + .tr-block { border-top: 1px solid rgba(36, 31, 26, 0.07); }
      .tr-block.is-primary { background: rgba(233, 111, 26, 0.045); }
      .instant-dict { display: flex; flex-direction: column; gap: 5px; padding: 2px 0; }
      .instant-meta { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; opacity: 0.6; }
      .dict-inline { display: flex; flex-direction: column; gap: 3px; }
      .dict-meaning { font-size: calc(14px * var(--pop-fs, 1)); line-height: 1.6; }
      .atlas-meta {
        display: flex; flex-direction: column; gap: 9px;
        padding-top: 9px; border-top: 1px solid rgba(36, 31, 26, 0.07);
      }
      .atlas-sec-lbl { font-size: calc(11.5px * var(--pop-fs, 1)); font-weight: 600; opacity: 0.58; }
      .coll-list { display: flex; flex-direction: column; gap: 5px; }
      .coll-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 10px; font-size: calc(13.5px * var(--pop-fs, 1)); line-height: 1.54; }
      .coll-en { font-weight: 600; color: inherit; }
      .coll-zh { font-size: calc(13px * var(--pop-fs, 1)); opacity: 0.72; }
      .atlas-tip { font-size: calc(13px * var(--pop-fs, 1)); line-height: 1.58; color: rgba(36, 31, 26, 0.72); }
      .tr-block-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .tr-block-title { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
      .tr-block-acts { display: inline-flex; align-items: center; gap: 1px; flex-shrink: 0; }
      .tr-picked { font-size: 10px; font-weight: 600; color: #b54e0b; }
      .tr-adopt {
        border: none; background: rgba(36, 31, 26, 0.06); color: #5c534a;
        border-radius: 5px; padding: 1px 6px; font-size: 10px; font-weight: 600; cursor: pointer;
        transition: background-color 0.12s ease, color 0.12s ease;
      }
      .tr-adopt:hover { background: rgba(233, 111, 26, 0.12); color: #b54e0b; }
      .tr-block-body { font-size: calc(14px * var(--pop-fs, 1)); line-height: 1.6; }
      .tr-block-text { font-size: calc(14px * var(--pop-fs, 1)); line-height: 1.6; color: inherit; opacity: 0.92; }
      .tr-loading { display: flex; align-items: center; gap: 6px; font-size: 12px; }
      .tr-err { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11.8px; color: #c2410c; }
      .tts-bar {
        display: flex; align-items: center; gap: 7px;
        padding: 6px 9px; border-radius: 9px;
        background: rgba(233, 111, 26, 0.08); border: 1px solid rgba(233, 111, 26, 0.2);
        font-size: 11.5px; color: #7c3508;
      }
      .tts-bar.err { background: rgba(220, 38, 38, 0.08); border-color: rgba(220, 38, 38, 0.22); color: #b91c1c; }
      .tts-btn {
        width: 20px; height: 20px; border: none; border-radius: 999px;
        background: #e96f1a; color: #fff; cursor: pointer; flex-shrink: 0;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .tts-btn:active { opacity: 0.8; }
      .tts-label { white-space: nowrap; font-weight: 500; }
      .tts-progress { flex: 1; min-width: 28px; height: 3px; border-radius: 999px; background: rgba(233, 111, 26, 0.2); overflow: hidden; }
      .tts-progress i { display: block; height: 100%; background: #e96f1a; border-radius: 999px; transition: width 0.16s ease; }
      .tts-stop {
        margin-left: auto; border: none; background: transparent; color: #b54e0b;
        font-size: 11px; font-weight: 600; cursor: pointer; padding: 1px 4px; border-radius: 5px;
      }
      .tts-stop:hover { background: rgba(233, 111, 26, 0.12); }
      .head, .foot { flex-shrink: 0; }
      .body { min-height: 0; padding: 10px 16px 12px; overflow-y: auto; overflow-wrap: anywhere; display: flex; flex-direction: column; gap: 9px; font-size: calc(13.5px * var(--pop-fs, 1)); line-height: 1.6; }
      .body:focus-visible { outline: 2px solid #e96f1a; outline-offset: -2px; }
      .body > * { flex-shrink: 0; }
      .vocab-bar {
        display: flex; flex-direction: column; gap: 6px;
        padding: 7px 10px; border-radius: 10px;
        background: rgba(36, 31, 26, 0.035); border: 1px solid rgba(36, 31, 26, 0.08);
        font-size: 11.5px;
      }
      .vocab-bar.is-due { background: rgba(233, 111, 26, 0.075); border-color: rgba(233, 111, 26, 0.22); }
      .vocab-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .vocab-label { color: inherit; opacity: 0.78; font-weight: 500; font-size: 11.5px; }
      .vocab-bar.is-due .vocab-label { color: #b54e0b; opacity: 1; font-weight: 600; }
      .vocab-toggle {
        border: none; background: transparent; color: rgba(36, 31, 26, 0.62);
        font-size: 11px; font-weight: 500; cursor: pointer; padding: 2px 6px; border-radius: 6px;
        display: inline-flex; align-items: center; gap: 3px;
        transition: background-color 0.12s ease, color 0.12s ease;
      }
      .vocab-toggle:hover { background: rgba(36, 31, 26, 0.06); color: #241f1a; }
      .vocab-toggle[aria-expanded="true"] .orig-chevron { transform: rotate(180deg); }
      .vocab-done { font-size: 11px; color: #15803d; font-weight: 600; }
      .sense-row { display: flex; gap: 10px; align-items: flex-start; }
      .atlas-img {
        width: 74px; height: 74px; border-radius: 10px; object-fit: cover; flex-shrink: 0;
        border: 1px solid rgba(36, 31, 26, 0.1); background: #f3ede4;
      }
      .box {
        padding: 10px 12px; border-radius: 10px; background: #f8f4ee; border: 1px solid rgba(36, 31, 26, 0.07);
        display: flex; flex-direction: column; gap: 7px;
      }
      .compare-head, .saved-choice { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
      .compare-head .badge { align-self: center; }
      .saved-choice span { flex:1 1 120px; min-width:0; overflow-wrap:anywhere; }
      .badge-row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; }
      .badge {
        display: inline-block; padding: 1.5px 6.5px; border-radius: 5px; font-size: calc(11px * var(--pop-fs, 1)); font-weight: 600;
        background: rgba(233, 111, 26, 0.14); color: #b54e0b; align-self: flex-start;
      }
      .badge.neutral { background: rgba(36, 31, 26, 0.07); color: inherit; opacity: 0.85; }
      .badge.blue { background: rgba(37, 99, 235, 0.12); color: #1d4ed8; }
      .main-tr { font-size: calc(16px * var(--pop-fs, 1)); line-height: 1.64; font-weight: 500; letter-spacing: -0.005em; }
      .muted { opacity: 0.68; font-size: calc(12.5px * var(--pop-fs, 1)); }
      .orig-text { font-size: calc(13px * var(--pop-fs, 1)); line-height: 1.55; opacity: 0.82; }
      .chips { display: flex; flex-wrap: wrap; gap: 5px; }
      .chip {
        padding: 3px 8px; border-radius: 6px; font-size: calc(12px * var(--pop-fs, 1));
        background: rgba(36, 31, 26, 0.05); border: 1px solid rgba(36, 31, 26, 0.08);
      }
      .chip.trunk { background: rgba(245, 158, 11, 0.16); border-color: rgba(217, 119, 6, 0.35); }
      .chip.mono { font-family: ui-monospace, SFMono-Regular, monospace; font-size: calc(12px * var(--pop-fs, 1)); }
      .ctx-toggle {
        border: 1px solid rgba(36, 31, 26, 0.1); background: transparent; color: inherit;
        border-radius: 9px; padding: 5px 10px; font-size: 11.5px; font-weight: 600;
        display: flex; align-items: center; justify-content: space-between; cursor: pointer;
      }
      .ctx-toggle:hover { background: rgba(36, 31, 26, 0.05); }
      .ctx-list { display: flex; flex-direction: column; gap: 6px; }
      .ctx-item {
        padding: 7px 9px; border-radius: 9px; background: #faf7f2;
        border: 1px solid rgba(36, 31, 26, 0.07); display: flex; flex-direction: column; gap: 3px;
        font-size: calc(12.5px * var(--pop-fs, 1));
      }
      .ctx-meta { display: flex; align-items: center; gap: 5px; font-size: calc(10.5px * var(--pop-fs, 1)); opacity: 0.72; }
      .ctx-thumb {
        margin-top: 4px; width: 136px; height: 76px; border-radius: 6px; object-fit: cover;
        border: 1px solid rgba(36, 31, 26, 0.1);
      }
      .tip-context { font-size: calc(13.5px * var(--pop-fs, 1)); line-height: 1.58; }
      .tip-item { display: flex; flex-direction: column; gap: 3px; font-size: calc(13.5px * var(--pop-fs, 1)); line-height: 1.62; }
      .saved-banner {
        display: flex; flex-direction: column; gap: 6px;
        padding: 8px 10px; border-radius: 10px;
        background: rgba(21, 128, 61, 0.09); border: 1px solid rgba(21, 128, 61, 0.24);
        font-size: 11.5px;
      }
      .saved-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; color: #15803d; font-weight: 600; }
      .saved-head button { min-height: 22px; font-size: 11px; }
      @media (prefers-color-scheme: dark) {
        .saved-head { color: #85d9a5; }
      }
      .foot {
        display: flex; flex-direction: column; gap: 8px;
        padding: 8px 14px 12px; border-top: 1px solid rgba(36, 31, 26, 0.06);
      }
      .followup-bar {
        display: flex; align-items: center; gap: 6px;
        padding: 4px 5px 4px 11px; border-radius: 11px;
        border: 1px solid rgba(36, 31, 26, 0.11); background: #faf7f2;
        transition: border-color 0.12s ease, background-color 0.12s ease;
      }
      .followup-bar:focus-within { border-color: rgba(233, 111, 26, 0.55); background: #fff; }
      .followup-input {
        flex: 1; min-width: 0; border: none; outline: none; background: transparent;
        color: inherit; font-size: 12px; line-height: 1.4; padding: 2px 0;
      }
      .followup-input:focus-visible { outline: none; }
      .followup-input::placeholder { color: rgba(36, 31, 26, 0.42); }
      @media (prefers-color-scheme: dark) {
        .followup-input::placeholder { color: rgba(245, 242, 237, 0.4); }
      }
      .followup-send {
        width: 24px; height: 24px; border: none; border-radius: 8px;
        background: rgba(36, 31, 26, 0.07); color: rgba(36, 31, 26, 0.68);
        display: inline-flex; align-items: center; justify-content: center;
        cursor: pointer; flex-shrink: 0;
        transition: background-color 0.12s ease, color 0.12s ease;
      }
      .followup-send.has-text, .followup-send:hover { background: #e96f1a; color: #fff; }
      .followup-send:active { opacity: 0.82; }
      .foot-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
      .foot-group { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
      .btn-pri, .btn-sec, .btn-ghost {
        border-radius: 8px; padding: 5px 10px; font-size: 11.5px; font-weight: 600; cursor: pointer;
        border: 1px solid transparent; transition: opacity 0.12s ease, background-color 0.12s ease, color 0.12s ease;
        display: inline-flex; align-items: center; gap: 4px;
      }
      .btn-pri { background: #e96f1a; color: #fff; }
      .btn-pri:hover { background: #d56213; }
      .btn-pri:active { opacity: 0.82; }
      .btn-pri:disabled { opacity: 0.55; cursor: default; }
      .btn-pri.is-done { background: rgba(21, 128, 61, 0.12); color: #15803d; border-color: rgba(21, 128, 61, 0.25); opacity: 1; }
      .btn-sec { background: #f2ede6; color: #2d2721; border-color: rgba(36, 31, 26, 0.1); }
      .btn-sec:hover { background: #e8e1d7; }
      .btn-sec:active { opacity: 0.78; }
      .btn-sec:disabled { opacity: 0.55; cursor: default; }
      .btn-ghost {
        background: transparent; color: rgba(36, 31, 26, 0.72); font-weight: 500; padding: 5px 8px;
      }
      .btn-ghost:hover:not(:disabled) { background: rgba(36, 31, 26, 0.06); color: #241f1a; }
      .btn-ghost:active:not(:disabled) { opacity: 0.75; }
      .btn-ghost:disabled { opacity: 0.45; cursor: default; }
      .fsrs-row { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; width: 100%; }
      .fsrs-btn {
        border: 1px solid rgba(36, 31, 26, 0.11); background: #fff; color: #3a322b;
        border-radius: 7px; padding: 5px 2px; font-size: 11.5px; font-weight: 500; cursor: pointer;
        transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
      }
      .fsrs-btn:hover:not(:disabled) { background: rgba(233, 111, 26, 0.09); border-color: rgba(233, 111, 26, 0.35); color: #b54e0b; }
      .fsrs-btn:active:not(:disabled) { opacity: 0.78; }
      .fsrs-btn:disabled { opacity: 0.55; cursor: default; }
      .foot .hl-bar { width: auto; }
      .hl-bar { display: flex; align-items: center; gap: 6px; width: 100%; }
      .hl-dot {
        width: 16px; height: 16px; border-radius: 999px; border: 1.5px solid rgba(36, 31, 26, 0.08); cursor: pointer; padding: 0;
        flex-shrink: 0; transition: box-shadow 0.12s ease, border-color 0.12s ease;
      }
      .hl-dot.active { border-color: #fffdf9; box-shadow: 0 0 0 1.5px rgba(36, 31, 26, 0.45); }
      .hl-note-input {
        flex: 1; min-width: 0; border-radius: 8px; border: 1px solid rgba(36, 31, 26, 0.08);
        background: rgba(36, 31, 26, 0.03); color: inherit; padding: 5px 9px; font-size: 11.5px;
        outline: none; transition: border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease;
      }
      .hl-note-input:focus {
        background: #fff; border-color: rgba(233, 111, 26, 0.38);
        box-shadow: 0 0 0 2.5px rgba(233, 111, 26, 0.1); outline: none;
      }
      .hl-note-input:focus-visible { outline: none; }
      .spinner {
        display: inline-block; width: 11px; height: 11px; border-radius: 999px;
        border: 2px solid rgba(233, 111, 26, 0.25); border-top-color: #e96f1a;
        animation: spin 0.7s linear infinite; vertical-align: -1px;
      }
      @keyframes spin { to { transform: rotate(360deg); } }
    `;
