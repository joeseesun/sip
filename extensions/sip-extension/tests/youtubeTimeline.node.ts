/**
 * [INPUT]: 合成 YouTube 字幕事件、播放时间、剪藏单集回执。
 * [OUTPUT]: 验证长句分屏、词级时间、双轨顺序、跳转和剪藏失败重试。
 * [POS]: 与 youtube_e2e 的浏览器操作互补，独立验证数据边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import test from "node:test";
import assert from "node:assert/strict";
import { youtubeTimeline, atTime, YoutubeTracks } from "../src/lib/youtubeTimeline.ts";
import { parseJson3Captions } from "../src/lib/videoCaptionFormats.ts";
import { createClipSession, youtubeWatchUrl } from "../src/lib/clipReceipt.ts";

test("YouTube 长段按时间顺序拆分，原文完整，关掉合并仍限长", () => {
  const text =
    "Sometimes they actually want something a little deeper, you know. And figuring out that thing that they want is fairly hard. So sometimes we miss it, and I think this is a place where competition helps.";
  for (const merge of [true, false]) {
    const rows = youtubeTimeline([{ start: 89, end: 101, text }], merge);
    assert.equal(rows.map((r) => r.text).join(" "), text);
    assert.ok(rows.every((r) => r.text.length <= 56 && r.end > r.start && r.end - r.start <= 4.81));
    assert.ok(rows.length >= 4);
    assert.equal(atTime(rows, 88.99), -1);
    assert.equal(atTime(rows, rows[1].start), 1);
    assert.ok(!rows[atTime(rows, 89)].text.includes("competition"));
    assert.equal(atTime(rows, 101), -1);
  }
});
test("中文无空格也能分句，保留所有标点", () => {
  const text =
    "视频中的字幕需要按语义分成短句，尽量保留完整意思。这是一段中文测试文本，用来确认换句时不会遗漏文字。";
  const rows = youtubeTimeline([{ start: 0, end: 11, text }], true);
  assert.equal(rows.map((r) => r.text).join(""), text);
  assert.ok(rows.every((r) => r.text.length <= 28));
});
test("词级时间优先，下一句覆盖重叠尾部，空隙无残句", () => {
  const cues = parseJson3Captions({
    events: [
      {
        tStartMs: 0,
        dDurationMs: 15000,
        segs: [
          { utf8: "Here is a good example." },
          { utf8: "  Next comes a longer thought.", tOffsetMs: 1420 },
        ],
      },
      { tStartMs: 5000, dDurationMs: 900, segs: [{ utf8: "Done!" }] },
      { tStartMs: 8100, dDurationMs: 1000, segs: [{ utf8: "More." }] },
    ],
  });
  const rows = youtubeTimeline(cues, true);
  assert.equal(rows[1].start, 1.42);
  assert.equal(rows[1].end, 5);
  assert.equal(atTime(rows, 5), 2);
  assert.equal(atTime(rows, 6), -1);
});
test("迟到译轨只补译文，反序到达也不丢原文。旧视频回包不能串片", () => {
  for (const reverse of [true, false]) {
    const tracks = new YoutubeTracks();
    const original = [{ start: 1, end: 4, text: "Keep the original." }];
    const zh = [{ start: 1, end: 4, text: "保留原文。" }];
    const base = "/api/timedtext?v=abc&lang=en";
    const steps = [
      () => tracks.receive(base, "abc", original),
      () => tracks.receive(base + "&tlang=zh-Hans", "abc", zh),
    ];
    if (reverse) steps.reverse();
    steps.forEach((f) => f());
    assert.equal(tracks.receive(base, "xyz", zh), false);
    assert.equal(tracks.receive(base + "&tlang=es", "abc", zh), false);
    assert.deepEqual(tracks.timeline(true), [{ ...original[0], zh: "保留原文。" }]);
  }
});
test("只剪藏当前 YouTube 单集，回执必须有单集编号。失败能重试，成功短时去重", async () => {
  const url = "https://www.youtube.com/watch?v=SiPTest0001&list=PL123&t=89s";
  const canonical = "https://www.youtube.com/watch?v=SiPTest0001";
  assert.equal(youtubeWatchUrl(url), canonical);
  assert.equal(youtubeWatchUrl("https://m.youtube.com/shorts/SiPTest0001"), canonical);
  assert.equal(youtubeWatchUrl("https://notyoutube.com/watch?v=SiPTest0001"), null);
  assert.equal(youtubeWatchUrl("https://www.youtube.com/playlist?list=PL123"), null);
  let calls = 0;
  const save = createClipSession(
    () => ({ url, kind: "media" }),
    async () => (++calls === 1 ? { ok: true } : { ok: true, episodeId: "one" }),
    () => {},
    () => url,
  );
  assert.equal((await save()).ok, false);
  assert.equal((await save()).episodeId, "one");
  await save();
  assert.equal(calls, 2);
});
