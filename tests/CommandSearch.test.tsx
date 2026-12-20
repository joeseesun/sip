/**
 * [INPUT]: SubscriptionManagement 的离线账户、播客与频道检索。
 * [OUTPUT]: 验证增量结果、失败重试、键盘目标与视口滚动。
 * [POS]: Cmd+K 的跨来源回归。用测试时钟控制各来源的返回顺序。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

const input = "id:command-input";
const podcast = "id:cmd-card-media-feeds.megaphone.fm/latentspace";
async function openSearch() {
  const app = await open("./SubscriptionManagement.tsx", { platform: "macos", locale: "zh-CN", clock: {} });
  await app.setViewport(980, 640);
  await app.waitFor("id:sidebar-cmd-btn");
  await app.press("id:sidebar-cmd-btn");
  await app.waitFor(input);
  return app;
}

test("首个下方向键选中第一条命令，向上回绕至末项", async () => {
  using app = await openSearch();
  await app.keyboard.press("down");
  expect(app.accessibility("id:nav-inbox")?.selected).toBe(true);
  await app.keyboard.press("up");
  expect(app.accessibility("id:act-manage-subscriptions")?.selected).toBe(true);
});

test("快来源不等慢来源，迟到的视频结果不改变已选播客", async () => {
  using app = await openSearch();
  await app.type(input, "latent-slow");
  await app.wait(400);
  expect(app.shows("text:Latent Space Podcast")).toBe(true);
  expect(app.shows("text:远端访谈频道")).toBe(false);
  await app.keyboard.press("down");
  expect(app.accessibility(podcast)?.selected).toBe(true);
  await app.wait(1500);
  await app.waitFor("text:远端访谈频道");
  expect(app.accessibility(podcast)?.selected).toBe(true);
  await app.keyboard.press("up");
  expect(app.accessibility("id:cmd-card-media-example.org/channel")?.selected).toBe(true);
});

test("只重试失败的频道，保留成功结果和输入", async () => {
  using app = await openSearch();
  await app.type(input, "latent-retry");
  await app.waitFor("id:cmd-retry-sources");
  expect(app.shows("text:Latent Space Podcast")).toBe(true);
  await app.press("id:cmd-retry-sources");
  await app.waitFor("text:远端访谈频道");
  expect(app.value(input)).toBe("latent-retry");
  expect(app.shows("id:cmd-source-error")).toBe(false);
  expect(app.shows("text:重复拉取了成功来源")).toBe(false);
  expect(app.count("text:Latent Space Podcast")).toBe(1);
});

test("键盘跳到结果末行时整个选中卡片可见，回绕后重新显示第一行", async () => {
  using app = await openSearch();
  await app.type(input, "雷军");
  await app.waitFor("id:cmd-scope-social");
  await app.press("id:cmd-scope-social");
  await app.waitFor("id:cmd-scope-expand-more");
  await app.press("id:cmd-scope-expand-more");
  const last = "id:cmd-card-soc-x-x-extra-8";
  const first = "id:cmd-card-soc-weibo-wb-1749127163";
  expect(app.layout(last)?.clipped).toBe(true);
  await app.keyboard.press("up");
  await app.wait(60);
  expect(app.accessibility(last)?.selected).toBe(true);
  expect(app.layout(last)?.clipped).toBe(false);
  await app.keyboard.press("down");
  await app.wait(60);
  expect(app.accessibility(first)?.selected).toBe(true);
  expect(app.layout(first)?.clipped).toBe(false);
});
