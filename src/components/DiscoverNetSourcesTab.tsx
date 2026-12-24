/**
 * [INPUT]: sharedQuery from DiscoverBooksPanel, sipApi, bookStore (bookSources, bookSourceSummary, openSourceManager, pendingSourceImport, reloadBooks, openBookReader), ShelfJacket, SipButton
 * [OUTPUT]: exports DiscoverNetSourcesTab — Option A federated deduplicated search across Legado 3.0 sources + clipboard URL banner + exploreUrl rankings
 * [POS]: 4th source tab inside DiscoverBooksPanel
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Clipboard, computed, effect, signal, Text, View } from "nsh";
import { sipApi } from "../api/client";
import { notify } from "../store/appStore";
import {
  bookSourceSummary,
  openBookReader,
  openSourceManager,
  pendingSourceImport,
  reloadBooks,
  reloadBookSources,
  sourceManagerOpen,
} from "../store/bookStore";
import type {
  LegadoExploreSource,
  LegadoSearchCandidate,
  LegadoSearchGroup,
} from "../types";
import { BookOpen, Check, Ico, Layers, Link2, Search } from "./Icons";
import { ShelfJacket } from "./ShelfJacket";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";

export function DiscoverNetSourcesTab(p: { query: () => string }) {
  const searching = signal(false);
  const searched = signal(false);
  const searchedCount = signal(0);
  const groups = signal<LegadoSearchGroup[]>([]);
  const expandedKey = signal<string | null>(null);
  const addingKey = signal<string | null>(null);
  const addedMap = signal<Record<string, string>>({});

  const exploreSources = signal<LegadoExploreSource[]>([]);
  const activeExploreUrl = signal("");
  const activeCatIdx = signal(0);
  const exploreBooks = signal<LegadoSearchCandidate[]>([]);
  const exploreLoading = signal(false);

  const clipUrl = signal("");
  const clipDismissed = signal(false);

  async function initTab() {
    await reloadBookSources();
    try {
      const ex = await sipApi.listExploreBookSources();
      exploreSources.set(ex.sources);
      if (ex.sources.length && !activeExploreUrl()) {
        activeExploreUrl.set(ex.sources[0].sourceUrl);
        if (ex.sources[0].categories.length) {
          void loadExploreBooks(ex.sources[0].sourceUrl, ex.sources[0].categories[0].url);
        }
      }
    } catch {
      // ignore empty explore sources
    }
    try {
      const text = (await Clipboard.readText()).trim();
      if (
        /^https?:\/\/.+(shuyuan|\.json(\?.*)?)$/i.test(text) ||
        text.includes("raw.githubusercontent.com")
      ) {
        clipUrl.set(text);
      }
    } catch {
      // clipboard unavailable
    }
  }

  void initTab();

  async function runSearch() {
    const q = p.query().trim();
    if (!q || searching()) return;
    searching.set(true);
    searched.set(true);
    try {
      const res = await sipApi.searchBookSources(q, 8);
      groups.set(res.groups);
      searchedCount.set(res.searchedSources);
    } catch (e) {
      notify(`跨源搜索失败：${String(e)}`, "error");
    } finally {
      searching.set(false);
    }
  }

  async function loadExploreBooks(sourceUrl: string, categoryUrl: string) {
    exploreLoading.set(true);
    try {
      const res = await sipApi.fetchExploreBooks(sourceUrl, categoryUrl, 1);
      exploreBooks.set(res.books);
    } catch {
      exploreBooks.set([]);
    } finally {
      exploreLoading.set(false);
    }
  }

  async function addCandidate(key: string, cand: LegadoSearchCandidate) {
    if (addingKey()) return;
    addingKey.set(key);
    try {
      const res = await sipApi.addBookFromSource({
        sourceUrl: cand.sourceUrl,
        bookUrl: cand.bookUrl,
        title: cand.name,
        author: cand.author,
        intro: cand.intro,
      });
      addedMap.update((m) => ({ ...m, [key]: res.bookId }));
      await reloadBooks();
      notify(`✓ 《${res.title}》已加入书架（${res.chapterCount} 章）`);
    } catch (e) {
      notify(`加入书架失败：${String(e)}`, "error");
    } finally {
      addingKey.set(null);
    }
  }

  async function previewClipboard() {
    const u = clipUrl();
    if (!u) return;
    try {
      const preview = await sipApi.previewBookSourceImport({ url: u });
      pendingSourceImport.set({ ...preview, label: u, url: u });
      sourceManagerOpen.set(true);
      clipDismissed.set(true);
    } catch (e) {
      notify(`解析剪贴板链接失败：${String(e)}`, "error");
    }
  }

  const activeExplore = computed(() =>
    exploreSources().find((s) => s.sourceUrl === activeExploreUrl()) ?? exploreSources()[0]
  );

  return (
    <View class="gap-4">
      {/* Clipboard Smart Detection Banner (No left vertical bar) */}
      <If when={Boolean(clipUrl()) && !clipDismissed()}>
        <View class="flex-row items-center justify-between gap-2 rounded-xl border border-sip-dot/25 bg-sip-dot/[0.06] px-3.5 py-2">
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <Ico icon={Link2} size={13.5} class="text-sip-accent" />
            <Text class="text-[12px] text-foreground line-clamp-1">
              检测到剪贴板中的书源链接：{clipUrl()}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5">
            <SipButton label="解析并导入" size="xs" variant="primary" onPress={() => void previewClipboard()} />
            <SipButton label="忽略" size="xs" variant="ghost" onPress={() => clipDismissed.set(true)} />
          </View>
        </View>
      </If>

      {/* Summary & Search Action Strip */}
      <View class="flex-row items-center justify-between flex-wrap gap-2 rounded-xl border border-border bg-secondary/40 px-4 py-2.5">
        <View class="flex-row items-center gap-2">
          <Ico icon={Layers} size={14} class="text-sip-accent" />
          <Text class="text-[12.5px] text-foreground font-medium">
            {bookSourceSummary().total > 0
              ? `已导入 ${bookSourceSummary().total} 个书源（${bookSourceSummary().fast} 优选 · ${bookSourceSummary().verify} 待验证）`
              : "尚未导入网络书源（兼容 Legado 3.0 / XIU2/Yuedu 格式）"}
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <If when={bookSourceSummary().total > 0 && p.query().trim().length > 0}>
            <SipButton
              label="跨源聚合搜索"
              loadingLabel="搜索中…"
              loading={searching}
              size="sm"
              variant="primary"
              icon={Search}
              onPress={() => void runSearch()}
            />
          </If>
          <SipButton
            label={bookSourceSummary().total > 0 ? "管理书源雷达" : "导入书源…"}
            size="sm"
            variant={bookSourceSummary().total > 0 ? "secondary" : "primary"}
            onPress={openSourceManager}
          />
        </View>
      </View>

      {/* Federated Deduplicated Search Results */}
      <If when={searching() || groups().length > 0 || searched()}>
        <View class="gap-2.5">
          <If when={searching()}>
            <View class="flex-row items-center gap-2 py-6 justify-center">
              <SipSpinner size={15} />
              <Text class="text-[12.5px] text-muted-foreground">正在并发检索优选书源并按书名去重…</Text>
            </View>
          </If>
          <If when={!searching() && searched() && groups().length === 0}>
            <View class="py-8 items-center justify-center rounded-xl border border-border bg-background gap-1">
              <Text class="text-[13px] font-medium text-foreground">未命中相关书籍</Text>
              <Text class="text-[12px] text-muted-foreground">已检索 {searchedCount()} 个可用源，可尝试缩短书名或先在书源雷达完成待验证源</Text>
            </View>
          </If>
          <Each of={groups()}>
            {(g) => {
              const libId = () => addedMap()[g().key] || g().inLibraryBookId || "";
              const isExp = () => expandedKey() === g().key;
              const best = () => g().sources[0];
              return (
                <View class="rounded-xl border border-border bg-background p-3.5 gap-2.5">
                  <View class="flex-row items-start gap-3">
                    <ShelfJacket id={g().key} width={48} title={g().title} author={g().author} />
                    <View class="flex-1 min-w-0 gap-1">
                      <View class="flex-row items-center flex-wrap gap-2">
                        <Text class="text-[14px] font-semibold text-foreground">{g().title}</Text>
                        <Text class="text-[12px] text-muted-foreground">{g().author || "未知作者"}</Text>
                        <If when={Boolean(g().kind)}>
                          <Text class="text-[10.5px] px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">{g().kind}</Text>
                        </If>
                      </View>
                      <If when={Boolean(g().intro)}>
                        <Text class="text-[12px] text-muted-foreground line-clamp-1">{g().intro}</Text>
                      </If>
                      <View class="flex-row items-center flex-wrap gap-2 mt-0.5">
                        <View
                          role="button"
                          onPress={() => expandedKey.set(isExp() ? null : g().key)}
                          style={{ cursor: "pointer" }}
                          class="px-2 py-0.5 rounded-md bg-secondary hover:bg-accent"
                        >
                          <Text class="text-[11.5px] text-foreground">
                            优选：{best()?.sourceName} {best()?.latencyMs}ms · 共 {g().sources.length} 源 {isExp() ? "▴" : "▾"}
                          </Text>
                        </View>
                        <If when={Boolean(g().lastChapter)}>
                          <Text class="text-[11.5px] text-muted-foreground line-clamp-1">
                            最新：{g().lastChapter}
                          </Text>
                        </If>
                      </View>
                    </View>
                    <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
                      <If
                        when={Boolean(libId())}
                        else={
                          <SipButton
                            label="加入书架"
                            loadingLabel="入架中…"
                            loading={() => addingKey() === g().key}
                            size="sm"
                            variant="primary"
                            onPress={() => {
                              const b = best();
                              if (b) void addCandidate(g().key, b);
                            }}
                          />
                        }
                      >
                        <SipButton
                          label="打开阅读"
                          size="sm"
                          variant="secondary"
                          icon={BookOpen}
                          onPress={() => void openBookReader(libId())}
                        />
                      </If>
                    </View>
                  </View>

                  <If when={isExp()}>
                    <View class="rounded-lg bg-secondary/60 border border-border p-1.5 gap-1">
                      <Each of={g().sources}>
                        {(s) => (
                          <View class="flex-row items-center justify-between gap-2 px-2.5 py-1.5 rounded hover:bg-background">
                            <View class="flex-1 min-w-0 flex-row items-center gap-2">
                              <Text class="text-[12px] font-semibold text-foreground">{s().sourceName}</Text>
                              <Text class="text-[11.5px] text-emerald-700 dark:text-emerald-400">{s().latencyMs}ms</Text>
                              <Text class="text-[11.5px] text-muted-foreground line-clamp-1">{s().lastChapter}</Text>
                            </View>
                            <SipButton
                              label="以此源入架"
                              size="xs"
                              variant="secondary"
                              onPress={() => void addCandidate(g().key, s())}
                            />
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      {/* Explore Rankings from source exploreUrl */}
      <If when={exploreSources().length > 0}>
        <View class="gap-2.5 pt-2">
          <View class="flex-row items-center justify-between flex-wrap gap-2">
            <Text class="text-[14px] font-semibold text-foreground">书源发现榜单</Text>
            <View class="flex-row items-center flex-wrap gap-1 bg-muted p-0.5 rounded-lg">
              <Each of={exploreSources()}>
                {(es) => {
                  const act = () => es().sourceUrl === activeExploreUrl();
                  return (
                    <View
                      role="button"
                      onPress={() => {
                        activeExploreUrl.set(es().sourceUrl);
                        activeCatIdx.set(0);
                        if (es().categories.length) {
                          void loadExploreBooks(es().sourceUrl, es().categories[0].url);
                        }
                      }}
                      style={{ cursor: "pointer" }}
                      class={act() ? "px-2.5 py-1 rounded-md bg-background shadow-xs" : "px-2.5 py-1 rounded-md hover:bg-background/50"}
                    >
                      <Text class={act() ? "text-[12px] font-semibold text-foreground" : "text-[12px] text-muted-foreground"}>
                        {es().name}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>

          <If when={activeExplore()}>
            <View class="flex-row items-center flex-wrap gap-1.5">
              <Each of={activeExplore()!.categories.slice(0, 12)}>
                {(cat, idx) => {
                  const act = () => activeCatIdx() === idx();
                  return (
                    <View
                      role="button"
                      onPress={() => {
                        activeCatIdx.set(idx());
                        void loadExploreBooks(activeExplore()!.sourceUrl, cat().url);
                      }}
                      style={{ cursor: "pointer" }}
                      class={
                        act()
                          ? "h-6 px-2.5 rounded-full bg-primary items-center justify-center"
                          : "h-6 px-2.5 rounded-full bg-secondary items-center justify-center hover:bg-accent"
                      }
                    >
                      <Text class={act() ? "text-[11.5px] font-medium text-primary-foreground" : "text-[11.5px] text-muted-foreground"}>
                        {cat().title}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={exploreLoading()}>
            <View class="py-8 items-center justify-center"><SipSpinner size={16} /></View>
          </If>
          <If when={!exploreLoading() && exploreBooks().length > 0}>
            <View class="flex-row flex-wrap gap-2.5">
              <Each of={exploreBooks().slice(0, 12)}>
                {(bk) => {
                  const k = () => `${bk().sourceUrl}:${bk().bookUrl}`;
                  const added = () => Boolean(addedMap()[k()]);
                  return (
                    <View class="rounded-xl border border-border bg-background p-3 flex-row gap-3 items-start" style={{ width: "48.8%", minWidth: 280 }}>
                      <ShelfJacket id={k()} width={46} title={bk().name} author={bk().author} />
                      <View class="flex-1 min-w-0 gap-1">
                        <Text class="text-[13px] font-semibold text-foreground line-clamp-1">{bk().name}</Text>
                        <Text class="text-[11.5px] text-muted-foreground line-clamp-1">{bk().author || "未知作者"}</Text>
                        <Text class="text-[11.5px] text-muted-foreground line-clamp-1">{bk().lastChapter || bk().intro}</Text>
                        <View class="mt-0.5">
                          <If when={added()} else={
                            <SipButton
                              label="加入书架"
                              loadingLabel="入架…"
                              loading={() => addingKey() === k()}
                              size="xs"
                              variant="secondary"
                              onPress={() => void addCandidate(k(), bk())}
                            />
                          }>
                            <SipButton
                              label="已入架"
                              size="xs"
                              variant="ghost"
                              icon={Check}
                              onPress={() => void openBookReader(addedMap()[k()])}
                            />
                          </If>
                        </View>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
