/**
 * [INPUT]: 合成封面窗口、延迟的首次读取和禁止网络的 macOS 环境。
 * [OUTPUT]: 核对并发读取合并、切台与返回后的复用。
 * [POS]: 只替换只读接口。使用真实封面组件。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

test("播客封面合并同址读取，换台后复用已取回的封面", async () => {
  const app = await open("./PodcastCover.tsx", { platform: "macos", network: {} });
  await app.waitFor("读取1次");
  await app.press("id:next");
  await app.waitFor("读取2次");
  await app.waitFor("已显示b.jpg");
  await app.press("id:release");
  await app.wait(30);
  expect(app.shows("已显示b.jpg")).toBe(true);
  await app.press("id:back");
  await app.waitFor("已显示a.jpg");
  expect(app.shows("读取2次")).toBe(true);
  expect(app.requests()).toEqual([]);
});
