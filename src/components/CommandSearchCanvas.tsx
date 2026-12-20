/**
 * [INPUT]: commandSources 统一键盘与鼠标的预览目标。depends on nsh primitives (computed, effect, Scroll, signal, Text, View), appStore (sipSettings), discoverSearch (buildLinkDirectSpec, countSocialByPlatform, isPersonSearchIntent, CommandSearchScope), socialMeta (platformBadgeMeta), CommandSearchCards, SipArt (SipSpinner), SipButton, Icons, types
 * [OUTPUT]: 分区失败提供单独重试。键盘选择按条目标识跨批次保留。exports CommandSearchCanvas (with CommandNavItem ordered flat keyboard-navigation projection and selectedKey pass-through) rendering sticky Scope Pills, secondary platform sub-filter, intent-ordered overview (4–6 → 10), and single-category progressive expansion (10 → 20 → 搜索更多结果) inside Cmd+K Spotlight
 * [POS]: Wide search result canvas rendered inside CommandModal when searching keywords or pasting links
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { colorScheme, computed, effect, Image, Scroll, signal, Text, untracked, View } from "nsh";
import { sipSettings } from "../store/appStore";
import { activeThemePalette, SIP_ACCENT } from "../utils/tokens";
import type {
  BrainSearchHit,
  DiscoverPreviewTarget,
  DiscoveryItem,
  HackerBookEntry,
  MediaSearchResult,
  QiaomuSource,
  SocialSearchPerson,
} from "../types";
import {
  buildLinkDirectSpec,
  type CommandSearchScope,
  countSocialByPlatform,
  isPersonSearchIntent,
  commandSources,
  type CommandSource,
} from "../utils/discoverSearch";
import { platformBadgeMeta } from "../utils/socialMeta";
import {
  BooksGrid,
  LinkDirectView,
  LocalHitsGrid,
  MediaList,
  type OpenSubscribedArgs,
  QiaomuGrid,
  RssGrid,
  SocialGrid,
  type SubscribeSourceArgs,
} from "./CommandSearchCards";
import { Compass, Ico, MessageCircle, Plus, Search } from "./Icons";
import { sipApi } from "../api/client";
import { notify, personalFeeds } from "../store/appStore";
import type { WechatSearchAccount } from "../types";
import { SipSpinner } from "./SipArt";
import { SipButton } from "./SipButton";

export interface CommandNavItem {
  key: string;
  run: () => void;
}

export interface CommandSearchCanvasProps {
  query: () => string;
  isLinkMode: () => boolean;
  searchingLocal: () => boolean;
  searchingDiscover: () => boolean;
  searchingSocial: () => boolean;
  searchingMedia: () => boolean;
  searchingRss: () => boolean;
  loadingMoreScope: () => string | null;
  deepFetchedKeys: () => Record<string, boolean>;
  knowledgeHits: () => BrainSearchHit[];
  knowledgeTotal: () => number;
  mediaResults: () => MediaSearchResult[];
  failedSources: () => string;
  onRetry: () => void;
  socialResults: () => SocialSearchPerson[];
  rssResults: () => DiscoveryItem[];
  qiaomuMatches: () => QiaomuSource[];
  bookMatches: () => HackerBookEntry[];
  subscribingKey: () => string | null;
  linkSubscribing?: () => boolean;
  wechatDajialaConfigured?: () => boolean;
  wechatMpConfigured?: () => boolean;
  selectedKey?: () => string | null;
  onNavItemsChange?: (items: CommandNavItem[]) => void;
  onOpenLocalHit: (hit: BrainSearchHit) => void;
  onPreviewTarget: (target: DiscoverPreviewTarget) => void;
  onSubscribeSource: (opts: SubscribeSourceArgs) => void;
  onOpenSubscribedChannel: (opts: OpenSubscribedArgs) => void;
  onLoadMore: (scope: CommandSearchScope, socialPlatform: string) => void;
  onOpenBookDiscover: (bookQuery: string) => void;
  onOpenFullDiscover: (q: string) => void;
  onLinkSingleRead: (raw: string) => void;
  onLinkSubscribe: (normalizedUrl: string, kind: "media" | "rss" | "social") => void;
}

type AllSectionKey = "social" | "media" | "local" | "qiaomu" | "rss" | "books";

export function CommandSearchCanvas(props: CommandSearchCanvasProps) {
  const activeScope = signal<CommandSearchScope>("all");
  const activeSocialPlatform = signal<string>("all");
  const allExpanded = signal<Record<string, boolean>>({});
  const scopeVisibleLimit = signal<number>(10);
  const wechatSearching = signal(false);
  const wechatResults = signal<WechatSearchAccount[]>([]);
  const wechatSubBusy = signal<string | null>(null);

  let prevQuery = "";
  effect(() => {
    const q = props.query().trim();
    if (q !== prevQuery) {
      wechatResults.set([]);
      prevQuery = q;
      activeScope.set("all");
      activeSocialPlatform.set("all");
      allExpanded.set({});
      scopeVisibleLimit.set(10);
    }
  });

  const trimmedQ = () => props.query().trim();
  const socialVisible = () => sipSettings().showSocial !== false;
  const linkSpec = computed(() => buildLinkDirectSpec(trimmedQ(), socialVisible()));
  const rssCombinedTotal = () => props.qiaomuMatches().length + props.rssResults().length;

  const hasAnyResults = () =>
    props.knowledgeHits().length > 0 ||
    props.mediaResults().length > 0 ||
    (socialVisible() && props.socialResults().length > 0) ||
    props.qiaomuMatches().length > 0 ||
    props.rssResults().length > 0 ||
    props.bookMatches().length > 0;

  const platformCounts = computed(() => countSocialByPlatform(props.socialResults()));
  const filteredSocialResults = computed(() => {
    const pf = activeSocialPlatform();
    const list = props.socialResults();
    if (pf === "all") return list;
    return list.filter((p) => p.platform.toLowerCase() === pf);
  });

  const personIntent = computed(() =>
    socialVisible() && isPersonSearchIntent(trimmedQ(), props.socialResults())
  );
  const allSectionOrder = computed<AllSectionKey[]>(() =>
    personIntent()
      ? ["social", "media", "local", "qiaomu", "rss", "books"]
      : ["local", "media", "social", "qiaomu", "rss", "books"]
  );

  const navItems = computed<CommandNavItem[]>(() => {
    if (props.isLinkMode()) {
      const spec = linkSpec();
      const raw = trimmedQ();
      const items: CommandNavItem[] = [];
      if (spec.isSinglePost) {
        items.push({ key: "link:single", run: () => props.onLinkSingleRead(raw) });
      }
      items.push({ key: "link:preview", run: () => props.onPreviewTarget(spec.previewTarget) });
      items.push({
        key: "link:subscribe",
        run: () => props.onLinkSubscribe(spec.normalizedUrl, spec.kind),
      });
      return items;
    }

    const pushLocal = (out: CommandNavItem[], list: BrainSearchHit[]) => {
      for (const h of list) {
        out.push({ key: `local:${h.kind}:${h.id}`, run: () => props.onOpenLocalHit(h) });
      }
    };
    const pushSources = (out: CommandNavItem[], list: CommandSource[]) => {
      for (const { key, preview } of list) {
        out.push({ key, run: () => props.onPreviewTarget(preview) });
      }
    };
    const pushBooks = (out: CommandNavItem[], list: HackerBookEntry[]) => {
      for (const b of list) {
        out.push({
          key: `book:${b.id}`,
          run: () => props.onOpenBookDiscover(b.tz || b.t),
        });
      }
    };

    const out: CommandNavItem[] = [];
    const sc = activeScope();
    if (sc === "all") {
      for (const sec of allSectionOrder()) {
        if (sec === "local") pushLocal(out, props.knowledgeHits().slice(0, sectionCap("local", 4)));
        else if (sec === "media") pushSources(out, props.mediaResults().slice(0, sectionCap("media", 4)).map(commandSources.media));
        else if (sec === "social" && socialVisible()) {
          pushSources(out, props.socialResults().slice(0, sectionCap("social", 6)).map(commandSources.social));
        } else if (sec === "qiaomu") {
          pushSources(out, props.qiaomuMatches().slice(0, sectionCap("qiaomu", 4)).map(commandSources.qiaomu));
        } else if (sec === "rss") {
          pushSources(out, props.rssResults().slice(0, sectionCap("rss", 4)).map(commandSources.rss));
        } else if (sec === "books") {
          pushBooks(out, props.bookMatches().slice(0, sectionCap("books", 4)));
        }
      }
      return out;
    }
    const lim = scopeVisibleLimit();
    if (sc === "local") pushLocal(out, props.knowledgeHits().slice(0, lim));
    else if (sc === "media") pushSources(out, props.mediaResults().slice(0, lim).map(commandSources.media));
    else if (sc === "social" && socialVisible()) pushSources(out, filteredSocialResults().slice(0, lim).map(commandSources.social));
    else if (sc === "rss") {
      const qm = props.qiaomuMatches().slice(0, lim);
      pushSources(out, qm.map(commandSources.qiaomu));
      pushSources(out, props.rssResults().slice(0, Math.max(0, lim - qm.length)).map(commandSources.rss));
    } else if (sc === "books") {
      pushBooks(out, props.bookMatches().slice(0, lim));
    }
    return out;
  });

  effect(() => {
    const items = navItems();
    // 仅依赖候选集。方向键移动不应重新创建整份索引。
    untracked(() => props.onNavItemsChange?.(items));
  });

  function switchScope(next: CommandSearchScope) {
    activeScope.set(next);
    scopeVisibleLimit.set(10);
    if (next !== "social") activeSocialPlatform.set("all");
  }

  function switchSocialPlatform(pf: string) {
    activeSocialPlatform.set(pf);
    scopeVisibleLimit.set(10);
  }

  function toggleSectionExpand(key: AllSectionKey) {
    allExpanded.set({ ...allExpanded(), [key]: true });
  }

  function sectionCap(key: AllSectionKey, defaultCap: number): number {
    return allExpanded()[key] ? 10 : defaultCap;
  }

  function ScopePill(p: {
    id: string;
    label: string;
    active: () => boolean;
    loading?: () => boolean;
    onPress: () => void;
  }) {
    return (
      <View
        testID={p.id}
        accessibilityState={{ selected: p.active() }}
        onPress={p.onPress}
        role="button"
        style={{ cursor: "pointer", flexShrink: 0 }}
        class={
          p.active()
            ? "flex-row items-center gap-1.5 rounded-full bg-foreground px-3 py-1 active:opacity-80"
            : "flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 hover:bg-accent active:opacity-75"
        }
      >
        <Text
          class={
            p.active()
              ? "text-[12px] font-medium text-background"
              : "text-[12px] font-medium text-muted-foreground"
          }
        >
          {p.label}
        </Text>
        <If when={Boolean(p.loading?.())}>
          <SipSpinner
            size={10}
            color={p.active() ? activeThemePalette(colorScheme()).paper : SIP_ACCENT.mark}
          />
        </If>
      </View>
    );
  }

  function SectionHeader(p: {
    title: () => string;
    loading?: () => boolean;
    loadingLabel?: string;
    viewAllId?: string;
    totalCount?: () => number;
    onViewAll?: () => void;
  }) {
    return (
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <Text class="text-[13px] font-semibold text-foreground">{p.title()}</Text>
          <If when={Boolean(p.loading?.())}>
            <View class="flex-row items-center gap-1.5">
              <SipSpinner size={11} color={SIP_ACCENT.mark} />
              <Text class="text-[11px] text-muted-foreground">
                {p.loadingLabel || "检索中…"}
              </Text>
            </View>
          </If>
        </View>
        <View class="flex-row items-center gap-2" style={{ flexShrink: 0 }}>
          <If when={Boolean(p.onViewAll && (p.totalCount?.() ?? 0) > 0)}>
            <View
              testID={p.viewAllId}
              onPress={p.onViewAll}
              role="button"
              style={{ cursor: "pointer" }}
              class="rounded-md px-2 py-0.5 hover:bg-accent active:opacity-75"
            >
              <Text class="text-[11.5px] font-medium text-muted-foreground">
                {`查看全部 (${p.totalCount?.() ?? 0}) →`}
              </Text>
            </View>
          </If>
        </View>
      </View>
    );
  }

  function SectionFooter(p: {
    sectionKey: AllSectionKey;
    defaultCap: number;
    total: () => number;
    targetScope: CommandSearchScope;
  }) {
    const expanded = () => Boolean(allExpanded()[p.sectionKey]);
    return (
      <If when={p.total() > p.defaultCap}>
        <View class="flex-row items-center justify-start pt-0.5">
          <If
            when={!expanded()}
            else={
              <If when={p.total() > 10}>
                <SipButton
                  size="xs"
                  variant="secondary"
                  label={`查看全部 ${p.total()} 个结果 →`}
                  testID={`cmd-section-more-scope-${p.sectionKey}`}
                  onPress={() => switchScope(p.targetScope)}
                />
              </If>
            }
          >
            <SipButton
              size="xs"
              variant="secondary"
              label={`展开更多（显示 ${Math.min(10, p.total())} / ${p.total()}）`}
              testID={`cmd-section-expand-${p.sectionKey}`}
              onPress={() => toggleSectionExpand(p.sectionKey)}
            />
          </If>
        </View>
      </If>
    );
  }

  function SingleScopeFooter(p: {
    scope: CommandSearchScope;
    totalInMemory: () => number;
    deepKey?: string;
  }) {
    const visible = () => Math.min(scopeVisibleLimit(), p.totalInMemory());
    const hasMoreLocal = () => p.totalInMemory() > scopeVisibleLimit();
    const canSearchRemote = () =>
      Boolean(p.deepKey) && !props.deepFetchedKeys()[p.deepKey ?? ""];
    return (
      <If when={hasMoreLocal() || canSearchRemote()}>
        <View class="flex-row items-center gap-2.5 pt-1">
          <If when={hasMoreLocal()}>
            <SipButton
              size="xs"
              variant="secondary"
              label={`展开更多（显示 ${Math.min(visible() + 10, p.totalInMemory())} / ${p.totalInMemory()}）`}
              testID="cmd-scope-expand-more"
              onPress={() => scopeVisibleLimit.set(scopeVisibleLimit() + 10)}
            />
          </If>
          <If when={canSearchRemote()}>
            <SipButton
              size="xs"
              variant="secondary"
              icon={Search}
              label="搜索更多结果"
              loading={() => Boolean(p.deepKey && props.loadingMoreScope() === p.deepKey)}
              loadingLabel="搜索更多中…"
              testID="cmd-scope-search-more"
              onPress={() => props.onLoadMore(p.scope, activeSocialPlatform())}
            />
          </If>
        </View>
      </If>
    );
  }

  function renderAllSection(key: AllSectionKey) {
    if (key === "local") {
      return (
        <If when={props.knowledgeHits().length > 0 || props.searchingLocal()}>
          <View class="flex-col gap-2.5">
            <SectionHeader
              title={() =>
                props.knowledgeHits().length > 0
                  ? `站内已有（${props.knowledgeHits().length}${
                      props.knowledgeTotal() > props.knowledgeHits().length
                        ? ` / ${props.knowledgeTotal()}`
                        : ""
                    }）`
                  : "站内已有"
              }
              loading={props.searchingLocal}
              loadingLabel="检索中…"
              viewAllId="cmd-section-view-all-local"
              totalCount={() => (props.knowledgeHits().length > 4 ? props.knowledgeHits().length : 0)}
              onViewAll={() => switchScope("local")}
            />
            <If when={props.knowledgeHits().length > 0}>
              <LocalHitsGrid
                items={() => props.knowledgeHits().slice(0, sectionCap("local", 4))}
                onOpenLocalHit={props.onOpenLocalHit}
                selectedKey={props.selectedKey}
              />
              <SectionFooter
                sectionKey="local"
                defaultCap={4}
                total={() => props.knowledgeHits().length}
                targetScope="local"
              />
            </If>
          </View>
        </If>
      );
    }

    if (key === "media") {
      return (
        <If when={props.mediaResults().length > 0 || props.searchingMedia()}>
          <View class="flex-col gap-2.5">
            <SectionHeader
              title={() => `视频与播客（${props.mediaResults().length}）`}
              loading={props.searchingMedia}
              loadingLabel="搜索播客与视频…"
              viewAllId="cmd-section-view-all-media"
              totalCount={() => (props.mediaResults().length > 4 ? props.mediaResults().length : 0)}
              onViewAll={() => switchScope("media")}
            />
            <If when={props.mediaResults().length > 0}>
              <MediaList
                items={() => props.mediaResults().slice(0, sectionCap("media", 4))}
                subscribingKey={props.subscribingKey}
                onPreviewTarget={props.onPreviewTarget}
                onSubscribeSource={props.onSubscribeSource}
                onOpenSubscribedChannel={props.onOpenSubscribedChannel}
                selectedKey={props.selectedKey}
              />
              <SectionFooter
                sectionKey="media"
                defaultCap={4}
                total={() => props.mediaResults().length}
                targetScope="media"
              />
            </If>
          </View>
        </If>
      );
    }

    if (key === "social") {
      return (
        <If when={socialVisible() && (props.socialResults().length > 0 || props.searchingSocial())}>
          <View class="flex-col gap-2.5">
            <SectionHeader
              title={() => `社交博主与账号（${props.socialResults().length}）`}
              loading={props.searchingSocial}
              loadingLabel="跨平台搜索账号…"
              viewAllId="cmd-section-view-all-social"
              totalCount={() => (props.socialResults().length > 6 ? props.socialResults().length : 0)}
              onViewAll={() => switchScope("social")}
            />
            <If when={props.socialResults().length > 0}>
              <SocialGrid
                items={() => props.socialResults().slice(0, sectionCap("social", 6))}
                subscribingKey={props.subscribingKey}
                onPreviewTarget={props.onPreviewTarget}
                onSubscribeSource={props.onSubscribeSource}
                onOpenSubscribedChannel={props.onOpenSubscribedChannel}
                selectedKey={props.selectedKey}
              />
              <SectionFooter
                sectionKey="social"
                defaultCap={6}
                total={() => props.socialResults().length}
                targetScope="social"
              />
            </If>
          </View>
        </If>
      );
    }

    if (key === "qiaomu") {
      return (
        <If when={props.qiaomuMatches().length > 0}>
          <View class="flex-col gap-2.5">
            <SectionHeader
              title={() => `乔木精选栏目（${props.qiaomuMatches().length}）`}
              viewAllId="cmd-section-view-all-qiaomu"
              totalCount={() => (props.qiaomuMatches().length > 4 ? props.qiaomuMatches().length : 0)}
              onViewAll={() => switchScope("rss")}
            />
            <QiaomuGrid
              items={() => props.qiaomuMatches().slice(0, sectionCap("qiaomu", 4))}
              subscribingKey={props.subscribingKey}
              onPreviewTarget={props.onPreviewTarget}
              onSubscribeSource={props.onSubscribeSource}
              onOpenSubscribedChannel={props.onOpenSubscribedChannel}
              selectedKey={props.selectedKey}
            />
            <SectionFooter
              sectionKey="qiaomu"
              defaultCap={4}
              total={() => props.qiaomuMatches().length}
              targetScope="rss"
            />
          </View>
        </If>
      );
    }

    if (key === "rss") {
      return (
        <If when={props.rssResults().length > 0}>
          <View class="flex-col gap-2.5">
            <SectionHeader
              title={() => `RSS 与独立博客（${props.rssResults().length}）`}
              loading={props.searchingRss}
              viewAllId="cmd-section-view-all-rss"
              totalCount={() => (props.rssResults().length > 4 ? props.rssResults().length : 0)}
              onViewAll={() => switchScope("rss")}
            />
            <RssGrid
              items={() => props.rssResults().slice(0, sectionCap("rss", 4))}
              subscribingKey={props.subscribingKey}
              onPreviewTarget={props.onPreviewTarget}
              onSubscribeSource={props.onSubscribeSource}
              onOpenSubscribedChannel={props.onOpenSubscribedChannel}
              selectedKey={props.selectedKey}
            />
            <SectionFooter
              sectionKey="rss"
              defaultCap={4}
              total={() => props.rssResults().length}
              targetScope="rss"
            />
          </View>
        </If>
      );
    }

    return (
      <If when={props.bookMatches().length > 0}>
        <View class="flex-col gap-2.5">
          <SectionHeader
            title={() => `发现图书 · Hacker Books（${props.bookMatches().length}）`}
            viewAllId="cmd-section-view-all-books"
            totalCount={() => (props.bookMatches().length > 4 ? props.bookMatches().length : 0)}
            onViewAll={() => switchScope("books")}
          />
          <BooksGrid
            items={() => props.bookMatches().slice(0, sectionCap("books", 4))}
            onOpenBookDiscover={props.onOpenBookDiscover}
            selectedKey={props.selectedKey}
          />
          <SectionFooter
            sectionKey="books"
            defaultCap={4}
            total={() => props.bookMatches().length}
            targetScope="books"
          />
        </View>
      </If>
    );
  }

  return (
    <View class="flex-1 flex-col min-h-0">
      {/* Sticky Scope Pills & Secondary Platform Filter */}
      <If when={!props.isLinkMode()}>
        <View class="flex-col gap-2 px-5 py-2.5 border-b border-border bg-background/95">
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <ScopePill
              id="cmd-scope-all"
              label="全部"
              active={() => activeScope() === "all"}
              onPress={() => switchScope("all")}
            />
            <If when={socialVisible() && (props.socialResults().length > 0 || props.searchingSocial())}>
              <ScopePill
                id="cmd-scope-social"
                label={`博主账号 (${props.socialResults().length})`}
                active={() => activeScope() === "social"}
                loading={props.searchingSocial}
                onPress={() => switchScope("social")}
              />
            </If>
            <If when={props.mediaResults().length > 0 || props.searchingMedia()}>
              <ScopePill
                id="cmd-scope-media"
                label={`播客与视频 (${props.mediaResults().length})`}
                active={() => activeScope() === "media"}
                loading={props.searchingMedia}
                onPress={() => switchScope("media")}
              />
            </If>
            <If when={props.knowledgeHits().length > 0 || props.searchingLocal()}>
              <ScopePill
                id="cmd-scope-local"
                label={`站内已有 (${props.knowledgeHits().length})`}
                active={() => activeScope() === "local"}
                loading={props.searchingLocal}
                onPress={() => switchScope("local")}
              />
            </If>
            <If when={rssCombinedTotal() > 0 || props.searchingRss()}>
              <ScopePill
                id="cmd-scope-rss"
                label={`RSS 与精选 (${rssCombinedTotal()})`}
                active={() => activeScope() === "rss"}
                loading={props.searchingRss}
                onPress={() => switchScope("rss")}
              />
            </If>
            <If when={props.bookMatches().length > 0}>
              <ScopePill
                id="cmd-scope-books"
                label={`图书 (${props.bookMatches().length})`}
                active={() => activeScope() === "books"}
                onPress={() => switchScope("books")}
              />
            </If>
          </View>

          <If when={activeScope() === "social" && socialVisible() && platformCounts().length > 0}>
            <View class="flex-row items-center gap-1.5 flex-wrap">
              <ScopePill
                id="cmd-social-pf-all"
                label={`全部平台 (${props.socialResults().length})`}
                active={() => activeSocialPlatform() === "all"}
                onPress={() => switchSocialPlatform("all")}
              />
              <Each of={platformCounts()} key={(it) => it.platform}>
                {(it) => {
                  const badge = platformBadgeMeta(it().platform);
                  return (
                    <ScopePill
                      id={`cmd-social-pf-${it().platform}`}
                      label={`${badge.label} (${it().count})`}
                      active={() => activeSocialPlatform() === it().platform}
                      onPress={() => switchSocialPlatform(it().platform)}
                    />
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </If>

      <If when={!props.isLinkMode() && Boolean(props.failedSources())}>
        <View testID="cmd-source-error" class="mx-5 mt-3 flex-row items-center gap-3 rounded-lg bg-muted px-3 py-2">
          <Text class="text-[12px] text-muted-foreground flex-1 min-w-0">
            {props.failedSources()} 暂时无法加载
          </Text>
          <SipButton
            testID="cmd-retry-sources"
            size="xs"
            variant="secondary"
            label="重试"
            onPress={props.onRetry}
          />
        </View>
      </If>
      <Scroll testID="cmd-results-scroll" smoothWheel class="flex-1" contentClass="px-5 py-4 gap-6">
        <If
          when={!props.isLinkMode()}
          else={
            <LinkDirectView
              trimmedQuery={trimmedQ}
              linkSpec={linkSpec}
              subscribing={props.linkSubscribing}
              selectedKey={props.selectedKey}
              onLinkSingleRead={props.onLinkSingleRead}
              onPreviewTarget={props.onPreviewTarget}
              onLinkSubscribe={props.onLinkSubscribe}
            />
          }
        >
          <View class="flex-col gap-6">
            <If
              when={activeScope() === "all"}
              else={
                <View class="flex-col gap-4">
                  <If when={activeScope() === "social"}>
                    <View class="flex-col gap-2.5">
                      <SectionHeader
                        title={() => `社交博主与账号（${filteredSocialResults().length}）`}
                        loading={props.searchingSocial}
                        loadingLabel="跨平台搜索账号…"
                      />
                      <If when={filteredSocialResults().length > 0}>
                        <SocialGrid
                          items={() => filteredSocialResults().slice(0, scopeVisibleLimit())}
                          subscribingKey={props.subscribingKey}
                          onPreviewTarget={props.onPreviewTarget}
                          onSubscribeSource={props.onSubscribeSource}
                          onOpenSubscribedChannel={props.onOpenSubscribedChannel}
                          selectedKey={props.selectedKey}
                        />
                      </If>
                      <SingleScopeFooter
                        scope="social"
                        totalInMemory={() => filteredSocialResults().length}
                        deepKey={`social:${activeSocialPlatform()}`}
                      />
                    </View>
                  </If>

                  <If when={activeScope() === "media"}>
                    <View class="flex-col gap-2.5">
                      <SectionHeader
                        title={() => `视频与播客（${props.mediaResults().length}）`}
                        loading={props.searchingMedia}
                        loadingLabel="搜索播客与视频…"
                      />
                      <If when={props.mediaResults().length > 0}>
                        <MediaList
                          items={() => props.mediaResults().slice(0, scopeVisibleLimit())}
                          subscribingKey={props.subscribingKey}
                          onPreviewTarget={props.onPreviewTarget}
                          onSubscribeSource={props.onSubscribeSource}
                          onOpenSubscribedChannel={props.onOpenSubscribedChannel}
                          selectedKey={props.selectedKey}
                        />
                      </If>
                      <SingleScopeFooter
                        scope="media"
                        totalInMemory={() => props.mediaResults().length}
                      />
                    </View>
                  </If>

                  <If when={activeScope() === "local"}>
                    <View class="flex-col gap-2.5">
                      <SectionHeader
                        title={() =>
                          props.knowledgeHits().length > 0
                            ? `站内已有（${props.knowledgeHits().length}${
                                props.knowledgeTotal() > props.knowledgeHits().length
                                  ? ` / ${props.knowledgeTotal()}`
                                  : ""
                              }）`
                            : "站内已有"
                        }
                        loading={props.searchingLocal}
                        loadingLabel="检索中…"
                      />
                      <If when={props.knowledgeHits().length > 0}>
                        <LocalHitsGrid
                          items={() => props.knowledgeHits().slice(0, scopeVisibleLimit())}
                          onOpenLocalHit={props.onOpenLocalHit}
                          selectedKey={props.selectedKey}
                        />
                      </If>
                      <SingleScopeFooter
                        scope="local"
                        totalInMemory={() => props.knowledgeHits().length}
                        deepKey="local"
                      />
                    </View>
                  </If>

                  <If when={activeScope() === "rss"}>
                    <View class="flex-col gap-4">
                      <If when={props.qiaomuMatches().length > 0}>
                        <View class="flex-col gap-2.5">
                          <SectionHeader title={() => `乔木精选栏目（${props.qiaomuMatches().length}）`} />
                          <QiaomuGrid
                            items={() => props.qiaomuMatches().slice(0, scopeVisibleLimit())}
                            subscribingKey={props.subscribingKey}
                            onPreviewTarget={props.onPreviewTarget}
                            onSubscribeSource={props.onSubscribeSource}
                            onOpenSubscribedChannel={props.onOpenSubscribedChannel}
                            selectedKey={props.selectedKey}
                          />
                        </View>
                      </If>
                      <If when={props.rssResults().length > 0}>
                        <View class="flex-col gap-2.5">
                          <SectionHeader
                            title={() => `RSS 与独立博客（${props.rssResults().length}）`}
                            loading={props.searchingRss}
                          />
                          <RssGrid
                            items={() => {
                              const rem = Math.max(0, scopeVisibleLimit() - props.qiaomuMatches().length);
                              return props.rssResults().slice(0, rem);
                            }}
                            subscribingKey={props.subscribingKey}
                            onPreviewTarget={props.onPreviewTarget}
                            onSubscribeSource={props.onSubscribeSource}
                            onOpenSubscribedChannel={props.onOpenSubscribedChannel}
                            selectedKey={props.selectedKey}
                          />
                        </View>
                      </If>
                      <SingleScopeFooter
                        scope="rss"
                        totalInMemory={rssCombinedTotal}
                        deepKey="rss"
                      />
                    </View>
                  </If>

                  <If when={activeScope() === "books"}>
                    <View class="flex-col gap-2.5">
                      <SectionHeader title={() => `发现图书 · Hacker Books（${props.bookMatches().length}）`} />
                      <BooksGrid
                        items={() => props.bookMatches().slice(0, scopeVisibleLimit())}
                        onOpenBookDiscover={props.onOpenBookDiscover}
                        selectedKey={props.selectedKey}
                      />
                      <SingleScopeFooter
                        scope="books"
                        totalInMemory={() => props.bookMatches().length}
                      />
                    </View>
                  </If>
                </View>
              }
            >
              <Each of={allSectionOrder()}>
                {(secKey) => renderAllSection(secKey())}
              </Each>
            </If>

            {/* Empty state */}
            <If when={!props.searchingLocal() && !props.searchingDiscover() && !props.failedSources() && !hasAnyResults()}>
              <View class="py-10 items-center px-6">
                <Text class="text-[13px] text-muted-foreground text-center">
                  {`未找到「${trimmedQ()}」，可换词、粘贴链接或输入 > 搜命令`}
                </Text>
              </View>
            </If>

            {/* On-demand WeChat Official Account bar (free via MP searchbiz or capped top-5 via Dajiala; never auto-fires on keystroke) */}
            <If when={(Boolean(props.wechatMpConfigured?.()) || Boolean(props.wechatDajialaConfigured?.())) && trimmedQ().length >= 2}>
              <View class="flex-col gap-2.5 rounded-xl border border-border bg-card px-4 py-3">
                <View class="flex-row items-center justify-between gap-3">
                  <View class="flex-row items-center gap-2 flex-1 min-w-0">
                    <Ico icon={MessageCircle} size={14} class="text-emerald-600 dark:text-emerald-400" />
                    <Text class="line-clamp-1 text-[12px] text-muted-foreground">
                      {props.wechatMpConfigured?.()
                        ? "全网公众号 · 免费搜前 5 候选"
                        : "全网公众号 · 搜前 5 候选（≤¥1）"}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-2" style={{ flexShrink: 0 }}>
                    <SipButton
                      testID="cmd-wechat-remote-search"
                      size="xs"
                      variant="primary"
                      icon={Search}
                      label={() =>
                        props.wechatMpConfigured?.()
                          ? "搜前 5 候选（免费）"
                          : "搜前 5 候选（≤¥1）"
                      }
                      loadingLabel="搜索中…"
                      loading={() => wechatSearching()}
                      onPress={() => {
                        const q = trimmedQ();
                        if (!q || wechatSearching()) return;
                        wechatSearching.set(true);
                        void sipApi
                          .searchWechatAccounts(q, 5)
                          .then((res) => {
                            if (trimmedQ() !== q) return;
                            wechatResults.set(res.accounts);
                            if (res.accounts.length === 0) {
                              notify(`未找到与「${q}」匹配的公众号`, "error");
                            }
                          })
                          .catch((e) => {
                            if (trimmedQ() === q) notify(`搜索公众号失败：${String(e)}`, "error");
                          })
                          .finally(() => wechatSearching.set(false));
                      }}
                    />
                  </View>
                </View>

                <If when={wechatResults().length > 0}>
                  <View class="flex-col gap-1.5 pt-1 border-t border-border">
                    <Each of={wechatResults().slice(0, 5)} key={(a) => a.biz}>
                      {(acc) => (
                        <View class="flex-row items-center justify-between gap-2.5 py-1.5">
                          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                            <If
                              when={Boolean(acc().avatar)}
                              else={
                                <View
                                  class="items-center justify-center rounded-full bg-emerald-500/12"
                                  style={{ width: 32, height: 32, flexShrink: 0 }}
                                >
                                  <Ico icon={MessageCircle} size={14} class="text-emerald-600 dark:text-emerald-400" />
                                </View>
                              }
                            >
                              <Image
                                src={acc().avatar!}
                                class="rounded-full object-cover"
                                style={{ width: 32, height: 32, flexShrink: 0 }}
                              />
                            </If>
                            <View class="flex-col flex-1 min-w-0 gap-0.5">
                              <Text class="text-[12.5px] font-medium text-foreground line-clamp-1">
                                {acc().name}
                              </Text>
                              <If when={Boolean(acc().intro)}>
                                <Text class="text-[11px] text-muted-foreground line-clamp-1">
                                  {acc().intro}
                                </Text>
                              </If>
                              <Text class="text-[10.5px] text-muted-foreground/80 line-clamp-1">
                                {[acc().wxid ? `微信号: ${acc().wxid}` : "", acc().ownerName]
                                  .filter(Boolean)
                                  .join(" · ") || acc().ghid || acc().biz}
                              </Text>
                            </View>
                          </View>
                          <SipButton
                            size="xs"
                            variant="primary"
                            icon={Plus}
                            label="订阅"
                            loadingLabel="订阅中…"
                            loading={() => wechatSubBusy() === `biz:${acc().biz}`}
                            onPress={() => {
                              const k = `biz:${acc().biz}`;
                              if (wechatSubBusy()) return;
                              wechatSubBusy.set(k);
                              void sipApi
                                .subscribeWechatByName({
                                  name: acc().name,
                                  biz: acc().biz,
                                  ghid: acc().ghid,
                                  avatar: acc().avatar,
                                  group: "微信公众号",
                                })
                                .then((res) => {
                                  personalFeeds.set(res.personalFeeds);
                                  notify(`已订阅公众号：${res.feed.title}（拉取 ${res.count} 篇）`);
                                })
                                .catch((e) => notify(`订阅失败：${String(e)}`, "error"))
                                .finally(() => wechatSubBusy.set(null));
                            }}
                          />
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            </If>

            {/* Subtle footer link to full Discover */}
            <View
              testID="cmd-search-discover"
              onPress={() => props.onOpenFullDiscover(trimmedQ())}
              role="button"
              style={{ cursor: "pointer" }}
              class="flex-row items-center justify-between rounded-xl border border-border bg-muted/60 px-4 py-2.5 hover:bg-accent active:opacity-80"
            >
              <View class="flex-row items-center gap-2 flex-1 min-w-0">
                <Ico icon={Compass} size={14} class="text-muted-foreground" />
                <Text class="line-clamp-1 text-[12px] text-muted-foreground">
                  前往「探索发现」逛更多源与在线书库
                </Text>
              </View>
              <Text class="text-[12px] font-medium text-foreground" style={{ flexShrink: 0 }}>
                前往探索发现 →
              </Text>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
