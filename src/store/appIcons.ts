/**
 * [INPUT]: sipApi 读取本机图鉴。六张 PNG 对应原生端固定编号。
 * [OUTPUT]: 提供应用标志、解锁进度、启动恢复与选择操作。
 * [POS]: 设置图鉴和各窗口标志共享同一选择。串行化启动与切换。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal } from "nsh";
import { sipApi, type IconShelf, type AppIconId } from "../api/client";
import orange from "../../assets/sip-logo.png";
import classic from "../../assets/app-icons/classic.png";
import apricot from "../../assets/app-icons/apricot.png";
import porcelain from "../../assets/app-icons/porcelain.png";
import straw from "../../assets/app-icons/straw.png";
import blocks from "../../assets/app-icons/blocks.png";

export const marks = { orange, classic, apricot, porcelain, straw, blocks };
export const iconIds = Object.keys(marks) as AppIconId[];
export const activeIcon = signal<AppIconId>("orange");
export const activeMark = () => marks[activeIcon()];
export const shelf = signal<IconShelf | null>(null);
export const pendingIcon = signal(false);
export const iconFailed = signal(false);

let writes = Promise.resolve();
export function updateIcons(action: "restore" | "collection" | AppIconId) {
  pendingIcon.set(true);
  iconFailed.set(false);
  const task = writes.then(async () => {
    const result = await sipApi.appIcons(action);
    if (!iconIds.includes(result.selected)) throw new Error("Unknown app icon");
    activeIcon.set(result.selected);
    if (action !== "restore") shelf.set(result);
  });
  const done = task.catch(() => {
    if (writes === done) iconFailed.set(true);
  }).finally(() => {
    if (writes === done) pendingIcon.set(false);
  });
  writes = done;
  return done;
}
