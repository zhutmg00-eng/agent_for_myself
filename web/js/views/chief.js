import { chatEffortMarkup, readChatEffort } from "../chat-effort.js";
/* Chief — direct conversation with the router. */

import { state, subscribe, submitChief, refreshContext } from "../store.js";
import { avatar, userAvatar, profileFor, escapeHtml } from "../avatars.js";
import {
  ICONS, $, $$, toast, formatTokens, scrollToBottom, isNearBottom,
} from "../ui.js";
import { renderMarkdown } from "../markdown.js";
import { splitThink, thinkingPanelHTML, bindThinkingPanels, ensureThinkingTicker } from "../thinking.js";
import { formatModelShort } from "../models.js";
import { modelPickerMarkup, mountModelPicker } from "../model_picker.js";
import { updateSettings } from "../store.js";

const SUGGESTIONS = [
  { icon: "layers", title: "规划复杂任务", body: "拆成步骤，交给合适的成员", prompt: "帮我完成一个多步任务：先分析需求并拆解，再分派给合适的成员执行，最后汇总结果。任务：" },
  { icon: "compass", title: "调研与报告", body: "整理资料，汇总为可交付报告", prompt: "调研这个主题并写一份结构化报告，最后给出结论与建议。主题：" },
  { icon: "shieldCheck", title: "审阅项目", body: "检查现状，给出证据与建议", prompt: "检查当前工作区的项目：找出最值得修的三个问题，给出证据和修改建议。范围：" },
  { icon: "folder", title: "盘点工作区", body: "归类文件，编制清单", prompt: "盘点当前工作区的文件，按用途归类，指出重复与过期文件，产出一份清单。" },
];

export class ChiefView {
  constructor(root) {
    this.root = root;
    this.unsub = null;
  }

