/**
 * [INPUT]: bookStore (bookSources, bookSourceSummary, sourceManagerOpen, pendingSourceImport, reloadBookSources), sipApi, Picker, SipDialog, SipButton, Icons
 * [OUTPUT]: exports BookSourceManagerModal — Option A Picker-First Legado 3.0 source import, 4-quadrant health radar, live speed test, and native WebKit verification dialog
 * [POS]: Modal dialog launched from Bookshelf import menu, Discover net-sources tab, or dropped `.json` book source manifest
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, Picker, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { sipApi } from "../api/client";
import { notify } from "../store/appStore";
import {
  bookSources,
  bookSourceSummary,
  pendingSourceImport,
  reloadBookSources,
  sourceManagerOpen,
} from "../store/bookStore";
import type { LegadoSourceItem } from "../types";
import {
  AlertCircle,
  Check,
  ExternalLink,
  FolderOpen,
  Ico,
  Layers,
  RefreshCw,
  Trash2,
} from "./Icons";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";
import { SipDialog } from "./SipDialog";

export function BookSourceManagerModal() {
  const tierFilter = signal<"all" | "fast" | "stable" | "verify" | "muted">("all");
  const urlInput = signal("");
  const parsingUrl = signal(false);
  const parseStatus = signal("");
  const checkingAll = signal(false);
  const checkingOneUrl = signal<string | null>(null);
  const importing = signal(false);
  const verifyingSource = signal<LegadoSourceItem | null>(null);
  const verifyBusy = signal(false);

  const visibleSources = computed(() => {
    const f = tierFilter();
    const list = bookSources();
    if (f === "all") return list;
    return list.filter((s) => s.healthTier === f);
  });

  function closeManager() {
    if (importing() || verifyBusy()) return;
    sourceManagerOpen.set(false);
    pendingSourceImport.set(null);
    verifyingSource.set(null);
  }

  async function pickLocalJson() {
    try {
      const res = await Picker.pickFiles({
        multiple: false,
        maxSize: 20 * 1024 * 1024,
        filters: [{ name: "Legado 书源 JSON", extensions: ["json"] }],
      });
      if (!res?.length) return;
      const first = res[0];
      if (first.status === "read" && first.file) {
        parsingUrl.set(true);
        parseStatus.set("");
        const text = await first.file.text();
        const preview = await sipApi.previewBookSourceImport({ json: text });
        pendingSourceImport.set({ ...preview, label: first.name || "本地书源清单" });
        parseStatus.set(`✓ 已识别 ${preview.total} 条规则`);
      } else {
        notify(`未能读取所选文件（${first.name}）`, "error");
      }
    } catch (e) {
      notify(`解析书源文件失败：${String(e)}`, "error");
    } finally {
      parsingUrl.set(false);
    }
  }

  async function parseRemoteUrl() {
    const u = urlInput().trim();
    if (!u || parsingUrl()) return;
    parsingUrl.set(true);
    parseStatus.set("");
    const t0 = Date.now();
    try {
      const preview = await sipApi.previewBookSourceImport({ url: u });
      const ms = Date.now() - t0;
      pendingSourceImport.set({ ...preview, label: u, url: u });
      parseStatus.set(`✓ 识别 ${preview.total} 条（${preview.exploreCount} 榜单）· ${ms}ms`);
    } catch (e) {
      parseStatus.set("");
      notify(`拉取书源订阅失败：${String(e)}`, "error");
    } finally {
      parsingUrl.set(false);
    }
  }

  async function confirmImport() {
    const p = pendingSourceImport();
    if (!p || importing()) return;
    importing.set(true);
    try {
      const res = await sipApi.importBookSources({
        json: p.rawJson,
        url: p.url,
      });
      bookSources.set(res.sources);
      bookSourceSummary.set(res.summary);
      pendingSourceImport.set(null);
      urlInput.set("");
      notify(`已导入 ${res.added} 条新增、${res.updated} 条更新书源`);
    } catch (e) {
      notify(`导入失败：${String(e)}`, "error");
    } finally {
      importing.set(false);
    }
  }

  async function runHealthCheckAll() {
    if (checkingAll()) return;
    checkingAll.set(true);
    try {
      const res = await sipApi.healthCheckBookSources();
      bookSources.set(res.sources);
      bookSourceSummary.set(res.summary);
      notify(`测活完成：${res.summary.fast} 优选 · ${res.summary.verify} 待验证 · ${res.summary.muted} 已隔离`);
    } catch (e) {
      notify(`测活失败：${String(e)}`, "error");
    } finally {
      checkingAll.set(false);
    }
  }

  async function recheckOne(sourceUrl: string) {
    if (checkingOneUrl()) return;
    checkingOneUrl.set(sourceUrl);
    try {
      const res = await sipApi.healthCheckBookSources(sourceUrl);
      bookSources.set(res.sources);
      bookSourceSummary.set(res.summary);
      const hit = res.results.find((r) => r.sourceUrl === sourceUrl);
      if (hit?.ok) notify(`✓ 测速正常 · ${hit.latencyMs ?? 0}ms`);
      else if (hit?.needsVerify) notify("该源需要完成一次站点验证", "error");
    } catch (e) {
      notify(`测速失败：${String(e)}`, "error");
    } finally {
      checkingOneUrl.set(null);
    }
  }

  async function startVerify(src: LegadoSourceItem) {
    verifyingSource.set(src);
    try {
      await sipApi.openBookSourceVerify(src.sourceUrl);
    } catch (e) {
      notify(`打开验证窗口失败：${String(e)}`, "error");
    }
  }

  async function completeVerify() {
    const src = verifyingSource();
    if (!src || verifyBusy()) return;
    verifyBusy.set(true);
    try {
      const res = await sipApi.completeBookSourceVerify(src.sourceUrl);
      bookSources.set(res.sources);
      bookSourceSummary.set(res.summary);
      const ok = res.check.find((r) => r.sourceUrl === src.sourceUrl)?.ok;
      verifyingSource.set(null);
      if (ok) notify(`✓ 「${src.name}」已恢复可用`);
      else notify(`已同步 ${res.syncedCookies} 条凭证，如仍拦截请再试一次`);
    } catch (e) {
      notify(`同步验证状态失败：${String(e)}`, "error");
    } finally {
      verifyBusy.set(false);
    }
  }

  async function toggleEnabled(src: LegadoSourceItem) {
    try {
      const res = await sipApi.toggleBookSource(src.sourceUrl, !src.enabled);
      bookSources.set(res.sources);
      bookSourceSummary.set(res.summary);
    } catch (e) {
      notify(`切换状态失败：${String(e)}`, "error");
    }
  }

  async function removeSource(src: LegadoSourceItem) {
    try {
      const res = await sipApi.deleteBookSource(src.sourceUrl);
      bookSources.set(res.sources);
      bookSourceSummary.set(res.summary);
      notify(`已移除书源「${src.name}」`);
    } catch (e) {
      notify(`移除失败：${String(e)}`, "error");
    }
  }

  const chips = computed(() => {
    const s = bookSourceSummary();
    return [
      { id: "all" as const, label: `全部 ${s.total}`, dot: "bg-muted-foreground/60" },
      { id: "fast" as const, label: `优选极速 ${s.fast}`, dot: "bg-emerald-600 dark:bg-emerald-400" },
      { id: "stable" as const, label: `稳定备用 ${s.stable}`, dot: "bg-muted-foreground" },
      { id: "verify" as const, label: `待验证 ${s.verify}`, dot: "bg-amber-600 dark:bg-amber-400" },
      { id: "muted" as const, label: `已隔离 ${s.muted}`, dot: "bg-rose-600 dark:bg-rose-400" },
    ];
  });

  return (
    <If when={sourceManagerOpen()}>
      <SipDialog
        title="网络书源管理（Legado 3.0 兼容）"
        width={760}
        onClose={closeManager}
        closeDisabled={() => importing() || verifyBusy()}
      >
        <View class="gap-3.5">
          {/* Import Preview Panel when triggered by file/URL/drop */}
          <If when={Boolean(pendingSourceImport())}>
            <View class="rounded-xl border border-sip-dot/30 bg-sip-dot/[0.06] p-3.5 gap-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[13px] font-semibold text-foreground line-clamp-1">
                    预检清单：{pendingSourceImport()!.label || "Legado 书源"}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">
                    共 {pendingSourceImport()!.total} 条：新增 {pendingSourceImport()!.newCount} · 更新 {pendingSourceImport()!.updateCount} · 含 {pendingSourceImport()!.exploreCount} 榜单源 · {pendingSourceImport()!.jsCount} 个 JS 规则源
                  </Text>
                </View>
                <View class="flex-row items-center gap-2">
                  <SipButton label="取消" size="sm" variant="ghost" onPress={() => pendingSourceImport.set(null)} />
                  <SipButton
                    label="确认导入"
                    loadingLabel="导入中…"
                    loading={importing}
                    size="sm"
                    variant="primary"
                    onPress={() => void confirmImport()}
                  />
                </View>
              </View>
            </View>
          </If>

          {/* Verification Confirmation Sub-Panel */}
          <If when={Boolean(verifyingSource())}>
            <View class="rounded-xl border border-amber-500/35 bg-amber-500/[0.08] p-3.5 gap-2">
              <View class="flex-row items-center gap-2">
                <Ico icon={AlertCircle} size={14} class="text-amber-700 dark:text-amber-400" />
                <Text class="text-[12.5px] font-semibold text-foreground">
                  请在已打开的「{verifyingSource()!.name}」窗口完成访问或登录
                </Text>
              </View>
              <Text class="text-[11.5px] text-muted-foreground leading-[17px]">
                完成后点击下方按钮，Sip 会将对应域名的 Cookie 安全同步至本机隔离库并立即复测（不自动绕过验证码）。
              </Text>
              <View class="flex-row items-center justify-end gap-2 mt-0.5">
                <SipButton label="取消" size="xs" variant="ghost" onPress={() => verifyingSource.set(null)} />
                <SipButton
                  label="我已完成验证，同步 Cookie"
                  loadingLabel="同步并复测…"
                  loading={verifyBusy}
                  size="xs"
                  variant="primary"
                  onPress={() => void completeVerify()}
                />
              </View>
            </View>
          </If>

          {/* Picker-First Dual Import Bar */}
          <View class="rounded-xl border border-border bg-secondary/50 p-3 gap-2">
            <View class="flex-row items-center gap-2">
              <SipButton
                label="选择 .json 文件…"
                size="sm"
                variant="secondary"
                icon={FolderOpen}
                onPress={() => void pickLocalJson()}
              />
              <Input
                value={urlInput()}
                onChange={(e) => urlInput.set(e.value)}
                placeholder="粘贴订阅链接（如 XIU2/Yuedu shuyuan Raw URL）"
                class="flex-1 h-8 rounded-lg border border-border bg-background px-2.5 text-[12px] text-foreground"
              />
              <SipButton
                label="解析清单"
                loadingLabel="解析中…"
                loading={parsingUrl}
                size="sm"
                variant="primary"
                onPress={() => void parseRemoteUrl()}
              />
            </View>
            <View class="flex-row items-center justify-between">
              <Text class="text-[11px] text-muted-foreground">
                纯净本地解析引擎，不预置第三方小说站规则；支持直接拖入 .json 书源文件
              </Text>
              <If when={Boolean(parseStatus())}>
                <Text class="text-[11.5px] font-medium text-emerald-700 dark:text-emerald-400">
                  {parseStatus()}
                </Text>
              </If>
            </View>
          </View>

          {/* 4-Quadrant Health Radar */}
          <View class="flex-row items-center justify-between flex-wrap gap-2">
            <View class="flex-row items-center flex-wrap gap-1.5">
              <Each of={chips()}>
                {(chip) => {
                  const active = () => tierFilter() === chip().id;
                  return (
                    <View
                      role="button"
                      onPress={() => tierFilter.set(chip().id)}
                      style={{ cursor: "pointer" }}
                      class={
                        active()
                          ? "h-7 px-2.5 rounded-full flex-row items-center gap-1.5 border border-border bg-background shadow-xs"
                          : "h-7 px-2.5 rounded-full flex-row items-center gap-1.5 border border-transparent bg-secondary/60 hover:bg-secondary"
                      }
                    >
                      <View class={`w-1.5 h-1.5 rounded-full ${chip().dot}`} />
                      <Text class={active() ? "text-[11.5px] font-semibold text-foreground" : "text-[11.5px] text-muted-foreground"}>
                        {chip().label}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
            <SipButton
              label="重新测活"
              loadingLabel="测活中…"
              loading={checkingAll}
              size="xs"
              variant="secondary"
              icon={RefreshCw}
              onPress={() => void runHealthCheckAll()}
            />
          </View>

          {/* Source Rows */}
          <View class="rounded-xl border border-border bg-background overflow-hidden" style={{ maxHeight: 310 }}>
            <If
              when={visibleSources().length > 0}
              else={
                <View class="py-10 items-center justify-center gap-2">
                  <Ico icon={Layers} size={22} class="text-muted-foreground/60" />
                  <Text class="text-[12.5px] text-muted-foreground">
                    {bookSources().length === 0 ? "尚未导入任何网络书源，点击上方选择本地 .json 或粘贴订阅链接" : "当前健康分层下暂无书源"}
                  </Text>
                </View>
              }
            >
              <Scroll contentStyle={{ padding: 6, gap: 3 }}>
                <Each of={visibleSources()}>
                  {(src) => {
                    const busyOne = () => checkingOneUrl() === src().sourceUrl;
                    return (
                      <View class="flex-row items-center justify-between gap-2 px-2.5 py-2 rounded-lg hover:bg-muted/50">
                        <View class="flex-1 min-w-0 gap-0.5">
                          <View class="flex-row items-center gap-1.5">
                            <Text class="text-[12.5px] font-semibold text-foreground line-clamp-1">
                              {src().name}
                            </Text>
                            <If when={src().hasExplore}>
                              <Text class="text-[10px] px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">榜单</Text>
                            </If>
                            <If when={src().hasJs}>
                              <Text class="text-[10px] px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">JS</Text>
                            </If>
                            <If when={!src().enabled}>
                              <Text class="text-[10px] px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">已停用</Text>
                            </If>
                          </View>
                          <Text class="text-[11px] text-muted-foreground line-clamp-1">
                            {src().sourceUrl.replace(/^https?:\/\//, "")}
                            {src().lastErrMsg ? ` · ${src().lastErrMsg}` : src().group ? ` · ${src().group}` : ""}
                          </Text>
                        </View>

                        <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
                          <View style={{ width: 68, alignItems: "flex-end" }}>
                            <If when={busyOne()} else={
                              <If when={src().healthTier === "verify"} else={
                                <If when={src().avgLatencyMs != null} else={
                                  <Text class="text-[11px] text-muted-foreground">未测速</Text>
                                }>
                                  <Text class={src().healthTier === "fast" ? "text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-400" : "text-[11.5px] text-muted-foreground"}>
                                    {src().avgLatencyMs} ms
                                  </Text>
                                </If>
                              }>
                                <Text class="text-[11px] font-medium text-amber-700 dark:text-amber-400">待验证</Text>
                              </If>
                            }>
                              <SipSpinner size={12} />
                            </If>
                          </View>

                          <If when={src().healthTier === "verify"}>
                            <SipButton
                              label="验证"
                              size="xs"
                              variant="secondary"
                              icon={ExternalLink}
                              onPress={() => void startVerify(src())}
                            />
                          </If>
                          <If when={src().healthTier !== "verify"}>
                            <SipButton
                              label="测速"
                              size="xs"
                              variant="ghost"
                              onPress={() => void recheckOne(src().sourceUrl)}
                            />
                          </If>
                          <SipButton
                            label={src().enabled ? "停用" : "启用"}
                            size="xs"
                            variant="ghost"
                            onPress={() => void toggleEnabled(src())}
                          />
                          <View
                            role="button"
                            onPress={() => void removeSource(src())}
                            style={{ cursor: "pointer" }}
                            class="w-6 h-6 rounded items-center justify-center hover:bg-rose-500/10 active:opacity-75"
                          >
                            <Ico icon={Trash2} size={12.5} class="text-muted-foreground" />
                          </View>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </Scroll>
            </If>
          </View>

          <View class="flex-row items-center justify-between pt-0.5">
            <Text class="text-[11px] text-muted-foreground">
              按源独立限流 · 隔离 CookieJar · 连续失败源自动静音隔离
            </Text>
            <SipButton label="完成" size="sm" variant="primary" onPress={closeManager} />
          </View>
        </View>
      </SipDialog>
    </If>
  );
}
