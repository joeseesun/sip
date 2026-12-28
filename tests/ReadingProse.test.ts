/**
 * [INPUT]: NSH 原生文档、合成文章与阅读偏好。
 * [OUTPUT]: 核对中英文混排、内联原文、手动换行与不同版心的度量。
 * [POS]: 测试非书籍正文，不访问用户资料。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { test, expect } from "nsh/test";
import { TextView, type TextViewDocument } from "nsh/base";
import { englishProse, proseAlign, proseDocument, proseHeight, proseWidth } from "../src/components/readingProse";

const zh = "社交媒体上也冒出了有意思的 AI 原生娱乐形态，比如 Malfoid，一个性别转换版的 Draco Malfoy。";
const en = "Short lines in an English article should keep their natural word spacing.";

test("中文长段与混排按可用空间对齐，英文与长地址保留自然间距", () => {
  expect(englishProse(zh)).toBe(false);
  expect(englishProse(en + " 结束")).toBe(true);
  expect(proseAlign(zh)).toBe("justify");
  expect(proseAlign("第一章")).toBe("left");
  expect(proseAlign(en)).toBe("left");
  expect(proseAlign(en + " 中文标题")).toBe("left");
  expect(proseAlign(zh + " https://example.org/path")).toBe("left");
  expect(proseAlign(zh + " veryLongUnbreakableIdentifier")).toBe("left");
  expect(proseAlign(zh + "\n" + en)).toBe("left");
  expect(proseAlign(null)).toBe("left");
});

test("原文、链接和划线坐标不变，显式居中及硬换行独立生效", () => {
  const doc: TextViewDocument = { blocks: [
    { type: "paragraph", content: [{ type: "link", url: "https://example.org", content: [{type:"text",text:zh}] }] },
    { type: "paragraph", content: [{ type: "highlight", content: [{type:"text",text:en}] }] },
    { type: "paragraph", align: "center", content: [{type:"text",text:en}] },
    { type: "paragraph", content: [{type:"text",text:zh}, {type:"break"}, {type:"text",text:en}] },
    { type: "paragraph", content: [{type:"text",text:zh}, {type:"code",code:"x = 42"}] },
  ] };
  const original = JSON.stringify(doc);
  const out = proseDocument(doc);
  expect(TextView.plainText(out)).toBe(TextView.plainText(doc));
  expect(out.blocks[0]).toBe(doc.blocks[0]);
  expect(out.blocks[2]).toBe(doc.blocks[2]);
  for (const i of [1,3,4]) {
    const block = out.blocks[i], old = doc.blocks[i];
    if (block.type !== "paragraph" || old.type !== "paragraph") throw Error("段落类型发生改变");
    expect(block.align).toBe("left");
    expect(block.content).toBe(old.content);
  }
  expect(JSON.stringify(doc)).toBe(original);
  expect(proseDocument(out)).toBe(out);
});

test("嵌套列表、引文与英文标题分别处理，保持原有区块顺序", () => {
  const doc = TextView.parse("# Title\n\n> - **English** paragraph\n\n" + zh);
  const out = proseDocument(doc);
  expect(TextView.plainText(out)).toBe(TextView.plainText(doc));
  expect(JSON.stringify(out.blocks[0]).includes('"align":"left"')).toBe(true);
  expect(JSON.stringify(out.blocks[1]).includes('"align":"left"')).toBe(true);
  expect(out.blocks[2]).toBe(doc.blocks[2]);
});

test("标准版心随字号收放，窄版、宽版和自定行高保持原值", () => {
  expect(proseWidth(620, 17, false, false)).toBe(620);
  expect(proseWidth(860, 17, true, false)).toBe(860);
  expect(proseWidth(740, 18, false, false)).toBe(684);
  expect(proseWidth(740, 24, false, false)).toBe(740);
  expect(proseWidth(740, 17, true, true)).toBe(578);
  expect(proseHeight(20, 1.85, false)).toBe(35);
  expect(proseHeight(20, 1.88, true, 1.88)).toBe(34);
  expect(proseHeight(20, 2.1, true)).toBe(42);
});
