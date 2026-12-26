/**
 * [INPUT]: AI 回答原始 Markdown 字符串（含可选 `<think>` 块与 `• ` 项目符号）。
 * [OUTPUT]: 安全转义后的 HTML，支持标题、加粗、斜体、删除线、行内代码、可复制围栏代码块、有序/无序及嵌套列表、无左竖线引用块、GFM 表格、安全外链与思考过程折叠。
 * [POS]: 侧栏与网页抽屉渲染 AI 回答的零依赖呈现工具。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

function escapeHtml(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(raw: string): string {
  return escapeHtml(raw).replace(/'/g, "&#39;");
}

export function splitThinkContent(raw: string): { think: string; answer: string } {
  const text = String(raw ?? "");
  const parts: string[] = [];
  let answer = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
    const cleaned = inner.trim();
    if (cleaned) parts.push(cleaned);
    return "\n\n";
  });
  // Handle unclosed trailing <think> tag during partial output
  const openMatch = /<think>([\s\S]*)$/i.exec(answer);
  if (openMatch) {
    const cleaned = openMatch[1].trim();
    if (cleaned) parts.push(cleaned);
    answer = answer.slice(0, openMatch.index);
  }
  return { think: parts.join("\n\n").trim(), answer: answer.trim() };
}

function normalizeBullets(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as "`" | "~";
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (
        ch === fenceChar &&
        marker.length >= fenceLen &&
        /^[ \t]*$/.test(line.slice(fenceMatch[0].length))
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (!fenceChar) {
      lines[i] = line.replace(/^([ \t]*)•[ \t]+(.*)$/, "$1- $2");
    }
  }
  return lines.join("\n");
}

function formatInline(raw: string): string {
  // 1. Extract inline code spans before escaping / formatting so code stays verbatim
  const codes: string[] = [];
  let text = String(raw ?? "").replace(/(`+)([^`\n]+?)\1/g, (_m, _tick, code: string) => {
    const idx = codes.length;
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `\uE001CODE${idx}\uE002`;
  });

  // 2. Escape all remaining text
  text = escapeHtml(text);

  // 3. Extract safe links `[label](url)` (only http/https allowed)
  const links: string[] = [];
  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (full, label: string, url: string) => {
    const decoded = url.replace(/&amp;/g, "&").replace(/&quot;/g, '"');
    if (!/^https?:\/\//i.test(decoded)) return full;
    const idx = links.length;
    links.push(
      `<a href="${escapeAttr(decoded)}" target="_blank" rel="noopener noreferrer">${label}</a>`,
    );
    return `\uE001LINK${idx}\uE002`;
  });

  // 4. Bold, italic, strikethrough
  text = text
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([^\n]*?\S)__/g, "<strong>$1</strong>")
    .replace(/~~(?=\S)([^\n]*?\S)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, "$1<em>$2</em>");

  // 5. Restore protected tokens
  text = text
    .replace(/\uE001LINK(\d+)\uE002/g, (_m, idx) => links[Number(idx)] ?? "")
    .replace(/\uE001CODE(\d+)\uE002/g, (_m, idx) => codes[Number(idx)] ?? "");

  return text;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
}

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

interface ListItem {
  indent: number;
  ordered: boolean;
  text: string;
}

function parseListBlock(items: ListItem[]): string {
  if (!items.length) return "";
  let html = "";
  let idx = 0;

  const renderLevel = (baseIndent: number): string => {
    if (idx >= items.length) return "";
    const ordered = items[idx].ordered;
    const tag = ordered ? "ol" : "ul";
    let out = `<${tag}>`;
    while (idx < items.length) {
      const cur = items[idx];
      if (cur.indent < baseIndent) break;
      if (cur.indent === baseIndent && cur.ordered !== ordered) break;
      if (cur.indent > baseIndent) {
        out += renderLevel(cur.indent);
        continue;
      }
      idx += 1;
      out += `<li>${formatInline(cur.text)}`;
      if (idx < items.length && items[idx].indent > baseIndent) {
        out += renderLevel(items[idx].indent);
      }
      out += "</li>";
    }
    out += `</${tag}>`;
    return out;
  };

  while (idx < items.length) {
    html += renderLevel(items[idx].indent);
  }
  return html;
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i];
  if (/^[ \t]*(`{3,}|~{3,})/.test(line)) return true;
  if (/^#{1,4}\s+/.test(line)) return true;
  if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) return true;
  if (/^>\s?/.test(line)) return true;
  if (/^(\s*)(?:[-*+]|\d+\.)\s+/.test(line)) return true;
  if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) return true;
  return false;
}

export function stabilizeStreamingMarkdown(raw: string): string {
  const text = String(raw ?? "");
  if (!text) return "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^[ \t]*(`{3,}|~{3,})/);
    if (m) {
      const marker = m[1];
      const ch = marker[0] as "`" | "~";
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (
        ch === fenceChar &&
        marker.length >= fenceLen &&
        /^[ \t]*$/.test(lines[i].slice(m[0].length))
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  // Leave unclosed fenced code blocks intact — renderBlocks auto-closes them cleanly.
  if (fenceChar) return lines.join("\n");

  const lastIdx = lines.length - 1;
  let tail = lines[lastIdx];

  // Unwrap incomplete trailing Markdown link `[label](https://...` so raw syntax never flashes
  tail = tail.replace(/\[([^\]\n]+)\]\([^)\n]*$/, "$1");

  // Auto-close dangling inline backtick
  const tickCount = (tail.match(/`/g) ?? []).length;
  if (tickCount % 2 === 1 && !tail.endsWith("`")) {
    tail += "`";
  } else {
    // Only auto-close bold/strikethrough outside code spans
    const stripped = tail.replace(/(`+)[^`\n]*?\1/g, "");
    const boldCount = (stripped.match(/\*\*/g) ?? []).length;
    if (boldCount % 2 === 1) {
      const lastOpen = stripped.lastIndexOf("**");
      if (lastOpen < stripped.length - 2) tail += "**";
    }
    const strikeCount = (stripped.match(/~~/g) ?? []).length;
    if (strikeCount % 2 === 1) {
      const lastOpen = stripped.lastIndexOf("~~");
      if (lastOpen < stripped.length - 2) tail += "~~";
    }
  }
  lines[lastIdx] = tail;
  return lines.join("\n");
}

