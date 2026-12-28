/**
 * [INPUT]: NSH 原文段落、可见文字和阅读偏好。
 * [OUTPUT]: 给正文选对齐方式、版心和行高。保留原字串与显式对齐。
 * [POS]: 文章、精读、对话与字幕共用。电子书沿用独立排版。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { TextViewBlock, TextViewDocument, TextViewInline } from "nsh/base";

// 根节点传递对齐，避免在 paragraph 覆盖原有居中、居右与逐段英文对齐。
export const proseParts = {
  table: { textAlign: "auto" },
  footnotes: { textAlign: "auto" },
  summary: { textAlign: "auto" },
  codeBlockCode: { textAlign: "auto" },
} as const;

function letters(sample: string) {
  const han = sample.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = sample.match(/\p{Script=Latin}+/gu)?.length ?? 0;
  return { han, latin };
}

export function englishProse(text: string) {
  const { han, latin } = letters(text.slice(0, 512).replace(/https?:\/\/[^\s)]+/g, ""));
  return latin > han;
}

// 只取开头的可见文字。网址、代码与长单词缺少伸缩空间。
export function proseAlign(text: string | null | undefined): "left" | "justify" {
  const sample = (text ?? "").slice(0, 512);
  if (sample.length < 18 || /[\r\n]|https?:\/\/|[A-Za-z0-9_./-]{20}|`/.test(sample)) return "left";
  const { han, latin } = letters(sample);
  return han >= 12 && han >= latin * 3 ? "justify" : "left";
}

// 保留紧凑、宽松和自定值。适中档按语种收窄行距。
export function proseHeight(size: number, ratio: number, english: boolean, preset = 1.85) {
  return Math.round(size * (ratio === preset ? (english ? 1.68 : 1.76) : ratio));
}

export function proseWidth(max: number, size: number, english: boolean, quiet: boolean) {
  if (quiet) return Math.min(max, Math.round(size * (english ? 34 : 32)));
  if (max !== 740) return max;
  return Math.min(max, Math.max(650, Math.round(size * (english ? 36 : 38))));
}

function paragraphSample(inlines: TextViewInline[]) {
  let sample = "";
  function visit(items: TextViewInline[]): boolean {
    for (const item of items) {
      if (sample.length >= 512) break;
      if (item.type === "text") sample += item.text.slice(0, 512 - sample.length);
      else if ("content" in item && item.content && item.type !== "custom") {
        if (!visit(item.content)) return false;
      } else if (item.type !== "footnoteReference") return false;
    }
    return true;
  }
  return visit(inlines) ? sample : "";
}

// TextView 从根样式继承两端对齐。逐段覆盖英文和含硬换行的正文。
// 只复制发生变化的容器。选文、朗读与划线仍使用相同的内联节点。
function flow<T extends { children: TextViewBlock[] }>(node: T): T {
  const children = paragraphs(node.children);
  return children === node.children ? node : { ...node, children };
}

function paragraphs(blocks: TextViewBlock[]): TextViewBlock[] {
  let changed: TextViewBlock[] | undefined;
  blocks.forEach((block, i) => {
    let next = block;
    if (block.type === "heading" || block.type === "paragraph") {
      if (block.align) return;
      if (block.type === "heading" || proseAlign(paragraphSample(block.content)) === "left") {
        next = { ...block, align: "left" };
      }
    } else if (block.type === "blockquote" || block.type === "details") {
      next = flow(block);
    } else if (block.type === "list") {
      const items = block.items.map(flow);
      if (items.some((item, n) => item !== block.items[n])) next = { ...block, items };
    }
    if (next !== block) (changed ??= blocks.slice())[i] = next;
  });
  return changed ?? blocks;
}

export function proseDocument(doc: TextViewDocument): TextViewDocument {
  const blocks = paragraphs(doc.blocks);
  return blocks === doc.blocks ? doc : { ...doc, blocks };
}
