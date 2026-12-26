/**
 * [INPUT]: MediaWorkspace 提供校准段落、试听时间和跳转。audioCues 配对双语句子。
 * [OUTPUT]: AudioSubtitles 与 DesktopSubtitles 按行共用字幕字体和英文字体设置。桌面字幕悬停时显示播放和调色控件。窄屏按窗口宽度分行。
 * [POS]: 音频双栏视图优先显示完整当前句。共用字幕偏好与译文，不请求转写，也不启动第二个播放器。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal, Storage, Text, View } from "nsh";
import { ColorArea, ColorPicker, ColorSlider, ColorSwatch } from "nsh/base";
import { currentWindow, displays, Window, type WindowState } from "nsh/desktop";
import type { JSX } from "nsh/jsx-runtime";
import type { EpisodeDetail, TranscriptSegment } from "../types";
import { companionPrefs, notify, sipSettings } from "../store/appStore";
import { audioCues, captionLines, type AudioCue } from "../utils/audioCues";
import { isNonChineseText } from "../utils/bilingual";
import { resolveEnglishFontFamily, resolveEnglishFontSize, resolveFontFamily } from "../utils/fonts";
import { formatClock } from "../utils/format";
import { hudDisplay } from "../utils/hudPlacement";
import { t } from "../utils/i18n";
import { isDarkHex, normalizeSubColor, SUB_COLOR_SWATCHES } from "../utils/subtitleColors";
import { isCjk } from "../utils/subtitleText";
import { Check, ChevronLeft, Ico, Palette, RotateCcw, X } from "./Icons";
import { MEDIA_RATES } from "./PlaybackControls";
import { SipIconButton } from "./SipChrome";
import { SipTooltip } from "./SipTooltip";

interface AudioTimeline {
  detail: () => EpisodeDetail;
  lines: () => TranscriptSegment[];
  index: () => number;
  time: () => number;
}

function audioTrack(props: AudioTimeline, compact: () => boolean) {
  // 进度条拖动只预览。处在无声片段时不把上句一直留在屏幕上。
  const row = computed(() => {
    const playing = props.index();
    if (playing >= 0) return playing;
    const lines = props.lines();
    const at = props.time();
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid].start < at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  });
  const cues = (i: number) => audioCues(
    props.lines()[i], props.detail().zh?.[i], props.detail().study, compact(),
  );
  const current = computed(() => cues(row()));
  const following = computed(() => cues(row() + 1));
  const piece = computed(() => {
    const parts = current();
    if (parts.length < 2) return 0;
    const at = props.time();
    let i = 0;
    while (i + 1 < parts.length && parts[i + 1].start <= at) ++i;
    return i;
  });
  const now = computed(() => current()[piece()]);
  const waiting = computed(() => props.index() < 0 && props.time() > 0);
  const next = computed(() => current()[piece() + 1] ?? following()[0]);
  return { now, waiting, next };
}

function subtitleLines(cue: AudioCue) {
  return captionLines(cue, sipSettings().subtitleMode, sipSettings().subtitleOrder !== "orig-first");
}

function usesEnglishFont(text: string) {
  return (!isCjk(text) && /[a-z]/i.test(text)) || isNonChineseText(text);
}

function subtitleFontFamily(foreign: boolean) {
  const font = companionPrefs().subtitleFont;
  return foreign ? resolveEnglishFontFamily(sipSettings().englishFontFamily, font) : resolveFontFamily(font);
}

function subtitleFontSize(nominal: number, foreign: boolean) {
  return foreign ? resolveEnglishFontSize(nominal, sipSettings().englishFontSizeOffset, 12, 32) : nominal;
}

const colorKey = "sip.desktopSubtitles.color.v1";
const savedColor = signal<string | undefined>(undefined);
let colorLoaded = false;

function loadDesktopColor() {
  if (colorLoaded) return;
  colorLoaded = true;
  void Storage.getItem(colorKey).then(value => {
    if (!savedColor()) savedColor.set(normalizeSubColor(value));
  }).catch(() => { colorLoaded = false; });
}

function DesktopColorPicker(props: {
  compact: () => boolean;
  color: () => string;
  preview: (color: string) => void;
}) {
  const swatches = [...SUB_COLOR_SWATCHES, { id: "black", hex: "#14161a" }];
  const thumb = "w-3.5 h-3.5 rounded-full border-2 border-white shadow-sm";
  return <ColorPicker class={props.compact() ? "items-center gap-1" : "flex-row items-center gap-2"}
    value={props.color()} format="hex"
    onChange={({ formatted }) => props.preview(formatted)}
    onChangeEnd={({ formatted }) => {
      const color = normalizeSubColor(formatted);
      if (!color) return;
      savedColor.set(color);
      void Storage.setItem(colorKey, color).catch(() => notify(t("media.colorSaveFailed"), "error"));
    }}>
    <View class={props.compact() ? "flex-row gap-1" : "flex-row gap-2"}>
      <Each of={swatches}>{swatch =>
        <ColorSwatch testID={"desktop-color-" + swatch().id} color={swatch().hex}
          class="w-6 h-6 items-center justify-center rounded-full border border-black/15"
          style={{ cursor: "pointer" }}>
          <If when={props.color() === swatch().hex}>
            <Ico icon={Check} size={14} class={isDarkHex(swatch().hex) ? "text-white" : "text-black"} />
          </If>
        </ColorSwatch>
      }</Each>
    </View>
    <View class="flex-row items-center gap-2">
      <ColorArea testID="desktop-color-area" accessibilityLabel={t("media.saturationBrightness")}
        class={props.compact() ? "w-24 h-8" : "w-28 h-8"} panelClass="rounded-md" thumbClass={thumb} fillThumb />
      <ColorSlider testID="desktop-color-hue" accessibilityLabel={t("media.hue")} channel="hue"
        class={(props.compact() ? "w-24" : "w-28") + " h-7 justify-center px-2"} trackClass="h-3 rounded-full" thumbClass={thumb} fillThumb />
    </View>
  </ColorPicker>;
}

export function DesktopSubtitles(props: AudioTimeline & {
  playbackControls: () => JSX.Element;
  paused: () => boolean;
  rate: () => number;
  changeRate: (rate: number) => void;
  close: () => void;
}) {
  const screen = hudDisplay(displays(), currentWindow().state()?.display?.id);
  if (!screen) return null;
  loadDesktopColor();
  const { origin, size } = screen.visibleBounds ?? screen.bounds;
  const width = Math.min(820, Math.floor(size.width * 0.9));
  // 恢复的浮窗宽度与当前显示器宽度可以不同。工具栏以实测值分行。
  const panelWidth = signal(width);
  const compact = computed(() => panelWidth() < 580);
  const rates = computed(() => compact() ? [MEDIA_RATES.slice(0, 4), MEDIA_RATES.slice(4)] : [MEDIA_RATES]);
  const position = {
    x: Math.round(origin.x + (size.width - width) / 2),
    y: Math.round(origin.y + Math.max(0, size.height - (width < 580 ? 280 : 224))),
  };
  function fitPanel({ bounds }: Pick<WindowState, "bounds">) {
    const panel = Window.get("desktop-subtitles");
    const display = panel?.state()?.display ?? screen;
    if (!panel || !display) return;
    const area = display.visibleBounds ?? display.bounds;
    const { x, y } = bounds.origin;
    const w = Math.min(bounds.size.width, Math.floor(area.size.width * 0.9));
    const left = Math.max(area.origin.x, Math.min(x, area.origin.x + area.size.width - w));
    const top = Math.max(area.origin.y, Math.min(y, area.origin.y + area.size.height - bounds.size.height));
    if (Math.abs(left - x) > 0.5 || Math.abs(top - y) > 0.5 || w < bounds.size.width) {
      panel.setBounds({ origin: { x: left, y: top }, size: { width: w } });
    }
  }
  const { now } = audioTrack(props, () => true);
  const lines = computed(() => {
    const cue = props.index() >= 0 ? now() : undefined;
    return cue ? subtitleLines(cue) : [];
  });
  const fontSize = () => Math.min(26, (sipSettings().subtitleFontSize || 15) + 6);
  function desktopSize(text: string, index: number, foreign: boolean) {
    const requested = subtitleFontSize(fontSize() - index * 3, foreign);
    if (!compact()) return requested;
    // 窄屏每种语言至多三行。按字宽估算上限，为英文整词折行留余量。
    const units = Math.max(1, text.length * (foreign ? 0.57 : 1));
    const fit = Math.floor((panelWidth() - 24) * 2.8 / units);
    return Math.min(requested, Math.max(13, Math.min(21, fit)));
  }
  const menu = signal<"playback" | "rate" | "color" | null>(null);
  const toolbar = computed(() => menu() ?? (props.paused() && !lines().length ? "playback" : null));
  const preview = signal<string | undefined>(undefined);
  const ink = () => preview() ?? savedColor() ?? "#ffffff";
  const outline = computed(() => {
    const edge = isDarkHex(ink()) ? "rgba(255,255,255,0.95)" : "rgba(0,0,0,0.95)";
    return `0 0 1px ${edge}, 0 1px 3px ${edge}`;
  });

  function showPlayback() {
    preview.set(undefined);
    menu.set("playback");
  }

  return <Window id="desktop-subtitles" kind="panel" title={t("media.desktopSubtitles")}
    open={lines().length > 0 || toolbar() !== null} onOpenChange={props.close}
    display={screen.id} defaultPosition={position} defaultSize={{ width, height: 90 }}
    restoreBounds sizeToContent="height" onBoundsChange={fitPanel} frame="none" transparent shadow={false}
    level="floating" workspaces="all" focusable={false} activate={false} resizable={false} taskbar={false}>
    <View testID="desktop-panel" onMouseEnter={showPlayback}
      onLayout={event => panelWidth.set(event.bounds.size.width)}
      onMouseLeave={() => { menu.set(null); preview.set(undefined); }}>
      <View class={(compact() ? "h-[88px]" : "h-[54px]") + " items-center justify-center"}>
        <If when={toolbar()}>
          <View testID="desktop-controls" desktop={{ windowDrag: false }}
            class={(compact() ? "gap-1 px-1.5" : "gap-1.5 px-2") +
              " py-1.5 flex-row items-center rounded-2xl border border-border bg-sidebar shadow-sm"}>
            <If when={toolbar() === "playback"} else={
              <SipIconButton testID="desktop-return" icon={ChevronLeft}
                accessibilityLabel={t("media.playbackControls")} onPress={showPlayback} />
            }>
              {props.playbackControls()}
              <View testID="desktop-rate" role="button" accessibilityLabel={t("media.playbackRate")}
                onPress={() => menu.set("rate")} style={{ cursor: "pointer" }}
                class="h-[26px] min-w-[36px] px-2 items-center justify-center rounded-md border border-border bg-card hover:bg-accent">
                <Text class="text-[11px] font-mono text-muted-foreground">{props.rate()}×</Text>
              </View>
              <SipIconButton testID="desktop-color" icon={Palette} iconSize={16}
                accessibilityLabel={t("media.captionColor")} onPress={() => menu.set("color")} />
            </If>
            <If when={toolbar() === "rate"}>
              <View class="items-center gap-1">
                <Each of={rates()}>{row =>
                  <View class="flex-row items-center">
                    <Each of={row()}>{rate =>
                      <View testID={"desktop-rate-" + rate()} role="button" accessibilityLabel={rate() + "×"}
                        accessibilityState={{ selected: rate() === props.rate() }} style={{ cursor: "pointer" }}
                        onPress={() => { props.changeRate(rate()); showPlayback(); }}
                        class={rate() === props.rate()
                          ? "h-7 px-2 rounded-lg justify-center bg-sip-dot/15"
                          : "h-7 px-2 rounded-lg justify-center hover:bg-accent"}>
                        <Text class={rate() === props.rate() ? "text-xs text-sip-accent font-semibold" : "text-xs text-foreground"}>
                          {rate()}×
                        </Text>
                      </View>
                    }</Each>
                  </View>
                }</Each>
              </View>
            </If>
            <If when={toolbar() === "color"}>
              <DesktopColorPicker compact={compact} color={ink} preview={color => preview.set(color)} />
            </If>
            <View class="h-4 w-px bg-border" />
            <SipIconButton testID="desktop-subtitle-close" icon={X} iconSize={15}
              accessibilityLabel={t("media.hideDesktopSubs")} onPress={props.close} />
          </View>
        </If>
      </View>
      <View testID="desktop-current" accessibilityLabel={lines().join(" ")}
        desktop={{ windowDrag: true }} style={{ cursor: "grab" }} class={compact() ? "gap-1 px-3 pb-2" : "gap-1 px-8 pb-2"}>
        <Each of={lines()}>{(line, index) => {
          const foreign = computed(() => usesEnglishFont(line()));
          return <Text class={index() === 0 ? "text-center font-medium" : "text-center"}
            adjustsFontSizeToFit minimumFontScale={0.7}
            style={{
              fontFamily: subtitleFontFamily(foreign()),
              fontSize: desktopSize(line(), index(), foreign()),
              color: ink(), textShadow: outline(), numberOfLines: compact() ? 3 : 2,
            }}>{line()}</Text>;
        }}</Each>
      </View>
    </View>
  </Window>;
}

export function AudioSubtitles(props: AudioTimeline & { seek: (at: number) => void }) {
  const width = signal(600);
  const height = signal(360);
  const compact = computed(() => width() < 510 || height() < 255);
  const { now, waiting, next } = audioTrack(props, compact);
  const currentHeight = signal(140);
  // 以排版后的实际高度为准。先尊重用户开关，再在空间足够时展示下一句预读。
  const showNext = computed(
    () =>
      sipSettings().audioSubtitlesShowNext !== false &&
      height() - currentHeight() >= (width() < 460 ? 208 : 178)
  );

  function Caption(p: { cue: () => AudioCue; preview?: boolean }) {
    const pair = computed(() => subtitleLines(p.cue()));
    const upcoming = () => Boolean(p.preview) || waiting();
    const action = () => t(upcoming() ? "media.nextSentence" : "media.replaySentence");
    const stamp = () => formatClock(p.cue().start);

    const sizeLimit = computed(() => {
      if (p.preview) return 18;
      const maxSize = compact() ? 22 : 31;
      if (height() >= 8 * maxSize * 1.5 + 46) return maxSize;
      // 预留时间戳和间距。按中英文字宽估算行数，大字号优先在窄屏换行。
      const available = Math.max(1, Math.min(700, width()) - 24);
      const widths = pair().map(s => s.length * (usesEnglishFont(s) ? 0.55 : 1));
      for (let size = maxSize; size > 13; --size) {
        const rows = widths.reduce((n, em) => n + Math.min(4, Math.ceil(em * size / available)), 0);
        if (rows * Math.round(size * 1.5) + 46 <= height()) return size;
      }
      return 13;
    });

    function Line(l: { second?: boolean }) {
      const text = () => pair()[l.second ? 1 : 0] ?? "";
      const foreign = computed(() => usesEnglishFont(text()));
      const size = computed(() => {
        const base = sipSettings().subtitleFontSize || 15;
        const emphasis = p.preview ? 0 : compact() ? 4 : 7;
        const nominal = l.second ? base + (p.preview ? -1 : 1) : base + emphasis;
        return Math.min(subtitleFontSize(nominal, foreign()), sizeLimit());
      });
      return <Text
        testID={"audio-" + (p.preview ? "next" : "current") + (l.second ? "-secondary" : "-primary")}
        class={l.second || upcoming() ? "text-muted-foreground text-center" : "text-foreground text-center"}
        adjustsFontSizeToFit minimumFontScale={0.72}
        style={{
          fontFamily: subtitleFontFamily(foreign()),
          fontSize: size(), lineHeight: Math.round(size() * 1.5),
          fontWeight: l.second || upcoming() ? "400" : "500",
          numberOfLines: p.preview ? 3 : 4,
        }}>{text()}</Text>;
    }

    return <View testID={p.preview ? "audio-next" : "audio-current"} role="button"
      accessibilityLabel={action() + " " + stamp() + " " + pair().join(" ")}
      tooltip={<SipTooltip label={action} placement="top" />}
      onPress={() => props.seek(p.cue().start)}
      onLayout={e => { if (!p.preview) currentHeight.set(Math.ceil(e.bounds.size.height)); }}
      style={{ cursor: "pointer", flexShrink: 0, maxWidth: p.preview ? 620 : 700 }}
      class="w-full items-center rounded-xl py-2 px-3 gap-1.5 hover:bg-accent active:opacity-75">
      <View class="flex-row items-center gap-1">
        <If when={!upcoming()} else={<Text class="text-[11px] text-muted-foreground">{t("media.nextSentence")}</Text>}>
          <Ico icon={RotateCcw} size={12} class="text-sip-accent" />
        </If>
        <Text class={upcoming() ? "text-[11px] font-mono text-muted-foreground" : "text-[12px] font-mono font-medium text-sip-accent"}>
          {stamp()}
        </Text>
      </View>
      <Line />
      <If when={Boolean(pair()[1])}><Line second /></If>
    </View>;
  }

  return <View testID="audio-subtitles" class="flex-1 min-h-0 items-center justify-start overflow-hidden"
    style={{
      paddingTop: Math.min(36, Math.max(10, Math.round(height() * 0.075))),
      paddingBottom: 12,
    }}
    onLayout={e => {
      width.set(Math.round(e.bounds.size.width));
      height.set(Math.round(e.bounds.size.height));
    }}>
    <If when={now()}>{cue => <Caption cue={cue} />}</If>
    <If when={showNext() && !waiting() && now() ? next() : null}>{cue =>
      <View class="w-full items-center" style={{ marginTop: Math.min(22, Math.max(10, Math.round(height() * 0.04))) }}>
        <Caption cue={cue} preview />
      </View>
    }</If>
  </View>;
}