function renderBlockList(markdown: string): string[] {
  const normalized = normalizeBullets(markdown);
  const lines = normalized.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = line.match(/^[ \t]*(`{3,}|~{3,})([^\n]*)$/);
    if (fence) {
      const marker = fence[1];
      const ch = marker[0];
      const len = marker.length;
      const lang = fence[2].trim().split(/\s+/)[0] || "";
      const bodyLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeMatch = lines[i].match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
        if (closeMatch && closeMatch[1][0] === ch && closeMatch[1].length >= len) {
          i += 1;
          break;
        }
        bodyLines.push(lines[i]);
        i += 1;
      }
      const code = escapeHtml(bodyLines.join("\n"));
      const label = escapeHtml(lang || "code");
      out.push(
        `<div class="cb-md-codewrap"><div class="cb-md-codehead"><span>${label}</span><button type="button" class="cb-md-copy" data-copy-code="1">复制</button></div><pre><code>${code}</code></pre></div>`,
      );
      continue;
    }

    // Heading (h1-h4)
    const heading = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${formatInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push("<hr />");
      i += 1;
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${formatInline(h)}</th>`).join("")}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td>${formatInline(r[ci] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      out.push(`<div class="cb-md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote>${renderBlocks(quoteLines.join("\n"))}</blockquote>`);
      continue;
    }

    // Ordered / Unordered List
    const listMatch = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
    if (listMatch) {
      const items: ListItem[] = [];
      while (i < lines.length) {
        const cur = lines[i];
        const lm = cur.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
        if (lm) {
          items.push({
            indent: lm[1].replace(/\t/g, "  ").length,
            ordered: /^\d+\./.test(lm[2]),
            text: lm[3],
          });
          i += 1;
          continue;
        }
        if (!cur.trim()) {
          if (i + 1 < lines.length && /^(\s*)([-*+]|\d+\.)\s+/.test(lines[i + 1])) {
            i += 1;
            continue;
          }
          break;
        }
        break;
      }
      out.push(parseListBlock(items));
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length) {
      out.push(`<p>${paraLines.map((pl) => formatInline(pl)).join("<br />")}</p>`);
    } else {
      i += 1;
    }
  }

  return out;
}

