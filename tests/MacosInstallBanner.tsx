/**
 * [INPUT]: SettingsAboutSection 与合成 macOS 安装状态。使用固定路径，不访问真实安装目录。
 * [OUTPUT]: 在指定平台渲染关于页，用于验证 macOS 安装提示的平台隔离。
 * [POS]: MacosInstallBanner.test.tsx 的真实设置页测试夹具。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { mount, Scroll, View } from "nsh";
import { Window } from "nsh/desktop";
import { SettingsAboutSection } from "../src/components/SettingsAboutPanel";
import { macosInstallStatus } from "../src/store/macosInstall";

macosInstallStatus.set({
  needsMove: true,
  reason: "disk_image",
  appPath: "/Volumes/Sip/Sip.app",
  targetPath: "/Applications/Sip.app",
  targetDir: "/Applications",
  volumePath: "/Volumes/Sip",
  currentVersion: "0.5.17",
  existingTargetVersion: null,
  canAutoMove: true,
});

mount(() => (
  <Window id="main" title="关于与更新" defaultSize={{ width: 980, height: 850 }}>
    <View class="flex-1 bg-background">
      <Scroll class="flex-1"><SettingsAboutSection /></Scroll>
    </View>
  </Window>
));