  mount() {
    this.root.classList.add("chief-view");
    this.root.innerHTML = `
      <div class="view-head chief-head" id="c-head"></div>
      <div class="chat-body" id="c-scroll"><div class="chat-inner" id="c-inner"></div></div>
      <div class="chief-stage">
        <div class="chief-intro" hidden>
          <h1>Chief 调度</h1>
          <p>交代目标、可用资料和期望的交付，Chief 会分派给合适的成员。</p>
        </div>
      <div class="composer-wrap">
        <div class="composer-inner">
          <div class="composer floating-dock">
            <textarea id="c-input" rows="1" aria-label="给 Chief 的消息" placeholder="描述目标、要用的资料，以及期待的交付物…"></textarea>
            <div class="composer-bar">
              <div class="composer-bar-left">
                ${modelPickerMarkup("c-model")}
                ${chatEffortMarkup()}
              </div>
              <span class="composer-hint"><kbd>Enter</kbd> 发送 · <kbd>Shift+Enter</kbd> 换行</span>
              <div class="composer-bar-right">
                <button class="send-btn chief-send" id="c-send" type="button" title="发送" aria-label="发送" disabled><span>发送</span>${ICONS.arrowUp}</button>
              </div>
            </div>
          </div>
        </div>
      </div>
        <section class="chief-examples" aria-label="任务示例" hidden>${this.welcomeHTML()}</section>
        <aside class="chief-workflow" aria-label="Chief 协作方式" hidden>
          <h2>Chief 如何协作</h2>
          <ol>
            <li><i aria-hidden="true">${ICONS.layers}</i><div><b>拆解目标</b><small>理清范围与交付要求</small></div></li>
            <li><i aria-hidden="true">${ICONS.users}</i><div><b>分派工作</b><small>选择合适的成员执行</small></div></li>
            <li><i aria-hidden="true">${ICONS.check}</i><div><b>汇总结果</b><small>带回结果和待办事项</small></div></li>
          </ol>
        </aside>
      </div>`;
    this.el = {
      head: $("#c-head", this.root),
      scroll: $("#c-scroll", this.root),
      inner: $("#c-inner", this.root),
      input: $("#c-input", this.root),
      send: $("#c-send", this.root),
      start: $$(".chief-intro, .chief-examples, .chief-workflow", this.root),
      modelSelect: $("#c-model", this.root),
    };
    const input = this.el.input;
    const autosize = () => {
      input.style.height = "auto";
      input.style.height = `${Math.max(40, Math.min(input.scrollHeight, 160))}px`;
      this.el.send.disabled = !input.value.trim() || state.chief.active;
    };
    input.addEventListener("input", autosize);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        this.submit();
      }
    });
    this.el.send.addEventListener("click", () => this.submit());
    this.el.scroll.addEventListener("scroll", () => { this.userScrolled = true; });
    this.modelPicker = mountModelPicker(this.el.modelSelect, {
      onChange: async (value) => {
        try {
          await updateSettings({ model: value });
          toast(`模型已切换为 ${formatModelShort(value, state.models)}`, "success");
        } catch (err) {
          toast(`切换失败：${err.message}`, "error");
        }
      },
    });
    this.bindWelcome();
    ensureThinkingTicker();
    this.update(true);
    if (this.unsub) this.unsub();
    this.unsub = subscribe(() => this.update());
    refreshContext();
  }

  destroy() {
    if (this.unsub) this.unsub();
    this.unsub = null;
    this.modelPicker?.destroy();
    this.root.classList.remove("chief-view", "is-start");
  }

  async submit() {
    const input = this.el.input;
    const text = input.value.trim();
    if (!text || state.chief.active) return;
    input.value = "";
    input.style.height = "40px";
    this.el.send.disabled = true;
    this.userScrolled = false;
    try {
      await submitChief(text, readChatEffort(this.root));
    } catch (err) {
      toast(`提交失败：${err.message}`, "error");
      if (!input.value) {
        input.value = text;
        input.dispatchEvent(new Event("input"));
      }
    }
  }

  update(force = false) {
    this.renderHead();
    this.renderBody();
    this.syncModelPill();
    this.el.send.disabled = !this.el.input.value.trim() || state.chief.active;
    if ((force || !this.userScrolled) && this.el.scroll) {
      requestAnimationFrame(() => scrollToBottom(this.el.scroll));
      this.userScrolled = false;
    }
  }

  /** Re-render the model pill options after settings/models refresh. */
  syncModelPill() {
    this.modelPicker?.update(state.models, state.settings?.model || state.health?.model || "");
  }

  renderHead() {
    const chief = profileFor("ChiefRouter", state.botsById.ChiefRouter);
    const ctx = state.context || {};
    const pct = Number(ctx.usage_percentage || 0);
    const isInfoOn = state.inspector?.type === "chief";
    const status = state.chief.active ? "调度中" : "团队调度";
    const context = Number(ctx.max_context_tokens) > 0
      ? `${formatTokens(ctx.active_tokens)} / ${formatTokens(ctx.max_context_tokens)} · ${pct.toFixed(1)}%` : "";
    const next = `
      <span class="chief-symbol" aria-hidden="true">${ICONS.layers}</span>
      <div class="view-head-main">
        <div class="view-title">${escapeHtml(chief.name)}</div>
        <div class="view-sub">${status}</div>
      </div>
      <button class="head-btn chief-usage${isInfoOn ? " is-on" : ""}" id="c-info" title="上下文与用量" aria-pressed="${isInfoOn}">
        ${ICONS.chart}<span>用量</span>${context ? `<span class="chief-usage-figure">${context}</span>` : ""}
      </button>`;
    if (this.headMarkup === next) return;
    const hadFocus = $("#c-info", this.el.head) === document.activeElement;
    this.headMarkup = next;
    this.el.head.innerHTML = next;
    if (hadFocus) $("#c-info", this.el.head).focus();
    $("#c-info", this.el.head).onclick = () => {
      state.inspector = state.inspector?.type === "chief" ? null : { type: "chief" };
      document.dispatchEvent(new CustomEvent("ah:inspector", { detail: state.inspector }));
    };
  }

  renderBody() {
    const chief = state.chief;
    const near = isNearBottom(this.el.scroll);
    const empty = !chief.messages.length && !chief.active && !chief.plan;
    this.root.classList.toggle("is-start", empty);
    this.el.scroll.hidden = empty;
    for (const el of this.el.start) el.hidden = !empty;
    if (empty) { if (this.el.inner.innerHTML) this.el.inner.innerHTML = ""; return; }
    this.el.inner.className = "chat-inner";
    const blocks = chief.messages.map((m) => this.messageHTML(m));
    if (chief.plan) blocks.push(this.planHTML(chief.plan));
    if (chief.tools.length) {
      const last = chief.tools[chief.tools.length - 1];
      blocks.push(`<div class="tool-line">${ICONS.tool}<span>正在调用</span><code>${escapeHtml(last.name || "tool")}</code></div>`);
    }
    if (chief.active) {
      const p = profileFor("ChiefRouter", state.botsById.ChiefRouter);
      /* Streaming synthesis: reasoning arrives inline as <think>… — surface it
       * as an expanded live panel; the answer streams below with a caret. */
      const think = splitThink(chief.streamText || "");
      const livePanel = think.hasThink
        ? thinkingPanelHTML({ text: think.thinking, live: true, startAt: chief.thinkStartedAt || Date.now() })
        : "";
      let streamHtml;
      if (think.answer) {
        streamHtml = renderMarkdown(think.answer) + `<span class="stream-caret"></span>`;
      } else if (think.hasThink) {
        streamHtml = `<span class="stream-caret"></span>`;
      } else if (chief.streamText) {
        streamHtml = renderMarkdown(chief.streamText) + `<span class="stream-caret"></span>`;
      } else {
        streamHtml = `<span class="stream-thinking">正在拆解目标</span><span class="typing-dots"><i></i><i></i><i></i></span>`;
      }
      blocks.push(`<div class="msg-row is-bot is-assistant">
        ${avatar("ChiefRouter", 30)}
        <div class="msg-main">
          <div class="msg-head"><span class="msg-name" style="color:${p.color}">${escapeHtml(p.name)}</span><span class="msg-tag">总管</span></div>
          ${livePanel}
          <div class="bubble markdown-body">${streamHtml}</div>
        </div>
      </div>`);
    }
    this.el.inner.innerHTML = blocks.join("");
    this.bindActions();
    if (near) requestAnimationFrame(() => scrollToBottom(this.el.scroll));
  }

  bindActions() {
    $$(".msg-copy", this.el.inner).forEach((btn) => {
      btn.onclick = async () => {
        const bubble = btn.closest(".msg-main")?.querySelector(".bubble");
        if (!bubble) return;
        try {
          await navigator.clipboard.writeText(bubble.innerText || bubble.textContent || "");
          const orig = btn.innerHTML;
          btn.textContent = "已复制";
          setTimeout(() => { btn.innerHTML = orig; }, 1500);
          toast("已复制", "success");
        } catch {
          toast("复制失败，请手动选择文本", "error");
        }
      };
    });
    $$(".markdown-body pre", this.el.inner).forEach((pre) => {
      if (pre.closest(".code-block")) return;
      if (pre.querySelector(".code-copy-btn")) return;
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "code-copy-btn";
      copyBtn.title = "复制代码";
      copyBtn.setAttribute("aria-label", "复制代码");
      copyBtn.innerHTML = ICONS.copy;
      copyBtn.onclick = async (ev) => {
        ev.stopPropagation();
        const codeText = pre.querySelector("code")?.innerText || pre.innerText || "";
        try {
          await navigator.clipboard.writeText(codeText);
          copyBtn.textContent = "已复制";
          setTimeout(() => { copyBtn.innerHTML = ICONS.copy; }, 1500);
          toast("代码已复制", "success");
        } catch {
          toast("复制代码失败", "error");
        }
      };
      pre.appendChild(copyBtn);
    });

    // Fenced code blocks: header copy button with "已复制" feedback.
    $$(".code-copy", this.el.inner).forEach((btn) => {
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        const codeText = btn.closest(".code-block")?.querySelector("pre code")?.innerText
          || btn.closest(".code-block")?.querySelector("pre")?.innerText
          || "";
        try {
          await navigator.clipboard.writeText(codeText);
          btn.classList.add("is-copied");
          const label = btn.querySelector(".code-copy-text");
          if (label) label.textContent = "已复制";
          toast("代码已复制", "success");
          setTimeout(() => {
            btn.classList.remove("is-copied");
            if (label) label.textContent = "复制";
          }, 1500);
        } catch {
          toast("复制代码失败", "error");
        }
      };
    });

    // Reasoning pills: expand/collapse to review the chain of thought.
    bindThinkingPanels(this.el.inner);
  }

  welcomeHTML() {
    return `
      <h2>常用调度指令</h2>
      <div class="chief-example-grid">
        ${SUGGESTIONS.map((s, i) => `<button class="chief-example" data-suggest="${i}" type="button">
          <span class="chief-example-icon" aria-hidden="true">${ICONS[s.icon]}</span>
          <span><b>${escapeHtml(s.title)}</b><small>${escapeHtml(s.body)}</small></span>
          <span class="chief-example-arrow" aria-hidden="true">${ICONS.arrowRight}</span>
        </button>`).join("")}
      </div>`;
  }

  bindWelcome() {
    $$("[data-suggest]", this.root).forEach((btn) => {
      btn.onclick = () => {
        const s = SUGGESTIONS[Number(btn.dataset.suggest)];
        const draft = this.el.input.value.trimEnd();
        this.el.input.value = draft ? `${draft}\n\n${s.prompt}` : s.prompt;
        this.el.input.focus();
        this.el.input.dispatchEvent(new Event("input"));
      };
    });
  }

  messageHTML(m) {
    if (m.speaker === "user") {
      return `<div class="msg-row is-user" data-role="user">
        <div class="msg-main">
          <div class="msg-head"><span class="msg-name">你</span></div>
          <div class="bubble markdown-body is-user-bubble">${renderMarkdown(m.content)}</div>
        </div>
        <span class="msg-av">${userAvatar(28)}</span>
      </div>`;
    }
    if (m.speaker === "system" || m.error) {
      return `<div class="sysline">${ICONS.info}<span>${escapeHtml(m.content)}</span></div>`;
    }
    const p = profileFor("ChiefRouter", state.botsById.ChiefRouter);
    const think = splitThink(m.content || "");
    const thinkPanel = think.hasThink
      ? thinkingPanelHTML({ text: think.thinking, live: false, ms: m.thinkMs ?? null })
      : "";
    return `<div class="msg-row is-bot is-assistant" data-role="assistant">
      ${avatar("ChiefRouter", 30)}
      <div class="msg-main">
        <div class="msg-head">
          <span class="msg-name" style="color:${p.color}">${escapeHtml(p.name)}</span>
          <span class="msg-tag">总管</span>
        </div>
        ${thinkPanel}
        <div class="bubble markdown-body">${renderMarkdown(think.hasThink ? (think.answer || "") : (m.content || ""))}</div>
        <div class="msg-toolbar">
          <button class="msg-copy" type="button" title="复制内容" aria-label="复制内容">${ICONS.copy} 复制</button>
        </div>
      </div>
    </div>`;
  }

  planHTML(plan) {
    const steps = plan.subtasks || [];
    return `<div class="plan-card msg-card">
      <div class="msg-card-head">
        <span class="kicker">任务计划</span>
        <span class="spacer"></span>
        <span class="tag">${steps.length} 步</span>
      </div>
      <div class="msg-card-body">
        <div class="plan-list">
          ${steps.map((s) => {
            const status = s.status || "pending";
            const icon = status === "done" ? ICONS.check : status === "failed" ? ICONS.close : "";
            return `<div class="plan-step ${status}">
              <span class="plan-ico">${icon}</span>
              <div class="plan-copy">
                <div class="plan-desc">${escapeHtml(s.description || "")}</div>
                <div class="plan-meta">${escapeHtml(s.archetype || "worker")}${s.depends_on?.length ? ` · 依赖 ${s.depends_on.join(", ")}` : ""}</div>
              </div>
            </div>`;
          }).join("")}
        </div>
      </div>
    </div>`;
  }
}