function renderBlocks(markdown: string): string {
  return renderBlockList(markdown).join("");
}

export function splitMarkdownBlocks(markdown: string, streaming = false): string[] {
  const { answer } = splitThinkContent(markdown);
  if (!answer) return [];
  const prepared = streaming ? stabilizeStreamingMarkdown(answer) : answer;
  return renderBlockList(prepared);
}

const STREAM_CARET_HTML = '<span class="cb-stream-caret" aria-hidden="true"></span>';

export function appendStreamingCaret(blockHtml: string): string {
  if (!blockHtml) return STREAM_CARET_HTML;
  // Insert caret inline inside the trailing text element when possible
  if (/<\/(?:p|li|h[1-4]|em|strong|del|code|a|blockquote)>$/.test(blockHtml)) {
    const match = /(<\/(?:li|ul|ol|p|h[1-4]|blockquote)>)+$/.exec(blockHtml);
    if (match) {
      const insertAt = match.index;
      // Place caret right inside the innermost text closing tag (avoid after </ul> or </ol>)
      const inner = blockHtml.slice(0, insertAt);
      const tail = blockHtml.slice(insertAt);
      if (tail.startsWith("</li>") || tail.startsWith("</p>") || /^<\/h[1-4]>/.test(tail) || tail.startsWith("</blockquote>")) {
        return `${inner}${STREAM_CARET_HTML}${tail}`;
      }
    }
  }
  if (blockHtml.endsWith("</code></pre></div>")) {
    return `${blockHtml.slice(0, -19)}${STREAM_CARET_HTML}</code></pre></div>`;
  }
  return `${blockHtml}${STREAM_CARET_HTML}`;
}

export function renderThinkBlockHtml(
  think: string,
  opts?: { active?: boolean; durationMs?: number; open?: boolean },
): string {
  const cleaned = think.trim();
  if (!cleaned) return "";
  const active = Boolean(opts?.active);
  const secs = typeof opts?.durationMs === "number" && opts.durationMs > 0
    ? `${(opts.durationMs / 1000).toFixed(1)}s`
    : "";
  const label = active
    ? `思考中${secs ? ` · ${secs}` : "…"}`
    : secs
      ? `已深度思考 ${secs}`
      : "思考过程";
  const labelHtml = active
    ? `<span class="cb-think-dot" aria-hidden="true"></span><span>${escapeHtml(label)}</span>`
    : escapeHtml(label);
  const cls = active ? "cb-think thinking" : "cb-think";
  const openAttr = opts?.open ? " open" : "";
  return `<details class="${cls}"${openAttr}><summary>${labelHtml}</summary><div class="cb-think-body">${renderBlocks(cleaned)}</div></details>`;
}

export function renderCompanionMarkdown(
  raw: string,
  opts?: {
    streaming?: boolean;
    thinking?: string;
    thinkingActive?: boolean;
    thinkDurationMs?: number;
    thinkOpen?: boolean;
  },
): string {
  const split = splitThinkContent(raw);
  const mergedThink = [opts?.thinking?.trim() || "", split.think].filter(Boolean).join("\n\n").trim();
  const thinkHtml = mergedThink
    ? renderThinkBlockHtml(mergedThink, {
        active: opts?.thinkingActive ?? (Boolean(opts?.streaming) && !split.answer),
        durationMs: opts?.thinkDurationMs,
        open: opts?.thinkOpen,
      })
    : "";
  const blocks = split.answer
    ? renderBlockList(opts?.streaming ? stabilizeStreamingMarkdown(split.answer) : split.answer)
    : [];
  if (opts?.streaming && blocks.length > 0) {
    blocks[blocks.length - 1] = appendStreamingCaret(blocks[blocks.length - 1]);
  }
  return `${thinkHtml}${blocks.join("")}`;
}
