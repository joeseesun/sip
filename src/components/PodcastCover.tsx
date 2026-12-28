/**
 * [INPUT]: sipApi 读取本机封面。Image 下载未命中的原图。
 * [OUTPUT]: PodcastCover 为频道、单集和播放器复用封面。
 * [POS]: 按原址合并读取。最近显示的封面最多占八百万字符。换台后丢弃旧回执。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { cleanup, effect, Image, type ImageProps, signal } from "nsh";
import { sipApi } from "../api/client";

type Props = Pick<ImageProps, "class" | "style"> & {
  src: string;
  bypass?: boolean;
  onLoad?: () => void;
  onError?: () => void;
};

const pending = new Map<string, Promise<string>>();
const recent = new Map<string, { uri: string; until: number }>();
let chars = 0;

function forget(url: string) {
  chars -= recent.get(url)?.uri.length ?? 0;
  recent.delete(url);
}

function remember(url: string, uri: string, until = Date.now() + 6 * 60 * 60 * 1000) {
  forget(url);
  chars += uri.length;
  recent.set(url, { uri, until });
  while (chars > 8_000_000 || recent.size > 192) forget(recent.keys().next().value!);
}

function read(url: string) {
  const current = pending.get(url);
  if (current) return current;
  const task = sipApi.cachedPodcastCover(url).then(uri => {
    if (!uri || !/^data:image\/(jpeg|png|webp);base64,/.test(uri)) return url;
    remember(url, uri);
    return uri;
  }).catch(() => url).finally(() => pending.delete(url));
  pending.set(url, task);
  return task;
}

export function PodcastCover(p: Props) {
  const photo = signal<{ url: string; src: string } | null>(null);
  effect(() => {
    const url = p.src;
    if (p.bypass || !/^https?:\/\//.test(url) || /^http:\/\/(127\.|localhost[:/]|\[::1\])/.test(url)) {
      photo.set(url ? { url, src: url } : null);
      return;
    }
    const hit = recent.get(url);
    if (hit && hit.until > Date.now()) {
      remember(url, hit.uri, hit.until);
      photo.set({ url, src: hit.uri });
      return;
    }
    photo.set(null);
    let live = true;
    cleanup(() => { live = false; });
    void read(url).then(src => { if (live) photo.set({ url, src }); });
  });

  // 以本次交付的对象为键。相同网址回退原图时也换掉旧的解码回调。
  return <Each of={photo() && photo()?.url === p.src ? [photo()!] : []}>
    {item => {
      const current = item();
      return <Image src={current.src} fadeDuration={0} class={p.class} style={p.style}
        onLoad={() => { if (photo() === current) p.onLoad?.(); }}
        onError={() => {
          if (photo() !== current) return;
          if (current.src === current.url) return p.onError?.();
          forget(current.url);
          photo.set({ url: current.url, src: current.url });
        }} />;
    }}
  </Each>;
}
