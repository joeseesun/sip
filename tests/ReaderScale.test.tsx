/**
 * [INPUT]: ReaderScale 和 Player 提供侧栏、阅读器与播放器。
 * [OUTPUT]: 验证订阅行复用、分组分页、窄窗列宽与快捷键。
 * [POS]: 用可重复的渲染工作量检查退化。耗时留给单独的性能对照。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

function openReader(storage: Record<string, string> = {}) {
  return open("./ReaderScale.tsx", {
    clock: {}, locale: "zh-CN", platform: "macos", width: 1380, height: 860,
    storage: { "audit.size": "1000", ...storage },
  });
}

const first = "id:sidebar-member-rss:feed-0";
const last = "id:sidebar-member-rss:feed-999";
const sidebar = "id:sidebar-scroll";
const editLast = "id:sidebar-edit-sub-feed-999";

test("千条订阅只挂载视口附近的行，滚到末尾能选中正确的来源", async () => {
  using app = await openReader();
  await app.waitFor("text:河畔观察手记 · 1 篇");
  await app.waitFor(first);
  expect(app.texts().filter(t => t.startsWith("阅读来源 ")).length).toBeLessThan(150);
  expect(app.shows(last)).toBe(false);
  await app.keyboard.press("j");
  await app.waitFor("text:河畔观察手记 · 2 篇");
  await app.scroll(sidebar, 50000);
  await app.waitFor(last);
  expect(app.accessibility(last)?.label).toBe("阅读来源 999");
  await app.press(last);
  expect(app.accessibility(last)?.selected).toBe(true);
  await app.scroll(sidebar, -50000);
  await app.waitFor(first);
  expect(app.accessibility(first)?.selected).toBe(false);
  await app.press(first);
  await app.waitFor("text:河畔观察手记 · 1 篇");
  expect(app.accessibility(first)?.selected).toBe(true);
});

test("千条订阅编辑时隐藏末项，重开编辑仍可恢复该项", async () => {
  using app = await openReader();
  await app.waitFor("text:河畔观察手记 · 1 篇");
  for (const checked of [true, false]) {
    await app.press("id:sidebar-edit-btn");
    await app.waitFor("id:sidebar-edit-done-btn");
    expect(app.texts().filter(t => t.startsWith("阅读来源 ")).length).toBeLessThan(150);
    if (!app.shows(editLast)) await app.scroll(sidebar, 50000);
    await app.waitFor(editLast);
    expect(app.accessibility(editLast)?.checked).toBe(String(checked));
    await app.press(editLast);
    expect(app.accessibility(editLast)?.checked).toBe(String(!checked));
    await app.press("id:sidebar-edit-done-btn");
    if (!app.shows("id:sidebar-member-rss:feed-998")) await app.scroll(sidebar, 50000);
    await app.waitFor("id:sidebar-member-rss:feed-998");
    expect(app.shows(last)).toBe(!checked);
  }
});

for (const group of ["folder", "kind"]) {
  test("大分组展开和再次折叠后不遗留订阅行 " + group, async () => {
    using app = await openReader({ "audit.group": group });
    const toggle = group === "folder" ? "id:sidebar-folder-toggle-0" : "id:sidebar-kind-group-article";
    await app.waitFor(toggle);
    if (group === "folder") await app.press(toggle);
    await app.waitFor(first);
    expect(app.shows(last)).toBe(false);
    await app.scroll(sidebar, 50000);
    await app.waitFor(last);
    await app.scroll(sidebar, -50000);
    await app.waitFor(first);
    await app.press(toggle);
    expect(app.shows(first)).toBe(false);
    expect(app.shows(last)).toBe(false);
  });
}

for (const group of ["mixed", "audio"]) {
  test("混合或纯视听分组能从首屏连续加载到末集 " + group, async () => {
    using app = await openReader({ "audit.group": group, "audit.size": "12" });
    await app.waitFor("text:我的频道");
    await app.press("text:我的频道");
    if (group === "mixed") {
      await app.waitFor("id:stream-modality-media");
      await app.press("id:stream-modality-media");
    }
    await app.waitFor("text:组内节目 1");
    await app.waitFor("text:80 集");
    expect(app.shows("text:组外节目 1")).toBe(false);
    await app.scroll("id:media-stream-list", 15000);
    await app.waitFor("text:125 集");
    await app.scroll("id:media-stream-list", 15000);
    await app.waitFor("text:组内节目 125");
    expect(app.shows("id:media-load-more-btn")).toBe(false);
    await app.press("text:组内节目 125");
    await app.waitUntil(() => app.count("text:组内节目 125") >= 2);
  });
}

test("极宽偏好下打开笔记，收起导航与伴读均可还原宽窗布局", async () => {
  using app = await openReader({ "audit.wide": "1", "audit.size": "16" });
  await app.setViewport(1680, 900);
  await app.waitFor("text:河畔观察手记 · 1 篇");
  const width = (id: string) => app.layout("id:" + id)?.width ?? 0;
  await app.keyboard.press("h");
  await app.waitFor("id:article-inspector");
  await app.wait(60);
  expect(width("sidebar-expanded")).toBe(320);
  expect(width("stream-column")).toBe(460);
  expect(width("article-inspector")).toBe(480);
  await app.setViewport(980, 640);
  await app.wait(80);
  expect(width("article-column")).toBeGreaterThanOrEqual(396);
  expect(width("stream-column")).toBeGreaterThanOrEqual(250);
  expect(width("article-inspector")).toBeGreaterThanOrEqual(310);
  for (const id of ["article-navigation", "article-typography", "article-more", "article-inspector-close"]) {
    expect(app.layout("id:" + id)?.clipped).toBe(false);
  }
  expect(app.shows("id:sidebar-expanded")).toBe(false);
  await app.press("id:article-navigation");
  await app.waitFor("id:navigation-drawer");
  await app.keyboard.press("escape");
  expect(app.shows("id:navigation-drawer")).toBe(false);
  expect(app.shows("id:article-inspector")).toBe(true);
  await app.keyboard.press("escape");
  expect(app.shows("id:article-inspector")).toBe(false);
  expect(width("article-column")).toBeGreaterThanOrEqual(396);
  await app.setViewport(1680, 900);
  await app.keyboard.press("h");
  await app.wait(60);
  expect(width("sidebar-expanded")).toBe(320);
  expect(width("stream-column")).toBe(460);
  expect(width("article-inspector")).toBe(480);
});

test("窄窗保留播放与字幕操作，右方括号切换字幕栏", async () => {
  using app = await open("./Player.tsx", { locale: "zh-CN", platform: "macos", clock: {} });
  await app.setViewport(980, 640);
  await app.waitFor("id:media-companion");
  await app.wait(60);
  expect(app.layout("id:media-stage")!.width).toBeGreaterThanOrEqual(380);
  expect(app.layout("id:media-companion")!.width).toBeGreaterThanOrEqual(290);
  expect(app.layout("id:media-companion")!.clipped).toBe(false);
  await app.press("id:media-navigation");
  await app.waitFor("id:navigation-drawer");
  await app.press("id:navigation-scrim");
  await app.keyboard.press("]");
  expect(app.shows("id:media-companion")).toBe(false);
  await app.keyboard.press("]");
  await app.waitFor("id:media-companion");
  expect(app.shows("id:media-play-toggle")).toBe(true);
});
