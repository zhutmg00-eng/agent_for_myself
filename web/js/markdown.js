// markdown.js — small safe renderer: escape first, then transform.
// Supports fenced code blocks (language header + syntax highlighting + copy
// button), inline code, GFM tables (alignment + scroll wrap), math ($ and $$,
// see math.js), merged blockquotes, task lists, strikethrough, headings,
// links and @mentions. Raw HTML never passes through.

import { highlightCode, languageLabel } from "./highlight.js";
import { mathifyInline, renderMathBlock } from "./math.js";

let mentionColorizer = null;
export function setMentionColorizer(fn) { mentionColorizer = fn; }

function esc(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* Reverse of esc() — the whole source is escaped up front, but the highlighter
 * and math renderer escape internally again, so fenced/math fragments must be
 * handed over raw. Order matters: &amp; last so a literal "&lt;" round-trips. */
function unescapeEntities(s) {
  return String(s ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

const COPY_ICON = `<svg viewBox="0 0 20 20" class="code-copy-ico"><rect x="7" y="7" width="8.4" height="8.4" rx="1.4"/><path d="M5 12.6H4.3A1.3 1.3 0 0 1 3 11.3V4.3A1.3 1.3 0 0 1 4.3 3h7a1.3 1.3 0 0 1 1.3 1.3V5"/></svg>`;

function codeBlockHTML(code, lang) {
  const label = languageLabel(lang);
  return `<div class="code-block" data-lang="${esc(label)}">
    <div class="code-head">
      <span class="code-lang">${esc(label)}</span>
      <button class="code-copy" type="button" title="复制代码" aria-label="复制代码">${COPY_ICON}<span class="code-copy-text">复制</span></button>
    </div>
    <pre><code>${highlightCode(unescapeEntities(code), lang)}</code></pre>
  </div>`;
}

function inline(s) {
  /* 1. unescape \-escaped markdown punctuation */
  s = s.replace(/\\([_*`\[\]\\])/g, "$1");
  /* 2. protect inline code spans from math/bold transforms */
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(`<code>${c}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  /* 3. math: \(…\), $…$ — before bold/em so _x_ inside math stays math */
  s = mathifyInline(s);
  /* 4. GFM formatting */
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    `<a href="${url}" target="_blank" rel="noreferrer noopener">${label}</a>`);
  /* 5. mentions (restored last so they never appear inside code/math) */
  if (mentionColorizer) {
    s = s.replace(/@([A-Za-z0-9_\-]+)/g, (m, name) => {
      const color = mentionColorizer(name);
      const safe = esc(name);
      return color
        ? `<span class="mention" style="color:${color}">@${safe}</span>`
        : `@${safe}`;
    });
  }
  /* 6. restore code spans */
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)] ?? "");
  return s;
}

/* GFM table with delimiter alignment (":" sides) and a horizontal-scroll wrap. */
function tryTable(lines, i, out) {
  const isRow = (l) => /^\s*\|.+\|\s*$/.test(l);
  const isSep = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l) && l.includes("-");
  if (!(isRow(lines[i]) && i + 1 < lines.length && isSep(lines[i + 1]))) return i;
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  const head = cells(lines[i]);
  const align = cells(lines[i + 1]).map((c) => {
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
  const th = (c) => `<th class="ta-${align.shift() || "left"}">${inline(c)}</th>`;
  const rows = [];
  let j = i + 2;
  while (j < lines.length && isRow(lines[j])) { rows.push(cells(lines[j])); j += 1; }
  const thead = `<thead><tr>${head.map(th).join("")}</tr></thead>`;
  const tb = rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("");
  out.push(`<div class="table-wrap"><table>${thead}<tbody>${tb}</tbody></table></div>`);
  return j;
}

export function renderMarkdown(src) {
  const text = esc(String(src ?? ""));
  const lines = text.split("\n");
  const out = [];
  let para = [];
  let list = null;
  let quote = [];
  let code = null; // { lang, lines }
  let math = null; // display math buffer

  const flushPara = () => { if (para.length) { out.push(`<p>${para.join("<br>")}</p>`); para = []; } };
  const flushList = () => {
    if (list) { out.push(`<${list.tag}>${list.items.map((i) => `<li${i.task ? ` class="task${i.done ? " is-done" : ""}"` : ""}>${i.html}</li>`).join("")}</${list.tag}>`); list = null; }
  };
  const flushQuote = () => {
    if (quote.length) { out.push(`<blockquote>${quote.map((q) => inline(q)).join("<br>")}</blockquote>`); quote = []; }
  };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); };

  for (let k = 0; k < lines.length; k++) {
    const raw = lines[k];
    const line = raw.replace(/\s+$/, "");
    const trimmed = line.trim();

    /* fenced code */
    if (code) {
      if (/^```/.test(trimmed)) {
        out.push(codeBlockHTML(code.lines.join("\n"), code.lang));
        code = null;
      } else {
        code.lines.push(raw);
      }
      continue;
    }
    const fence = trimmed.match(/^```+\s*([\w+#.+-]*)/);
    if (fence) {
      flushAll();
      code = { lang: fence[1] || "", lines: [] };
      continue;
    }

    /* display math: $$ … $$ (same line or spanning lines), \[ … \] */
    if (math !== null) {
      const end = trimmed.indexOf("$$");
      if (end >= 0) {
        math.push(trimmed.slice(0, end));
        out.push(renderMathBlock(unescapeEntities(math.join("\n"))));
        math = null;
      } else {
        math.push(trimmed);
      }
      continue;
    }
    if (trimmed.startsWith("$$")) {
      flushAll();
      const rest = trimmed.slice(2);
      const end = rest.indexOf("$$");
      if (end >= 0) {
        if (rest.slice(0, end).trim()) out.push(renderMathBlock(unescapeEntities(rest.slice(0, end))));
      } else if (rest.trim()) {
        math = [rest];
      } else {
        math = [];
      }
      continue;
    }

    if (!trimmed) { flushAll(); continue; }

    /* horizontal rule */
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { flushAll(); out.push("<hr>"); continue; }

    /* table */
    if (/^\s*\|.+\|\s*$/.test(line)) {
      flushAll();
      const next = tryTable(lines, k, out);
      if (next !== k) { k = next - 1; continue; }
    }

    /* headings: #–## → h3, ###+ → h4 (bubble scale) */
    const h = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushAll();
      const tag = h[1].length <= 2 ? "h3" : "h4";
      out.push(`<${tag}>${inline(h[2])}</${tag}>`);
      continue;
    }

    /* blockquote: merge consecutive lines into one quote.
     * esc() runs first, so ">" arrives as "&gt;" — match both spellings. */
    const quoteMatch = line.match(/^(?:&gt;|>)\s?(.*)$/);
    if (quoteMatch) {
      flushPara();
      flushList();
      quote.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    /* lists (with GFM task items) */
    const task = line.match(/^\s*[-*•]\s+\[([ xX])\]\s+(.*)$/);
    if (task) {
      flushPara();
      if (!list || list.tag !== "ul") { flushList(); list = { tag: "ul", items: [] }; }
      list.items.push({ task: true, done: task[1] !== " ", html: inline(task[2]) });
      continue;
    }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    if (ul) {
      flushPara();
      if (!list || list.tag !== "ul") { flushList(); list = { tag: "ul", items: [] }; }
      list.items.push({ html: inline(ul[1]) });
      continue;
    }
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) {
      flushPara();
      if (!list || list.tag !== "ol") { flushList(); list = { tag: "ol", items: [] }; }
      list.items.push({ html: inline(ol[1]) });
      continue;
    }

    flushList();
    para.push(inline(line));
  }

  if (code && code.lines.length) out.push(codeBlockHTML(code.lines.join("\n"), code.lang));
  if (math !== null && math.length) out.push(renderMathBlock(unescapeEntities(math.join("\n"))));
  flushAll();
  return out.join("");
}
