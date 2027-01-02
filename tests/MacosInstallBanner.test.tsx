/**
 * [INPUT]: MacosInstallBanner.tsx 合成 macOS 安装状态，以及 nsh/test 的 open。
 * [OUTPUT]: 验证关于页的 macOS 安装提示只在 macOS 平台展示。
 * [POS]: 回归设置页关于与更新的平台隔离。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, open, test } from "nsh/test";

for (const platform of ["macos", "windows"] as const) {
  test(`关于页的 macOS 安装提示只在 macOS 展示 · ${platform}`, async () => {
    using app = await open("./MacosInstallBanner.tsx", {
      platform,
      locale: "zh-CN",
      width: 980,
      height: 850,
    });
    await app.waitFor("id:about-auto-download-switch");
    await app.waitFor("text:问题排查与诊断");
    expect(Boolean(app.layout("id:about-macos-install-banner"))).toBe(platform === "macos");
  });
}
