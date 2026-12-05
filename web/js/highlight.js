/* highlight.js — tiny dependency-free syntax colorizer for fenced code blocks.
 *
 * Six token families cover the languages agents actually emit (js/ts, python,
 * bash/yaml, json, css, html/xml, sql). Everything else falls back to plain
 * escaped text — highlighting is a progressive enhancement, never a risk.
 * All patterns are precompiled RegExp literals: no runtime regex construction,
 * nothing user-controlled ever reaches a pattern.
 * Output is fully escaped; raw HTML from the source never passes through.
 */

/* A family is one alternation regex with named groups g0…gN; the group order
 * matches TOKEN_ORDER so earlier rules (comments/strings) win. */
const TOKEN_ORDER = ["tok-c", "tok-s", "tok-n", "tok-k", "tok-f", "tok-t"];

const RE_CLIKE = /(?<g0>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<g1>'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*"|`(?:[^`\\]|\\[\s\S])*`?)|(?<g2>\b0[xXbB][0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(?<g3>\b(?:abstract|as|async|await|bool|break|case|catch|class|const|continue|debugger|default|defer|delete|do|double|else|enum|event|export|extends|false|final|finally|float|fn|for|from|func|function|go|if|impl|implements|import|in|instanceof|int|interface|is|let|long|match|mut|namespace|new|nil|not|null|operator|or|override|package|pass|private|protected|public|readonly|record|return|self|static|struct|super|switch|this|throw|throws|trait|true|try|type|typeof|union|unless|unsafe|use|using|var|void|when|where|while|with|yield)\b)|(?<g4>\b[A-Za-z_$][\w$]*(?=\s*\())|(?<g5>\b[A-Z][\w$]*\b)/g;

const RE_HASH = /(?<g0>#[^\n]*)|(?<g1>'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*")|(?<g2>\b0[xXbB][0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(?<g3>\b(?:and|as|assert|async|await|break|case|class|continue|def|del|elif|else|except|export|finally|for|from|function|global|if|import|in|is|lambda|local|module|next|nil|not|or|pass|print|raise|require|return|set|then|true|false|try|unless|use|while|with|yield|end|do|begin|echo|fi|esac|done)\b)|(?<g4>\b[A-Za-z_][\w]*(?=\s*\())|(?<g5>@\w+)/g;

const RE_JSON = /(?<g0>"(?:[^"\\]|\\.)*"(?=\s*:))|(?<g1>"(?:[^"\\]|\\.)*")|(?<g2>-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(?<g3>\b(?:true|false|null)\b)/g;

const RE_CSS = /(?<g0>\/\*[\s\S]*?\*\/)|(?<g1>'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*")|(?<g2>@[\w-]+|![\w-]+)|(?<g3>[.#]?[\w-]+(?=[^{};]*\{))|(?<g4>[\w-]+(?=\s*:))|(?<g5>#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|vmin|vmax|s|ms|fr|deg)?\b)/g;

const RE_HTML = /(?<g0><!--[\s\S]*?-->)|(?<g1>'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*")|(?<g2><\/?[A-Za-z][\w:-]*|\/?>)|(?<g3>\b[\w:-]+(?==))/g;

const RE_SQL = /(?<g0>--[^\n]*|\/\*[\s\S]*?\*\/)|(?<g1>'(?:[^'\\\n]|\\[\s\S])*')|(?<g2>\b\d+(?:\.\d+)?\b)|(?<g3>\b(?:select|from|where|group|by|order|having|limit|offset|insert|into|values|update|set|delete|create|table|index|view|drop|alter|add|column|primary|key|foreign|references|join|left|right|inner|outer|cross|on|as|and|or|not|null|is|in|between|like|exists|case|when|then|else|end|distinct|union|all|asc|desc|with|returning|begin|commit|rollback|transaction|if|pragma|autoincrement|unique|default|check)\b)|(?<g4>\b[A-Za-z_][\w]*(?=\s*\())/gi;

const FAMILIES = {
  clike: { re: RE_CLIKE, classes: TOKEN_ORDER },
  hash: { re: RE_HASH, classes: TOKEN_ORDER },
  json: { re: RE_JSON, classes: ["tok-t", "tok-s", "tok-n", "tok-k"] },
  css: { re: RE_CSS, classes: TOKEN_ORDER },
  html: { re: RE_HTML, classes: ["tok-c", "tok-s", "tok-t", "tok-f"] },
  sql: { re: RE_SQL, classes: ["tok-c", "tok-s", "tok-n", "tok-k", "tok-f"] },
};

const ALIAS = {
  js: "clike", javascript: "clike", mjs: "clike", cjs: "clike", ts: "clike",
  typescript: "clike", jsx: "clike", tsx: "clike", java: "clike", c: "clike",
  cpp: "clike", "c++": "clike", hpp: "clike", cs: "clike",
  csharp: "clike", go: "clike", golang: "clike", rust: "clike", rs: "clike",
  swift: "clike", kotlin: "clike", kt: "clike", php: "clike", dart: "clike",
  scala: "clike", groovy: "clike",
  python: "hash", py: "hash", py3: "hash", bash: "hash", sh: "hash",
  shell: "hash", zsh: "hash", console: "hash", yaml: "hash", yml: "hash",
  ruby: "hash", rb: "hash", toml: "hash", ini: "hash", cfg: "hash",
  conf: "hash", r: "hash", perl: "hash", pl: "hash", makefile: "hash",
  dockerfile: "hash", diff: "hash", patch: "hash",
  json: "json", json5: "json", jsonc: "json",
  css: "css", scss: "css", sass: "css", less: "css",
  html: "html", xml: "html", svg: "html", vue: "html", svelte: "html", xhtml: "html",
  sql: "sql", mysql: "sql", postgres: "sql", postgresql: "sql", sqlite: "sql",
  plsql: "sql", tsql: "sql",
};

const usedFamilies = (lang) => {
  const key = String(lang || "").toLowerCase().trim();
  const name = ALIAS[key];
  return FAMILIES[name] || null;
};

function escCode(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Colorize source code for a fenced block.
 * @param {string} code raw (unescaped) code text
 * @param {string} [lang] fence info-string (first word)
 * @returns {string} escaped HTML with tok-* spans
 */
export function highlightCode(code, lang) {
  const raw = String(code ?? "");
  const family = usedFamilies(lang);
  if (!family || !raw) return escCode(raw);
  const re = family.re;
  re.lastIndex = 0;
  let out = "";
  let last = 0;
  for (const m of raw.matchAll(re)) {
    if (m.index > last) out += escCode(raw.slice(last, m.index));
    const groups = m.groups || {};
    let gi = -1;
    for (const key of Object.keys(groups)) {
      if (groups[key] !== undefined) {
        gi = Number(key.slice(1));
        break;
      }
    }
    const cls = gi >= 0 ? family.classes[gi] || "" : "";
    out += cls ? `<span class="${cls}">${escCode(m[0])}</span>` : escCode(m[0]);
    last = m.index + m[0].length;
    if (m[0].length === 0) last += 1;
  }
  out += escCode(raw.slice(last));
  return out;
}

/** Language display label for the code-block header. */
export function languageLabel(lang) {
  const t = String(lang || "").toLowerCase().trim();
  if (!t) return "text";
  const map = {
    py: "python", rb: "ruby", rs: "rust", kt: "kotlin", golang: "go",
    "c++": "cpp", sh: "bash", yml: "yaml", js: "javascript", ts: "typescript",
  };
  return map[t] || t;
}
