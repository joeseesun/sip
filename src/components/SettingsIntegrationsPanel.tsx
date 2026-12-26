/**
 * [INPUT]: depends on nsh primitives (View), SettingsSafariCard, SettingsClipperCard, SettingsBrainMcpSection, SettingsAnkiCard
 * [OUTPUT]: SettingsIntegrationsPanel Mac 先展示 Safari。依次展示剪藏、Anki、MCP 与诊断。
 * [POS]: Mounted as Settings › 外部连接 inside SettingsView
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { platform, View } from "nsh";
import { SettingsSafariCard } from "./SettingsSafariCard";
import { SettingsAnkiCard } from "./SettingsAnkiCard";
import { SettingsBrainMcpSection } from "./SettingsBrainMcpPanel";
import { SettingsClipperCard } from "./SettingsClipperCard";

export function SettingsIntegrationsPanel() {
  return (
    <View class="gap-5">
      <If when={platform.os === "macos"}><SettingsSafariCard /></If>
      <SettingsClipperCard />
      <SettingsAnkiCard />
      <SettingsBrainMcpSection />
    </View>
  );
}
