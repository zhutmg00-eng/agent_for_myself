/* math.js — dependency-free TeX-subset renderer (KaTeX-compatible slice).
 *
 * The project keeps a strict zero-external-dependency rule, so instead of
 * vendoring KaTeX (~300KB) we render the constructs that actually appear in
 * agent answers: $…$ / \(…\) inline, $$…$$ / \[…\] display, \frac, \sqrt,
 * ^ / _ scripts, Greek letters, common operators and \text{…}.
 *
 * Input is the ALREADY-ESCAPED markdown source (esc() runs first), so any
 * < or > inside math shows up as &lt;/&gt; entities and stays inert.
 */

const GREEK = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ",
  tau: "τ", upsilon: "υ", phi: "φ", varphi: "ϕ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};

const OPS = {
  times: "×", div: "÷", cdot: "·", pm: "±", mp: "∓", ast: "∗", star: "⋆",
  circ: "∘", bullet: "∙", oplus: "⊕", otimes: "⊗",
  leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", equiv: "≡",
  approx: "≈", sim: "∼", simeq: "≃", cong: "≅", propto: "∝",
  infty: "∞", partial: "∂", nabla: "∇", degree: "°",
  forall: "∀", exists: "∃", nexists: "∄", emptyset: "∅", varnothing: "∅",
  in: "∈", ni: "∋", notin: "∉", subset: "⊂", supset: "⊃", subseteq: "⊆", supseteq: "⊇",
  cup: "∪", cap: "∩", setminus: "∖", land: "∧", lor: "∨", neg: "¬",
  rightarrow: "→", to: "→", leftarrow: "←", leftrightarrow: "⟷",
  Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", mapsto: "↦",
  uparrow: "↑", downarrow: "↓",
  sum: "∑", prod: "∏", coprod: "∐", int: "∫", iint: "∬", iiint: "∭", oint: "∮",
  sqrtsym: "√", prime: "′", hbar: "ℏ", ell: "ℓ", aleph: "ℵ",
  cdots: "⋯", vdots: "⋮", ddots: "⋱", ldots: "…", dots: "…", dotsc: "…",
  quad: " ", qquad: "  ",
};

const FUNCS = {
  lim: "lim", limsup: "limsup", liminf: "liminf", max: "max", min: "min",
  log: "log", ln: "ln", lg: "lg", exp: "exp", det: "det", dim: "dim", deg: "deg",
  sin: "sin", cos: "cos", tan: "tan", cot: "cot", sec: "sec", csc: "csc",
  arcsin: "arcsin", arccos: "arccos", arctan: "arctan",
  sinh: "sinh", cosh: "cosh", tanh: "tanh",
  sup: "sup", inf: "inf", mod: "mod", gcd: "gcd", Pr: "Pr", arg: "arg",
};

const PUNCT = {
  "{": "{", "}": "}", "%": "%", "&": "&", "#": "#", _: "_", $: "$",
  lbrace: "{", rbrace: "}", lbrack: "[", rbrack: "]",
  langle: "⟨", rangle: "⟩", vert: "|", Vert: "‖",
};

