/**
 * [INPUT]: depends on nsh primitives (Canvas, cleanup, colorScheme, Image, PanResponder, reduceMotion, signal, Storage, Text, View, type ViewRef, windowSize), globalAudio store, briefingAudio store, briefingVideo store, appStore, sipTts, floatingPlayerPos helpers, formatClock/formatDuration, i18n, SIP_ACCENT/SIP_BACKDROP/SIP_LAYOUT/activeThemePalette/currentThemeId, Icons, SipArt (SipSpinner), and SipTooltip
 * [OUTPUT]: exports GlobalMiniPlayer — a unified draggable floating capsule player supporting both continuous Podcast/Audio Episode playback (cover, live clock, time scrubber, -15s/+30s skip, playback speed cycle, resolving spinner, one-click return to episode detail, explicit close) and Daily Briefing voice playback (exact existing briefing behavior and testIDs)
 * [POS]: Mounted globally in SipShell so podcast and briefing audio persist seamlessly across Learning Assistant and all other Sip views
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  Canvas,
  cleanup,
  colorScheme,
  computed,
  Image,
  PanResponder,
  reduceMotion,
  signal,
  Storage,
  Text,
  View,
  type ViewRef,
  windowSize,
} from "nsh";
import {
  briefingAudioExportDone,
  briefingAudioExporting,
  briefingAudioExportStage,
  briefingAudioSegments,
  currentBriefingSegment,
  exportBriefingAudio,
  isBriefingAudioActive,
  isBriefingAudioPlaying,
  nextBriefingSegment,
  prevBriefingSegment,
  stopBriefingAudio,
  togglePauseBriefingAudio,
} from "../store/briefingAudio";
import { openBriefingPictorial } from "../store/briefingVideo";
import {
  globalAudioBuffering,
  globalAudioDuration,
  globalAudioPlaying,
  globalAudioRate,
  globalAudioResolving,
  globalAudioResolvingMeta,
  globalAudioTime,
  globalEpisode,
  isGlobalEpisodeActive,
  MINI_PLAYER_RATES,
  openGlobalEpisodeDetail,
  seekGlobalEpisode,
  setGlobalAudioRate,
  skipGlobalEpisode,
  stopGlobalEpisode,
  toggleGlobalEpisodePlay,
} from "../store/globalAudio";
import {
  openArticleFromCommand,
  selectChannel,
} from "../store/appStore";
import {
  clampDragFrame,
  clampFloatingPlayerPos,
  commitDragToFloatingPos,
  DEFAULT_FLOATING_PLAYER_POS,
  FLOATING_PLAYER_BORDER,
  FLOATING_PLAYER_COLLAPSED_SIZE,
  FLOATING_PLAYER_EXPANDED_H,
  FLOATING_PLAYER_EXPANDED_W,
  FLOATING_PLAYER_MARGIN,
  FLOATING_PLAYER_ORB_SIZE,
  FLOATING_PLAYER_PILL_PAD,
  parseFloatingPlayerPos,
  type FloatingPlayerPos,
} from "../utils/floatingPlayerPos";
import { formatClock, formatDuration } from "../utils/format";
import { t } from "../utils/i18n";
import { sipTts } from "../utils/ttsController";
import {
  activeThemePalette,
  currentThemeId,
  SIP_ACCENT,
  SIP_BACKDROP,
  SIP_LAYOUT,
} from "../utils/tokens";
import {
  BookOpen,
  Check,
  Download,
  Headphones,
  Ico,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  X,
} from "./Icons";
import { sipButtonTransition, sipIconPressStyle } from "../utils/motion";
import { SipSpinner } from "./SipArt";
import { SipTooltip } from "./SipTooltip";

const MINI_POS_KEY = "sip.briefing.mini.pos.v1";
const MINI_PIN_KEY = "sip.briefing.mini.pinned.v1";
const INNER_MEDALLION_SIZE = 34;

export function GlobalMiniPlayer(props: { walking: () => boolean }) {
  const mode = computed<"episode" | "briefing" | null>(() => {
    if (isGlobalEpisodeActive()) return "episode";
    if (isBriefingAudioActive()) return "briefing";
    return null;
  });

  const posState = signal<{ pos: FloatingPlayerPos; custom: boolean }>({
    pos: DEFAULT_FLOATING_PLAYER_POS,
    custom: false,
  });
  const expanded = signal(true);
  const orbHovered = signal(false);
  const draggingPos = signal(false);
  const dragLivePos = signal<{ left: number; bottom: number } | null>(null);
  const seekDragIndex = signal<number | null>(null);
  const seekDragFrac = signal<number | null>(null);
  const brokenImgUrl = signal("");

  let pillRef: ViewRef | null = null;
  let hydrated = false;
  let seekDragging = false;
  let seekTrackW = 0;
  let seekStartX = 0;
  let suppressPressUntil = 0;
  let dragOriginLeft = 0;
  let dragOriginBottom = 0;
  let dragBoxW = FLOATING_PLAYER_COLLAPSED_SIZE;
  let dragBoxH = FLOATING_PLAYER_EXPANDED_H;

  if (!hydrated) {
    hydrated = true;
    try {
      void Storage.getItem(MINI_POS_KEY)
        .then((raw) => {
          posState.set(parseFloatingPlayerPos(raw));
        })
        .catch(() => {});
      void Storage.getItem(MINI_PIN_KEY)
        .then((raw) => {
          if (raw === "0") expanded.set(false);
          else if (raw === "1") expanded.set(true);
        })
        .catch(() => {});
    } catch {
      // Ignore in headless environments without Storage
    }
  }

  cleanup(() => {
    dragLivePos.set(null);
    draggingPos.set(false);
    seekDragIndex.set(null);
    seekDragFrac.set(null);
    seekDragging = false;
    pillRef = null;
  });

  const topSafeMargin = SIP_LAYOUT.TITLEBAR_SAFE_H + 8;

  const viewport = () => {
    const ws = windowSize();
    return {
      width: Math.max(360, ws.width || 1280),
      height: Math.max(320, ws.height || 820),
    };
  };

  // Briefing derived state
  const segments = () => briefingAudioSegments();
  const total = () => segments().length;
  const idx = () => Math.max(0, Math.min(sipTts.index(), Math.max(0, total() - 1)));
  const displayIdx = () => seekDragIndex() ?? idx();
  const displaySegment = () => {
    const list = segments();
    if (list.length === 0) return currentBriefingSegment();
    return list[Math.max(0, Math.min(displayIdx(), list.length - 1))] ?? currentBriefingSegment();
  };

  // Shared active state across episode & briefing
  const isEpisode = () => mode() === "episode";
  const loading = () =>
    isEpisode() ? (globalAudioResolving() || globalAudioBuffering()) : sipTts.state() === "loading";
  const playing = () =>
    isEpisode() ? (globalAudioPlaying() && !globalAudioResolving()) : isBriefingAudioPlaying();

  const epDur = () => Math.max(0, globalAudioDuration() || globalEpisode()?.durationSec || 0);
  const epDisplayTime = () => {
    const frac = seekDragFrac();
    if (frac !== null && epDur() > 0) return frac * epDur();
    return globalAudioTime();
  };

  const progressFraction = () => {
    if (isEpisode()) {
      const frac = seekDragFrac();
      if (frac !== null) return frac;
      const d = epDur();
      if (d <= 0) return 0;
      return Math.min(1, Math.max(0, globalAudioTime() / d));
    }
    const tCount = total();
    if (tCount <= 0) return 0;
    return Math.min(1, Math.max(0, (displayIdx() + 1) / tCount));
  };

  const expandedWidth = () =>
    Math.min(FLOATING_PLAYER_EXPANDED_W, Math.max(296, viewport().width - FLOATING_PLAYER_MARGIN * 2));
  const drawerWidth = () => Math.max(0, expandedWidth() - FLOATING_PLAYER_COLLAPSED_SIZE);
  const currentBox = () => ({
    width: expanded() ? expandedWidth() : FLOATING_PLAYER_COLLAPSED_SIZE,
    height: FLOATING_PLAYER_EXPANDED_H,
  });

  const clampedPos = () => {
    const st = posState();
    const effectiveBottom = !st.custom && props.walking() ? 94 : st.pos.bottomY;
    const effectivePos: FloatingPlayerPos = {
      ...st.pos,
      bottomY: effectiveBottom,
    };
    return clampFloatingPlayerPos(effectivePos, viewport(), currentBox(), {
      margin: FLOATING_PLAYER_MARGIN,
      topSafeMargin,
    });
  };

  const setExpandedAnimated = (next: boolean) => {
    if (expanded() === next) return;
    if (!reduceMotion()) {
      pillRef?.animateLayout({
        type: "spring",
        stiffness: 360,
        damping: 37,
        mass: 1,
      });
    }
    expanded.set(next);
    try {
      void Storage.setItem(MINI_PIN_KEY, next ? "1" : "0").catch(() => {});
    } catch {
      // Ignore in headless environments without Storage
    }
  };

  const jumpToCurrentTarget = () => {
    if (Date.now() < suppressPressUntil) return;
    if (isEpisode()) {
      void openGlobalEpisodeDetail();
      return;
    }
    const seg = currentBriefingSegment();
    if (seg?.articleId) {
      sipTts.pause();
      void openArticleFromCommand(seg.articleId);
      return;
    }
    void selectChannel({ mode: "recommend", label: "为你推荐" });
  };

  const handleOrbPress = () => {
    if (Date.now() < suppressPressUntil) return;
    if (!expanded()) {
      setExpandedAnimated(true);
      return;
    }
    if (isEpisode()) {
      toggleGlobalEpisodePlay();
      return;
    }
    togglePauseBriefingAudio();
  };

  const posPan = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponderCapture: (_e, g) =>
      !seekDragging && Math.hypot(g.dx, g.dy) >= 5,
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: () => {
      const box = currentBox();
      dragBoxW = box.width;
      dragBoxH = box.height;
      const resolved = clampedPos();
      dragOriginLeft = resolved.left;
      dragOriginBottom = resolved.bottomY;
      suppressPressUntil = Date.now() + 260;
      draggingPos.set(true);
      dragLivePos.set({ left: dragOriginLeft, bottom: dragOriginBottom });
    },
    onPanResponderMove: (_e, g) => {
      const frame = clampDragFrame(
        dragOriginLeft + g.dx,
        dragOriginBottom - g.dy,
        viewport(),
        { width: dragBoxW, height: dragBoxH },
        { margin: FLOATING_PLAYER_MARGIN, topSafeMargin }
      );
      dragLivePos.set(frame);
    },
    onPanResponderRelease: () => {
      const frame = dragLivePos() ?? {
        left: dragOriginLeft,
        bottom: dragOriginBottom,
      };
      const nextPos = commitDragToFloatingPos(
        frame,
        viewport(),
        { width: dragBoxW, height: dragBoxH },
        { margin: FLOATING_PLAYER_MARGIN, topSafeMargin }
      );
      posState.set({ pos: nextPos, custom: true });
      try {
        void Storage.setItem(MINI_POS_KEY, JSON.stringify(nextPos)).catch(() => {});
      } catch {
        // Ignore in headless environments without Storage
      }
      dragLivePos.set(null);
      draggingPos.set(false);
      suppressPressUntil = Date.now() + 220;
    },
    onPanResponderTerminate: () => {
      const frame = dragLivePos();
      if (frame) {
        const nextPos = commitDragToFloatingPos(
          frame,
          viewport(),
          { width: dragBoxW, height: dragBoxH },
          { margin: FLOATING_PLAYER_MARGIN, topSafeMargin }
        );
        posState.set({ pos: nextPos, custom: true });
        try {
          void Storage.setItem(MINI_POS_KEY, JSON.stringify(nextPos)).catch(() => {});
        } catch {
          // Ignore in headless environments without Storage
        }
      }
      dragLivePos.set(null);
      draggingPos.set(false);
      suppressPressUntil = Date.now() + 220;
    },
  });

  const xToSegmentIndex = (x: number): number => {
    const tCount = total();
    if (tCount <= 1 || seekTrackW <= 0) return 0;
    const frac = Math.min(1, Math.max(0, x / seekTrackW));
    return Math.round(frac * (tCount - 1));
  };

  const xToFraction = (x: number): number => {
    if (seekTrackW <= 0) return 0;
    return Math.min(1, Math.max(0, x / seekTrackW));
  };

  const seekPan = PanResponder.create({
    onStartShouldSetPanResponder: () =>
      expanded() && (isEpisode() ? epDur() > 0 : total() > 1),
    onMoveShouldSetPanResponder: () =>
      expanded() && (isEpisode() ? epDur() > 0 : total() > 1),
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: (e) => {
      seekDragging = true;
      seekStartX = e.nativeEvent.locationX;
      if (isEpisode()) seekDragFrac.set(xToFraction(seekStartX));
      else seekDragIndex.set(xToSegmentIndex(seekStartX));
    },
    onPanResponderMove: (_e, g) => {
      if (isEpisode()) seekDragFrac.set(xToFraction(seekStartX + g.dx));
      else seekDragIndex.set(xToSegmentIndex(seekStartX + g.dx));
    },
    onPanResponderRelease: () => {
      if (isEpisode()) {
        const frac = seekDragFrac();
        seekDragFrac.set(null);
        seekDragging = false;
        suppressPressUntil = Date.now() + 180;
        if (frac !== null && epDur() > 0) seekGlobalEpisode(frac * epDur());
      } else {
        const target = seekDragIndex();
        seekDragIndex.set(null);
        seekDragging = false;
        suppressPressUntil = Date.now() + 180;
        if (target !== null) sipTts.seek(target);
      }
    },
    onPanResponderTerminate: () => {
      seekDragIndex.set(null);
      seekDragFrac.set(null);
      seekDragging = false;
    },
  });

  const activeImage = () => {
    const img = isEpisode()
      ? (globalEpisode()?.cover?.trim() || globalAudioResolvingMeta()?.cover?.trim())
      : displaySegment()?.image?.trim();
    if (!img || img === brokenImgUrl()) return "";
    return img;
  };

  const hasCover = () => Boolean(activeImage());

  const titleLabel = () => {
    if (isEpisode()) {
      const ep = globalEpisode();
      if (ep) return ep.titleZh || ep.title || "";
      return globalAudioResolvingMeta()?.title || t("player.loadingEpisode");
    }
    return displaySegment()?.label || "正在播报今日细品…";
  };

  const cycleEpisodeRate = () => {
    const cur = globalAudioRate();
    const curIdx = MINI_PLAYER_RATES.findIndex((r) => Math.abs(r - cur) < 0.05);
    const next = MINI_PLAYER_RATES[(curIdx + 1) % MINI_PLAYER_RATES.length] ?? 1;
    setGlobalAudioRate(next);
  };

  const rateLabel = () => {
    const r = globalAudioRate();
    return Number.isInteger(r) ? `${r}x` : `${r}x`;
  };

  const orbAriaLabel = () => {
    if (!expanded()) return isEpisode() ? "展开播控条" : "展开早报播控条";
    if (loading()) return isEpisode() ? "正在缓冲音频" : "正在加载早报";
    return playing() ? "暂停" : "继续播放";
  };

  const orbTooltipLabel = () => {
    if (expanded()) {
      if (loading()) return "正在缓冲…";
      return playing() ? "暂停" : "继续播放";
    }
    const label = titleLabel();
    return label ? `展开播控条 · ${label}` : "展开播控条";
  };

  const overlayBg = () => {
    if (!hasCover()) return "transparent";
    if (expanded()) {
      return orbHovered() ? "rgba(14, 14, 18, 0.54)" : "rgba(14, 14, 18, 0.36)";
    }
    if (loading()) return "rgba(14, 14, 18, 0.44)";
    if (orbHovered()) return "rgba(14, 14, 18, 0.52)";
    if (playing()) return "rgba(14, 14, 18, 0.08)";
    return "rgba(14, 14, 18, 0.44)";
  };

  const controlsTooltipDisabled = () => !expanded() || draggingPos();

  const iconBtnClass =
    "w-[26px] h-[26px] rounded-full items-center justify-center hover:bg-accent active:opacity-75";

  return (
    <If when={mode() !== null}>
      <View
        ref={(el) => {
          pillRef = el;
        }}
        testID={isEpisode() ? "global-mini-player" : "briefing-mini-player"}
        macos={SIP_BACKDROP.popover}
        {...posPan.panHandlers}
        style={(() => {
          const live = dragLivePos();
          const side = posState().pos.side;
          const clamped = clampedPos();
          return {
            ...(live
              ? { left: live.left, bottom: live.bottom }
              : side === "left"
                ? { left: clamped.edgeX, bottom: clamped.bottomY }
                : { right: clamped.edgeX, bottom: clamped.bottomY }),
            boxSizing: "border-box",
            width: expanded() ? expandedWidth() : FLOATING_PLAYER_COLLAPSED_SIZE,
            height: FLOATING_PLAYER_EXPANDED_H,
            borderRadius: FLOATING_PLAYER_EXPANDED_H / 2,
            padding: FLOATING_PLAYER_PILL_PAD,
            borderWidth: FLOATING_PLAYER_BORDER,
            flexDirection: "row",
            alignItems: "center",
            cursor: draggingPos() ? "grabbing" : "grab",
          };
        })()}
        class={
          draggingPos()
            ? "absolute z-40 border-sip-dot/28 bg-popover/95 shadow-2xl"
            : "absolute z-40 border-border/80 bg-popover/95 shadow-2xl"
        }
      >
        {/* LEFT (ALWAYS FIXED): 42×42 Cover + 60fps Canvas Progress Ring Orb */}
        <View
          testID={isEpisode() ? "global-mini-toggle" : "briefing-mini-toggle"}
          onPress={handleOrbPress}
          onMouseEnter={() => orbHovered.set(true)}
          onMouseLeave={() => orbHovered.set(false)}
          role="button"
          accessibilityLabel={orbAriaLabel()}
          tooltip={
            <SipTooltip
              label={orbTooltipLabel}
              placement="top"
              disabled={draggingPos}
            />
          }
          style={{
            width: FLOATING_PLAYER_ORB_SIZE,
            height: FLOATING_PLAYER_ORB_SIZE,
            flexShrink: 0,
            cursor: draggingPos() ? "grabbing" : "pointer",
          }}
          class="rounded-full items-center justify-center relative active:opacity-80"
        >
          <Canvas
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: FLOATING_PLAYER_ORB_SIZE,
              height: FLOATING_PLAYER_ORB_SIZE,
              pointerEvents: "none",
            }}
            draw={(cx) => {
              void currentThemeId();
              const scheme = colorScheme();
              const dragging = draggingPos();
              const frac = progressFraction();
              const accent = SIP_ACCENT.mark;
              const size = FLOATING_PLAYER_ORB_SIZE;
              const c = size / 2;
              const r = 19.5;

              cx.clearRect(0, 0, size, size);
              cx.lineCap = "round";
              cx.lineWidth = dragging ? 2.4 : 2.1;

              cx.strokeStyle =
                scheme === "dark"
                  ? dragging
                    ? "rgba(255, 255, 255, 0.28)"
                    : "rgba(255, 255, 255, 0.14)"
                  : dragging
                    ? "rgba(20, 22, 26, 0.24)"
                    : "rgba(20, 22, 26, 0.12)";
              cx.beginPath();
              cx.arc(c, c, r, 0, Math.PI * 2);
              cx.stroke();

              if (frac > 0) {
                cx.strokeStyle = accent;
                cx.beginPath();
                cx.arc(c, c, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
                cx.stroke();
              }
            }}
          />

          <View
            style={{ width: INNER_MEDALLION_SIZE, height: INNER_MEDALLION_SIZE }}
            class="rounded-full overflow-hidden items-center justify-center relative bg-primary"
          >
            <If when={hasCover()}>
              <Image
                src={activeImage()}
                onError={() => brokenImgUrl.set(activeImage())}
                style={{
                  width: INNER_MEDALLION_SIZE,
                  height: INNER_MEDALLION_SIZE,
                  objectFit: "cover",
                }}
              />
            </If>

            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                width: INNER_MEDALLION_SIZE,
                height: INNER_MEDALLION_SIZE,
                backgroundColor: overlayBg(),
                transitionProperty: reduceMotion() ? "none" : "background-color, opacity",
                transitionDuration: 150,
              }}
              class="items-center justify-center"
            >
              <If
                when={loading()}
                else={
                  <If
                    when={expanded()}
                    else={
                      <If
                        when={orbHovered()}
                        else={
                          <If
                            when={playing()}
                            else={
                              <Ico
                                icon={Play}
                                size={13.5}
                                class={hasCover() ? "text-white" : "text-primary-foreground"}
                              />
                            }
                          >
                            <If when={!hasCover()}>
                              <Ico
                                icon={Headphones}
                                size={14}
                                class="text-primary-foreground"
                              />
                            </If>
                          </If>
                        }
                      >
                        <Ico
                          icon={Maximize2}
                          size={13.5}
                          class={hasCover() ? "text-white" : "text-primary-foreground"}
                        />
                      </If>
                    }
                  >
                    <Ico
                      icon={playing() ? Pause : Play}
                      size={14}
                      class={hasCover() ? "text-white" : "text-primary-foreground"}
                    />
                  </If>
                }
              >
                <SipSpinner
                  size={14}
                  color={hasCover() ? "#FFFFFF" : activeThemePalette(colorScheme()).btnFg}
                />
              </If>
            </View>
          </View>
        </View>

        {/* RIGHT (ALWAYS MOUNTED): Clip wrapper + constant-width content for smooth spring morph */}
        <View
          style={{
            width: expanded() ? drawerWidth() : 0,
            height: FLOATING_PLAYER_ORB_SIZE,
            overflow: "hidden",
            flexShrink: 0,
            pointerEvents: expanded() ? "auto" : "none",
          }}
        >
          <View
            style={{
              width: drawerWidth(),
              height: FLOATING_PLAYER_ORB_SIZE,
              paddingLeft: 10,
              paddingRight: 2,
              opacity: expanded() ? 1 : 0,
              transform: expanded() ? "translateX(0px)" : "translateX(-8px)",
              transitionProperty: reduceMotion() ? "none" : "opacity, transform",
              transitionDuration: expanded() ? 220 : 130,
              transitionDelay: expanded() ? 40 : 0,
              transitionTimingFunction: "ease-out",
            }}
            class="flex-row items-center gap-2"
          >
            {/* Center Column: Clean single-line title + thin scrubber */}
            <View class="flex-1 min-w-0 justify-center gap-0.5">
              <View
                onPress={jumpToCurrentTarget}
                role="button"
                accessibilityLabel={
                  isEpisode()
                    ? t("player.backToDetail")
                    : currentBriefingSegment()?.articleId
                      ? "暂停早报并阅读原文"
                      : "打开今日早报"
                }
                tooltip={
                  <SipTooltip
                    label={() => {
                      if (isEpisode()) {
                        const show = globalEpisode()?.showTitle;
                        return show
                          ? `${t("player.backToDetail")} · ${show}`
                          : t("player.backToDetail");
                      }
                      return currentBriefingSegment()?.articleId
                        ? "暂停并阅读原文"
                        : "打开今日早报";
                    }}
                    placement="top"
                    disabled={controlsTooltipDisabled}
                  />
                }
                style={{ cursor: draggingPos() ? "grabbing" : "pointer" }}
                class="hover:opacity-75 active:opacity-60"
              >
                <View class="flex-row items-center gap-1.5 min-w-0">
                  <Text class="flex-1 min-w-0 text-[12.5px] leading-[17px] font-medium text-foreground line-clamp-1">
                    {titleLabel()}
                  </Text>
                  <If when={isEpisode()}>
                    <Text
                      style={{ flexShrink: 0 }}
                      class="text-[10.5px] leading-[15px] font-mono text-muted-foreground"
                    >
                      {globalAudioResolving()
                        ? "…"
                        : epDur() > 0
                          ? `${formatClock(epDisplayTime())} / ${formatClock(epDur())}`
                          : formatClock(epDisplayTime())}
                    </Text>
                  </If>
                </View>
              </View>

              <View
                testID={isEpisode() ? "global-mini-seek" : "briefing-mini-seek"}
                role="adjustable"
                accessibilityLabel={isEpisode() ? "播客播放进度" : "早报播报段落进度"}
                accessibilityValue={
                  isEpisode()
                    ? { min: 0, max: Math.max(1, Math.round(epDur())), now: Math.round(epDisplayTime()) }
                    : { min: 1, max: Math.max(1, total()), now: displayIdx() + 1 }
                }
                tooltip={
                  <SipTooltip
                    label={() =>
                      isEpisode()
                        ? `${formatDuration(epDisplayTime())} / ${epDur() > 0 ? formatDuration(epDur()) : "--:--"}`
                        : `第 ${displayIdx() + 1}/${Math.max(1, total())} 条${total() > 1 ? " · 拖动切换" : ""}`
                    }
                    placement="top"
                    disabled={controlsTooltipDisabled}
                  />
                }
                {...seekPan.panHandlers}
                onLayout={(e) => {
                  seekTrackW = e.bounds.size.width;
                }}
                style={{
                  cursor: (isEpisode() ? epDur() > 0 : total() > 1) ? "pointer" : "default",
                }}
                class="py-1 justify-center"
              >
                <View class="h-[3px] rounded-full bg-border/80 overflow-hidden">
                  <View
                    class={`h-full rounded-full ${SIP_ACCENT.dotBg}`}
                    style={{ width: `${Math.round(progressFraction() * 100)}%` }}
                  />
                </View>
              </View>
            </View>

            {/* Right Controls */}
            <If
              when={isEpisode()}
              else={
                <View class="flex-row items-center gap-0.5" style={{ flexShrink: 0 }}>
                  <View
                    testID="briefing-mini-pictorial"
                    onPress={() => {
                      if (Date.now() < suppressPressUntil) return;
                      openBriefingPictorial();
                    }}
                    role="button"
                    accessibilityLabel="打开实时画报模式"
                    tooltip={<SipTooltip label="实时画报模式" placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={iconBtnClass}
                  >
                    <Ico icon={Maximize2} size={12.5} class="text-foreground" />
                  </View>

                  <View
                    testID="briefing-mini-jump"
                    onPress={jumpToCurrentTarget}
                    role="button"
                    accessibilityLabel={
                      currentBriefingSegment()?.articleId
                        ? "跳进当前播报原文"
                        : "打开今日早报"
                    }
                    tooltip={
                      <SipTooltip
                        label={() =>
                          currentBriefingSegment()?.articleId
                            ? "暂停并阅读原文"
                            : "打开今日早报"
                        }
                        placement="top"
                        disabled={controlsTooltipDisabled}
                      />
                    }
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={iconBtnClass}
                  >
                    <Ico
                      icon={BookOpen}
                      size={13}
                      class={
                        currentBriefingSegment()?.articleId
                          ? "text-foreground"
                          : "text-muted-foreground"
                      }
                    />
                  </View>

                  <View
                    testID="briefing-mini-download"
                    onPress={() => {
                      if (Date.now() < suppressPressUntil) return;
                      void exportBriefingAudio();
                    }}
                    role="button"
                    accessibilityLabel={
                      briefingAudioExporting()
                        ? "取消下载早报音频"
                        : briefingAudioExportDone()
                          ? "已保存早报音频"
                          : "下载完整早报音频"
                    }
                    tooltip={
                      <SipTooltip
                        label={() =>
                          briefingAudioExporting()
                            ? `${briefingAudioExportStage() || "正在生成…"}（点击取消）`
                            : briefingAudioExportDone()
                              ? "已保存至「下载」"
                              : "下载完整早报音频"
                        }
                        placement="top"
                        disabled={controlsTooltipDisabled}
                      />
                    }
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={iconBtnClass}
                  >
                    <If
                      when={briefingAudioExporting()}
                      else={
                        <If
                          when={briefingAudioExportDone()}
                          else={<Ico icon={Download} size={13} class="text-muted-foreground" />}
                        >
                          <Ico icon={Check} size={13} class="text-emerald-600 dark:text-emerald-400" />
                        </If>
                      }
                    >
                      <SipSpinner size={12.5} />
                    </If>
                  </View>

                  <View
                    testID="briefing-mini-prev"
                    onPress={prevBriefingSegment}
                    role="button"
                    accessibilityLabel="上一条"
                    tooltip={<SipTooltip label="上一条" placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(idx() <= 0)}
                    style={{
                      cursor: idx() > 0 ? "pointer" : "default",
                      opacity: idx() > 0 ? 1 : 0.35,
                      ...sipButtonTransition(),
                    }}
                    class={iconBtnClass}
                  >
                    <Ico icon={SkipBack} size={13} class="text-foreground" />
                  </View>

                  <View
                    testID="briefing-mini-next"
                    onPress={nextBriefingSegment}
                    role="button"
                    accessibilityLabel="下一条"
                    tooltip={<SipTooltip label="下一条" placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(idx() + 1 >= total())}
                    style={{
                      cursor: idx() + 1 < total() ? "pointer" : "default",
                      opacity: idx() + 1 < total() ? 1 : 0.35,
                      ...sipButtonTransition(),
                    }}
                    class={iconBtnClass}
                  >
                    <Ico icon={SkipForward} size={13} class="text-foreground" />
                  </View>

                  <View
                    testID="briefing-mini-collapse"
                    onPress={() => setExpandedAnimated(false)}
                    role="button"
                    accessibilityLabel="收起为悬浮球"
                    tooltip={<SipTooltip label="收起为悬浮球" placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={iconBtnClass}
                  >
                    <Ico icon={Minimize2} size={13} class="text-muted-foreground" />
                  </View>

                  <View
                    testID="briefing-mini-close"
                    onPress={stopBriefingAudio}
                    role="button"
                    accessibilityLabel="停止早报"
                    tooltip={<SipTooltip label="停止早报" placement="top" disabled={controlsTooltipDisabled} />}
                    activeStyle={sipIconPressStyle(false)}
                    style={{ cursor: "pointer", ...sipButtonTransition() }}
                    class={iconBtnClass}
                  >
                    <Ico icon={X} size={13} class="text-muted-foreground" />
                  </View>
                </View>
              }
            >
              <View class="flex-row items-center gap-0.5" style={{ flexShrink: 0 }}>
                <View
                  testID="global-mini-back15"
                  onPress={() => skipGlobalEpisode(-15)}
                  role="button"
                  accessibilityLabel={t("player.skipBack15")}
                  tooltip={<SipTooltip label={() => t("player.skipBack15")} placement="top" disabled={controlsTooltipDisabled} />}
                  activeStyle={sipIconPressStyle(false)}
                  style={{ cursor: "pointer", ...sipButtonTransition() }}
                  class={iconBtnClass}
                >
                  <Ico icon={RotateCcw} size={12.5} class="text-foreground" />
                </View>

                <View
                  testID="global-mini-fwd30"
                  onPress={() => skipGlobalEpisode(30)}
                  role="button"
                  accessibilityLabel={t("player.skipForward30")}
                  tooltip={<SipTooltip label={() => t("player.skipForward30")} placement="top" disabled={controlsTooltipDisabled} />}
                  activeStyle={sipIconPressStyle(false)}
                  style={{ cursor: "pointer", ...sipButtonTransition() }}
                  class={iconBtnClass}
                >
                  <Ico icon={RotateCw} size={12.5} class="text-foreground" />
                </View>

                <View
                  testID="global-mini-rate"
                  onPress={cycleEpisodeRate}
                  role="button"
                  accessibilityLabel={t("player.playbackSpeed")}
                  tooltip={<SipTooltip label={() => `${t("player.playbackSpeed")} · ${rateLabel()}`} placement="top" disabled={controlsTooltipDisabled} />}
                  activeStyle={sipIconPressStyle(false)}
                  style={{ width: 32, height: 26, cursor: "pointer", flexShrink: 0, ...sipButtonTransition() }}
                  class="rounded-full items-center justify-center hover:bg-accent active:opacity-75"
                >
                  <Text class="text-[10.5px] font-mono font-medium text-muted-foreground">
                    {rateLabel()}
                  </Text>
                </View>

                <View
                  testID="global-mini-jump"
                  onPress={jumpToCurrentTarget}
                  role="button"
                  accessibilityLabel={t("player.backToDetail")}
                  tooltip={<SipTooltip label={() => t("player.backToDetail")} placement="top" disabled={controlsTooltipDisabled} />}
                  activeStyle={sipIconPressStyle(false)}
                  style={{ cursor: "pointer", ...sipButtonTransition() }}
                  class={iconBtnClass}
                >
                  <Ico icon={Maximize2} size={12.5} class="text-foreground" />
                </View>

                <View
                  testID="global-mini-collapse"
                  onPress={() => setExpandedAnimated(false)}
                  role="button"
                  accessibilityLabel="收起为悬浮球"
                  tooltip={<SipTooltip label="收起为悬浮球" placement="top" disabled={controlsTooltipDisabled} />}
                  activeStyle={sipIconPressStyle(false)}
                  style={{ cursor: "pointer", ...sipButtonTransition() }}
                  class={iconBtnClass}
                >
                  <Ico icon={Minimize2} size={13} class="text-muted-foreground" />
                </View>

                <View
                  testID="global-mini-close"
                  onPress={() => stopGlobalEpisode()}
                  role="button"
                  accessibilityLabel={t("player.stopEpisode")}
                  tooltip={<SipTooltip label={() => t("player.stopEpisode")} placement="top" disabled={controlsTooltipDisabled} />}
                  activeStyle={sipIconPressStyle(false)}
                  style={{ cursor: "pointer", ...sipButtonTransition() }}
                  class={iconBtnClass}
                >
                  <Ico icon={X} size={13} class="text-muted-foreground" />
                </View>
              </View>
            </If>
          </View>
        </View>
      </View>
    </If>
  );
}