function modelShort() {
  const raw = state.botsById.ChiefRouter?.model || state.settings?.model || state.health?.model || "";
  if (!raw) return "pi 内核 · 本地运行";
  return formatModelShort(raw, state.models);
}

/* Options for the chief model pill — grouped catalogue + custom id entry. */
export function chiefInspectorHTML() {
  const ctx = state.context || {};
  const dist = ctx.distribution || {};
  const total = Math.max(1, (dist.system || 0) + (dist.user || 0) + (dist.assistant || 0) + (dist.tool || 0));
  const rows = [
    ["系统提示", dist.system || 0, "var(--text-3)"],
    ["你的消息", dist.user || 0, "var(--accent)"],
    ["助手回复", dist.assistant || 0, "var(--green)"],
    ["工具输出", dist.tool || 0, "var(--amber)"],
  ];
  const usd = state.stats?.tokens || ctx.tokens_total || {};
  return `
    <div class="insp-head">
      <div class="insp-title-wrap"><h2>上下文与用量</h2></div>
      <button class="insp-close" data-insp-close aria-label="关闭">${ICONS.close}</button>
    </div>
    <div class="insp-body">
      <div class="stat-grid is-two-col">
        <div class="stat-card"><div class="stat-label">当前上下文</div><div class="stat-value">${formatTokens(ctx.active_tokens)}<small>tok</small></div><div class="stat-sub">上限 ${formatTokens(ctx.max_context_tokens || 1_000_000)}</div></div>
        <div class="stat-card"><div class="stat-label">缓存命中率</div><div class="stat-value">${Math.round((ctx.cache_hit_rate || 0) * 100)}<small>%</small></div><div class="stat-sub">本次输入 ${formatTokens(usd.prompt)}</div></div>
      </div>
      <div class="section-label">构成 <span class="count">${formatTokens(total)} tok</span></div>
      <div class="set-card bar-card">
        ${rows.map(([label, value, color]) => `<div class="bar-row">
          <span class="bar-name">${label}</span>
          <span class="bar-track"><span class="bar-fill" style="width:${Math.round(value / total * 100)}%;background:${color}"></span></span>
          <span class="bar-value">${formatTokens(value)}</span>
        </div>`).join("")}
      </div>
      <div class="section-label">成员用量</div>
      <div class="set-card bar-card">
        ${(ctx.bots || []).map((b) => `<div class="bar-row">
          ${avatar(b.bot_id, 22)}
          <span class="bar-name">${escapeHtml(profileFor(b.bot_id, state.botsById[b.bot_id]).name)}</span>
          <span class="bar-track"><span class="bar-fill" style="width:${Math.min(100, Math.round((b.tokens || 0) / Math.max(1, ctx.active_tokens) * 100))}%"></span></span>
          <span class="bar-value">${formatTokens(b.tokens)}</span>
        </div>`).join("") || `<div class="empty-mini">还没有成员用量记录</div>`}
      </div>
      <div class="section-label">模型</div>
      <div class="set-card"><div class="set-row"><div class="set-copy"><div class="set-name is-mono">${escapeHtml(state.settings?.model || "未配置")}</div><div class="set-desc">${escapeHtml(state.settings?.gateway_url || "")}</div></div></div></div>
    </div>`;
}