function escapeText(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/* Render the group following a script operator (^ or _).
 * Returns { html, next } where next is the index after the consumed group. */
function renderScript(src, i) {
  const ch = src[i + 1];
  if (ch === undefined) return { html: "", next: i + 1 };
  if (ch === "{") {
    const end = matchingBrace(src, i + 1);
    if (end < 0) return { html: escapeText(src.slice(i + 2)), next: src.length };
    return { html: renderInner(src.slice(i + 2, end)), next: end + 1 };
  }
  if (ch === "\\") {
    const cmd = renderCommand(src, i + 1);
    return { html: cmd.html, next: cmd.next };
  }
  return { html: escapeText(ch), next: i + 2 };
}

function matchingBrace(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === "{" && src[i - 1] !== "\\") depth += 1;
    else if (src[i] === "}" && src[i - 1] !== "\\") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/* Render a `\command` starting at index i (src[i] === "\\"). */
function renderCommand(src, i) {
  const m = src.slice(i).match(/^\\([A-Za-z]+|.)?/);
  const name = m && m[1] ? m[1] : "";
  let next = i + (m ? m[0].length : 1);

  const readGroup = () => {
    while (src[next] === " ") next += 1;
    if (src[next] === "{") {
      const end = matchingBrace(src, next);
      if (end < 0) {
        const inner = src.slice(next + 1);
        next = src.length;
        return inner;
      }
      const inner = src.slice(next + 1, end);
      next = end + 1;
      return inner;
    }
    const ch = src[next];
    if (ch === "\\") {
      const cmd = renderCommand(src, next);
      next = cmd.next;
      return cmd.raw ?? cmd.html;
    }
    if (ch !== undefined) {
      next += 1;
      return ch;
    }
    return "";
  };

  if (name === "frac" || name === "dfrac" || name === "tfrac") {
    const num = readGroup();
    const den = readGroup();
    return {
      html: `<span class="math-frac"><span class="math-frac-top">${renderInner(num)}</span><span class="math-frac-bot">${renderInner(den)}</span></span>`,
      next,
    };
  }
  if (name === "sqrt") {
    let deg = "";
    if (src[next] === "[") {
      const close = src.indexOf("]", next);
      if (close > 0) {
        deg = src.slice(next + 1, close);
        next = close + 1;
      }
    }
    const body = readGroup();
    const idx = deg ? `<sup class="math-root-deg">${renderInner(deg)}</sup>` : "";
    return {
      html: `<span class="math-root">${idx}<span class="math-root-sign">√</span><span class="math-root-body">${renderInner(body)}</span></span>`,
      next,
    };
  }
  if (name === "text" || name === "mathrm" || name === "operatorname" || name === "mbox") {
    const body = readGroup();
    return { html: `<span class="math-text">${escapeText(body)}</span>`, next };
  }
  if (name === "mathbf" || name === "bm" || name === "boldsymbol") {
    const body = readGroup();
    return { html: `<span class="math-bold">${renderInner(body)}</span>`, next };
  }
  if (name === "left" || name === "right" || name === "big" || name === "Big" || name === "bigl" || name === "bigr") {
    /* Sizing is out of scope; render the following delimiter plainly. */
    while (src[next] === " ") next += 1;
    const ch = src[next];
    if (ch === "\\") {
      const cmd = renderCommand(src, next);
      return { html: cmd.html, next: cmd.next };
    }
    if (ch === ".") return { html: "", next: next + 1 };
    if (ch !== undefined) return { html: escapeText(ch), next: next + 1 };
    return { html: "", next };
  }
  if (GREEK[name]) return { html: `<span class="math-greek">${GREEK[name]}</span>`, next };
  if (OPS[name]) return { html: `<span class="math-op">${OPS[name]}</span>`, next };
  if (FUNCS[name]) return { html: `<span class="math-func">${FUNCS[name]}</span>`, next };
  if (PUNCT[name]) return { html: escapeText(PUNCT[name]), next };
  if (!name) return { html: escapeText(src[i + 1] ?? "\\"), next: i + (src[i + 1] ? 2 : 1) };
  /* Unknown command: keep it visible rather than silently dropping content. */
  return { html: `<span class="math-unknown">\\${escapeText(name)}</span>`, next };
}

function renderInner(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      const cmd = renderCommand(src, i);
      out += cmd.html;
      i = cmd.next;
      continue;
    }
    if (ch === "^" || ch === "_") {
      const tag = ch === "^" ? "sup" : "sub";
      const script = renderScript(src, i);
      out += `<${tag} class="math-script">${script.html}</${tag}>`;
      i = script.next;
      continue;
    }
    if (ch === "{" || ch === "}") {
      i += 1;
      continue;
    }
    out += escapeText(ch);
    i += 1;
  }
  return out;
}

/**
 * Render inline math (content between the delimiters).
 * @param {string} src  escaped source fragment
 */
export function renderMathInline(src) {
  return `<span class="math-inline" translate="no">${renderInner(String(src ?? "").trim())}</span>`;
}

/**
 * Render display (block) math.
 * @param {string} src  escaped source fragment
 */
export function renderMathBlock(src) {
  return `<div class="math-block" translate="no">${renderInner(String(src ?? "").trim())}</div>`;
}

/* Reverse of the markdown esc() — mathifyInline scans the ALREADY-ESCAPED
 * paragraph stream, but renderMathInline escapes internally again, so each
 * math fragment must be handed over raw. &amp; last for safe round-trips. */
function unescapeEntities(s) {
  return String(s ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/**
 * Replace inline math delimiters in an escaped text fragment.
 * Handles `\(…\)` and `$…$`. The $-form only matches when the fragment looks
 * like math (backslash command, ^, _, =) so plain currency amounts never get
 * mangled.
 * @param {string} s escaped text
 */
export function mathifyInline(s) {
  let out = "";
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (s[i] === "\\" && s[i + 1] === "(") {
      const close = s.indexOf("\\)", i + 2);
      if (close >= 0) {
        out += renderMathInline(unescapeEntities(s.slice(i + 2, close)));
        i = close + 2;
        continue;
      }
    }
    if (s[i] === "$") {
      const close = s.indexOf("$", i + 1);
      if (close > i) {
        const inner = s.slice(i + 1, close);
        if (looksLikeMath(inner)) {
          out += renderMathInline(unescapeEntities(inner));
          i = close + 1;
          continue;
        }
      }
    }
    out += s[i];
    i += 1;
  }
  return out;
}

function looksLikeMath(inner) {
  const t = String(inner ?? "").trim();
  if (!t || t.length > 160) return false;
  if (t.startsWith(" ") || t.endsWith(" ")) return false;
  if (/[\\^_]/.test(t)) return true;
  /* Short symbolic expressions (a+b, x=1) — but not prose or money. */
  if (/^\$?\d+(?:[.,]\d+)*(?:\s|$)/.test(t)) return false;
  if (/^[\w\s.,!?():'"，。！？：；（）]+$/.test(t) && /\s/.test(t)) return false;
  return /[=<>+\-*/]/.test(t) || /^[a-zA-Z](?:[_^][^ ]*)?$/.test(t);
}
