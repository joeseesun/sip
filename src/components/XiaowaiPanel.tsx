/**
 * [INPUT]: xiaowai 提供匹配依据和协作进度。助理页面负责打开原文。
 * [OUTPUT]: 按需展示本机推荐依据。确认后提交摘录分析。保留分工回执。
 * [POS]: 小歪专属对话的尾部。用户明确提交前不调用云模型。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal, Text, View } from "nsh";
import { assistantBusy, assistantConfig, switchingSession } from "../store/assistant";
import { cancelTeam, checkXiaowai, dismissItem, saveTeam, savingTask, startTeam, task, teamBusy, xiaowaiItem } from "../store/xiaowai";
import type { XiaowaiItem } from "../types";
import { t } from "../utils/i18n";
import { SipButton } from "./SipButton";

export function XiaowaiPanel(props: { quickRead: () => void; open: () => void; maxWidth: () => number }) {
  type Detail = "sources" | "analysis";
  const detail = signal<{ hit: XiaowaiItem; view: Detail } | null>(null);
  const workers = signal(false);
  const item = xiaowaiItem;
  const hasExcerpt = () => {
    const hit = item();
    return !!hit?.quote.trim() && hit.quote.trim() !== hit.title.trim();
  };
  const expanded = (view: Detail) => detail()?.hit === item() && detail()?.view === view;
  const toggle = (view: Detail) => {
    const hit = item();
    detail.set(hit && !expanded(view) ? { hit, view } : null);
  };
  const canRecall = () => assistantConfig().learningHistoryEnabled !== false && !assistantConfig().privateSessions?.includes("0");
  const busy = () => switchingSession() || assistantBusy() || savingTask();
  const start = () => {
    const hit = item();
    if (!hit || !hasExcerpt() || !expanded("analysis") || busy()) return;
    detail.set(null);
    const question = t("xiaowai.request", { title: hit.title });
    void startTeam(question, hit.quote);
  };
  return (
    <View testID="xiaowai-panel" class="w-full gap-2" style={{ maxWidth: props.maxWidth() }}>
      <If when={!task() && canRecall() && !!item()}>
        <View testID="xiaowai-item" class="gap-2">
          <Text class="text-[13px] text-muted-foreground">{item()?.reason ?? ""}</Text>
          <Text class="text-[16px] font-semibold text-foreground">{item()?.title ?? ""}</Text>
          <If when={hasExcerpt()}>
            <Text testID="xiaowai-excerpt" class={`text-[14px] leading-[23px] text-foreground ${expanded("analysis") ? "" : "line-clamp-4"}`}>{item()?.quote ?? ""}</Text>
          </If>
          <If when={!expanded("analysis")}>
            <View class="flex-row flex-wrap gap-2">
              <SipButton size="sm" testID="xiaowai-read" label={t("xiaowai.read")} onPress={() => { detail.set(null); props.open(); }} />
              <If when={hasExcerpt()}>
                <SipButton size="sm" variant="secondary" testID="xiaowai-check-source" disabled={busy}
                  label={t("xiaowai.check")} onPress={() => toggle("analysis")} />
              </If>
              <If when={!!item()?.signals.length}>
                <SipButton size="sm" testID="xiaowai-why" variant="ghost"
                  label={() => expanded("sources") ? t("xiaowai.hide") : t("xiaowai.why")} onPress={() => toggle("sources")} />
              </If>
              <SipButton size="sm" testID="xiaowai-ignore" label={t("xiaowai.ignore")} variant="ghost"
                onPress={() => { detail.set(null); dismissItem(); }} />
            </View>
          </If>
          <If when={expanded("sources")}>
            <Text testID="xiaowai-evidence" class="text-[13px] leading-[21px] text-muted-foreground">{item()?.signals.join("\n") ?? ""}</Text>
          </If>
          <If when={expanded("analysis")}>
            <Text class="text-[14px] text-foreground">{t("xiaowai.purpose")}</Text>
            <Text testID="xiaowai-disclosure" class="text-[13px] leading-[21px] text-muted-foreground">{t("xiaowai.disclosure")}</Text>
            <View class="flex-row flex-wrap gap-2">
              <SipButton size="sm" testID="xiaowai-confirm" label={t("xiaowai.confirm")} disabled={busy} onPress={start} />
              <SipButton size="sm" testID="xiaowai-back" variant="ghost" label={t("xiaowai.back")} onPress={() => detail.set(null)} />
            </View>
          </If>
        </View>
      </If>
      <If when={!task() && canRecall() && !item()}>
        <View class="flex-row flex-wrap gap-2 items-center justify-center">
          <SipButton size="sm" testID="xiaowai-check" variant="secondary" label={t("xiaowai.find")} onPress={() => void checkXiaowai(true)} />
          <SipButton size="sm" testID="xiaowai-quick" variant="secondary" label={t("assistant.quickFive")} disabled={busy} onPress={props.quickRead} />
        </View>
      </If>
      <If when={!!task()}>
        <View class="gap-2" testID="xiaowai-task">
          <Text class="text-[14px] font-semibold text-foreground line-clamp-3">{task()?.question ?? ""}</Text>
          <If when={teamBusy()}>
            <Text class="text-[13px] leading-[21px] text-muted-foreground">
              {task()?.stage === "synthesizing" ? t("xiaowai.synthesis") : t("xiaowai.working")}
            </Text>
          </If>
          <If when={!!task()?.error}>
            <Text class="text-[13px] leading-[21px] text-muted-foreground">{task()?.error ?? ""}</Text>
          </If>
          <If when={!!task()?.report}>
            <Text testID="xiaowai-answer" class="text-[15px] leading-[25px] text-foreground">{task()?.report?.answer ?? ""}</Text>
            <If when={workers()}>
              <Text class="text-[14px] leading-[23px] text-foreground">
                {[...(task()?.report?.workers.map(w => w.name + "\n" + w.answer) ?? []), ...(task()?.report?.sources ?? [])].join("\n\n")}
              </Text>
            </If>
          </If>
          <View class="flex-row flex-wrap gap-2">
            <If when={!!task()?.report}>
              <SipButton testID="xiaowai-save" size="sm" label={t("xiaowai.save")} disabled={busy} onPress={() => void saveTeam()} />
              <SipButton testID="xiaowai-workers" size="sm" variant="secondary" label={t("xiaowai.workers")} onPress={() => workers.update(v => !v)} />
            </If>
            <If when={!!task()?.error}>
              <SipButton size="sm" label={t("xiaowai.retry")} disabled={busy} onPress={() => void startTeam(task()?.question ?? "", task()?.context)} />
            </If>
            <SipButton testID="xiaowai-cancel" size="sm" variant="ghost" disabled={savingTask}
              label={() => teamBusy() ? t("xiaowai.cancel") : t("xiaowai.close")} onPress={cancelTeam} />
          </View>
        </View>
      </If>
    </View>
  );
}
