/**
 * [INPUT]: 两个测试频道和可控的原生缓存回执。
 * [OUTPUT]: 挂载两张同址封面，显示读取次数与加载结果。
 * [POS]: PodcastCover.test.tsx 的隔离窗口。禁止读取用户资料。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { sipApi } from "../src/api/client";
import { PodcastCover } from "../src/components/PodcastCover";

const url = signal("https://example.org/a.jpg");
const calls = signal(0), loaded = signal("");
const photo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
let release = () => {};
sipApi.cachedPodcastCover = async key => {
  calls.update(count => count + 1);
  if (key.endsWith("a.jpg")) await new Promise<void>(resolve => { release = resolve; });
  return photo;
};

mount(() => <Window id="main" title="封面缓存">
  <View>
    <Text>读取{calls()}次</Text>
    <Text>已显示{loaded()}</Text>
    <View testID="next" role="button" onPress={() => url.set("https://example.org/b.jpg")}><Text>换台</Text></View>
    <View testID="back" role="button" onPress={() => url.set("https://example.org/a.jpg")}><Text>返回</Text></View>
    <View testID="release" role="button" onPress={() => release()}><Text>交付旧图</Text></View>
    <PodcastCover src={url()} onLoad={() => loaded.set(url().slice(-5))} style={{ width: 48, height: 48 }} />
    <PodcastCover src={url()} style={{ width: 96, height: 96 }} />
  </View>
</Window>);
