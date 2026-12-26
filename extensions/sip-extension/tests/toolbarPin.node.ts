/**
 * [INPUT]: 模拟 Chrome 安装事件、工具栏回执和开页失败。
 * [OUTPUT]: 核实仅新装时按需引导。排除升级、已固定及 Safari。
 * [POS]: 与 toolbar_pin_e2e.py 的浏览器实际固定测试互补。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerPinGuide } from "../src/lib/toolbarPin.ts";

test("Chrome 只在首次安装且未固定时自动引导，Safari 不注册监听", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  });
  let mv = 2;
  let pinned: boolean | undefined = false;
  let listener: ((info: {reason: string}) => Promise<void>) | undefined;
  const opened: string[] = [];
  const chrome = {
    runtime: {
      getManifest: () => ({ manifest_version: mv }),
      getURL: (file: string) => "chrome-extension://sip/" + file,
      onInstalled: { addListener(fn: typeof listener) { listener = fn; } },
    },
    action: { async getUserSettings() {
      if (pinned === undefined) throw new Error("unavailable");
      return { isOnToolbar: pinned };
    } },
    tabs: { async create({ url }: { url: string }) {
      opened.push(url);
      if (opened.length > 1) throw new Error("restricted");
    } },
  };
  Object.defineProperty(globalThis, "chrome", { value: chrome, configurable: true });
  registerPinGuide();
  assert.equal(typeof listener, "undefined");
  mv = 3;
  registerPinGuide();
  assert.ok(listener);
  for (const reason of ["chrome_update", "update", "shared_module_update"]) await listener({reason});
  pinned = true;
  await listener({ reason: "install" });
  assert.deepEqual(opened, []);
  pinned = false;
  await listener({ reason: "install" });
  assert.deepEqual(opened, ["chrome-extension://sip/welcome.html"]);
  pinned = undefined;
  await listener({ reason: "install" });
  assert.equal(opened.length, 2);
});
