/**
 * [INPUT]: appIcons 提供当前图标、解锁进度和切换动作。
 * [OUTPUT]: 六款图标可点选。未解锁时展示任务与进度。
 * [POS]: 外观设置的图标卡片。只在打开或刷新时查询统计。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Image, signal, Text, View } from "nsh";
import { platform } from "os";
import type { AppIconId } from "../api/client";
import { activeIcon, iconFailed, iconIds, marks, pendingIcon, shelf, updateIcons } from "../store/appIcons";
import { t } from "../utils/i18n";
import { SIP_ACCENT } from "../utils/tokens";
import { settingAnchor } from "./SettingsJump";
import { Ico, RefreshCw } from "./Icons";

const label = (id: AppIconId) => t(`iconShelf.${id}`);
const entry = (id: AppIconId) => shelf()?.items.find(item => item.id === id);
const unlocked = (id: AppIconId) => id === "orange" || id === "classic" || !!entry(id)?.unlocked;
const usage = () => platform() === "macos" ? t("iconShelf.dock") : t("iconShelf.local");
function progress(id: AppIconId) {
  const item = entry(id);
  if (!item) return "…";
  if (id === "straw") return t("iconShelf.minutes", { n: Math.floor(item.value / 60), total: item.goal / 60 });
  return `${item.value} / ${item.goal}`;
}

export function SettingsIconShelf() {
  const inspecting = signal<AppIconId | null>(null);
  const focus = () => inspecting() ?? activeIcon();
  const status = (id: AppIconId) => id === activeIcon() ? t("iconShelf.using")
    : !unlocked(id) ? progress(id) : shelf()?.newly.includes(id) ? t("iconShelf.new") : t("iconShelf.use");
  const message = () => {
    if (iconFailed()) return t("iconShelf.error");
    if (pendingIcon()) return t("iconShelf.loading");
    const id = focus();
    if (id !== "orange" && id !== "classic" && !unlocked(id)) return t(`iconShelf.task_${id}`);
    const earned = shelf()?.newly;
    if (earned?.length) return t("iconShelf.earned", { names: earned.map(label).join(" · ") });
    return usage();
  };
  const pick = (id: AppIconId) => {
    if (pendingIcon()) return;
    if (!unlocked(id)) { inspecting.set(id); return; }
    inspecting.set(null);
    if (activeIcon() !== id) void updateIcons(id);
  };
  void updateIcons("collection");
  return (
    <View testID="settings-target-icons" ref={settingAnchor("icons")} class="rounded-2xl border border-border bg-card px-5 py-4 gap-3">
      <View class="flex-row items-center gap-2">
        <Text class="text-[14px] font-semibold text-foreground">{t("iconShelf.title")}</Text>
        <Text class="text-[12px] text-muted-foreground flex-1">{iconIds.filter(unlocked).length} / {iconIds.length}</Text>
        <View role="button" testID="icons-refresh" accessibilityLabel={t("iconShelf.refresh")}
          onPress={() => { if (!pendingIcon()) void updateIcons("collection"); }}
          class="flex-row items-center gap-1 rounded-lg hover:bg-accent px-2 py-1" style={{ cursor: "pointer" }}>
          <Ico icon={RefreshCw} size={12} class="text-muted-foreground" />
          <Text class="text-[12px] text-muted-foreground">{t("iconShelf.refresh")}</Text>
        </View>
      </View>
      <View class="flex-row gap-2">
        <Each of={iconIds}>
          {(item) => (
            <View testID={`app-icon-${item()}`} role="button"
              accessibilityLabel={`${label(item())} · ${status(item())}`}
              onPress={() => pick(item())} style={{ cursor: "pointer" }}
              class={`flex-1 min-w-0 items-center rounded-xl border px-1 py-2.5 gap-1 ${focus() === item() ? "border-ring bg-accent" : "border-transparent hover:bg-accent"}`}>
              <Image src={marks[item()]} style={{width: 48, height: 48, opacity: unlocked(item()) ? 1 : 0.5}} />
              <Text class="text-[12px] font-medium text-foreground line-clamp-1">{label(item())}</Text>
              <Text testID={`icon-status-${item()}`} class={`text-[11px] line-clamp-1 ${activeIcon() === item() || shelf()?.newly.includes(item()) ? SIP_ACCENT.text : "text-muted-foreground"}`}>{status(item())}</Text>
            </View>
          )}
        </Each>
      </View>
      <Text testID="icon-shelf-detail" class="text-[12px] text-muted-foreground">{message()}</Text>
    </View>
  );
}
