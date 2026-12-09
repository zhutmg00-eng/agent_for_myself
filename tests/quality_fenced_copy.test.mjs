import test from "node:test";
import assert from "node:assert/strict";
import { setupHeadlessDOM } from "./_helpers/headless_dom.mjs";
import { bindFencedCodeCopy } from "../web/js/ui.js";
import { renderMarkdown } from "../web/js/markdown.js";

test("fenced-code copy is scoped to each button, rebinds, resets, and reports failures", async (t) => {
  const dom = setupHeadlessDOM();
  t.after(() => dom.teardown());
  const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  t.after(() => before ? Object.defineProperty(navigator, "clipboard", before) : delete navigator.clipboard);
  const setClipboard = (value) => Object.defineProperty(navigator, "clipboard", { configurable: true, value });
  const copied = [], resets = [];
  setClipboard({ writeText: async (text) => copied.push(text) });
  t.mock.method(globalThis, "setTimeout", (fn, ms) => { if (ms === 1500) resets.push(fn); });
  document.body.innerHTML = '<div id="toast-root"></div><section id="feed"></section>';
  const feed = document.querySelector("#feed"), toasts = document.querySelector("#toast-root");
  function render(values) {
    feed.innerHTML = values.map(value => renderMarkdown(["```js", value, "```"].join("\n"))).join("");
    // The local harness does not implement the browser's layout-derived innerText.
    feed.querySelectorAll("pre code").forEach((node, i) => { node.innerText = values[i]; });
    bindFencedCodeCopy(feed);
    return feed.querySelectorAll(".code-copy");
  }
  const [one, two] = render(["first()", "second()"]);
  bindFencedCodeCopy(feed);
  let stopped = 0;
  const event = { stopPropagation() { stopped++; } };
  await two.onclick(event);
  assert.deepEqual(copied, ["second()"]);
  assert.ok(two.classList.contains("is-copied"));
  assert.ok(!one.classList.contains("is-copied"));
  assert.ok(toasts.children.at(-1).classList.contains("is-success"));
  const [fresh] = render(["third()"]);
  resets.shift()();
  assert.ok(!two.classList.contains("is-copied"));
  assert.ok(!fresh.classList.contains("is-copied"));
  await fresh.onclick(event);
  assert.deepEqual(copied, ["second()", "third()"]);
  resets.shift()();
  for (const clipboard of [undefined, { writeText: async () => { throw Error("denied"); } }]) {
    setClipboard(clipboard);
    const count = toasts.children.length;
    await fresh.onclick(event);
    assert.equal(toasts.children.length, count + 1);
    assert.ok(toasts.children.at(-1).classList.contains("is-error"));
    assert.ok(!fresh.classList.contains("is-copied"));
  }
  assert.equal(stopped, 4);
});
