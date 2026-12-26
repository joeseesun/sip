/**
 * [INPUT]: assistantSessions 提供本机历史标题。学习助理页面决定能否切换。
 * [OUTPUT]: AssistantSessionsMenu 提供新对话和按最近更新时间排序的入口。
 * [POS]: 顶栏仅呈现会话目录。选择后才加载历史消息。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Scroll, Text, View, signal } from "nsh";
import { assistantSessions } from "../store/assistant";
import { t } from "../utils/i18n";
import { History, Ico, Plus } from "./Icons";
import { popupAnchor, Popup } from "./Popup";
import { SipTooltip } from "./SipTooltip";

export function AssistantSessionsMenu(props: { compact: () => boolean; select: (target: string) => Promise<void> }) {
  const open = signal(false);
  const anchor = popupAnchor();
  const rows = () => assistantSessions().others;
  function select(target: string) {
    open.set(false);
    void props.select(target);
  }
  return (
    <View class="flex-row items-center gap-1">
      <View testID="assistant-new-chat" role="button" accessibilityLabel={t("assistant.newChat")}
        tooltip={<SipTooltip label={() => t("assistant.newChat")} />}
        class="h-7 rounded-md px-1.5 flex-row items-center gap-1 hover:bg-accent active:opacity-75"
        style={{ cursor: "pointer" }} onPress={() => select("")}>
        <Ico icon={Plus} size={16} class="text-muted-foreground" />
        <If when={!props.compact()}>
          <Text class="text-[12px] text-foreground">{t("assistant.newChat")}</Text>
        </If>
      </View>
      <View ref={anchor.ref} testID="assistant-chat-history" role="button"
        accessibilityLabel={t("assistant.chatHistory")} accessibilityState={{ selected: open() }}
        tooltip={<SipTooltip label={() => t("assistant.chatHistory")} disabled={open} />}
        class="h-7 w-7 items-center justify-center rounded-md hover:bg-accent active:opacity-75"
        style={{ cursor: "pointer" }} onPress={() => open.update(v => !v)}>
        <Ico icon={History} size={15} class="text-muted-foreground" />
      </View>
      <If when={open()}>
        <Popup anchor={anchor} close={() => open.set(false)}>
          <View class="rounded-xl border border-border bg-card p-2 shadow-lg" style={{ width: 278 }}>
            <Text class="text-[12px] font-semibold text-foreground px-2 py-1.5">{t("assistant.chatHistory")}</Text>
            <If when={rows().length > 0} else={
              <Text class="text-[12px] text-muted-foreground p-2">{t("assistant.noHistory")}</Text>
            }>
              <Scroll style={{ height: Math.min(288, rows().length * 48) }}>
                <Each of={rows()}>{row =>
                  <View testID={"assistant-session-" + row().id} role="button" accessibilityLabel={row().title}
                    onPress={() => select(row().id)} style={{ height: 48, cursor: "pointer" }}
                    class="justify-center px-2 rounded-md hover:bg-accent active:opacity-75">
                    <Text class="text-[13px] text-foreground line-clamp-1">{row().title}</Text>
                    <Text class="text-[11px] text-muted-foreground line-clamp-1">{new Date(row().updated).toLocaleString()}</Text>
                  </View>
                }</Each>
              </Scroll>
            </If>
          </View>
        </Popup>
      </If>
    </View>
  );
}
