const levels = [["", "默认"], ["off", "关闭"], ["low", "低"], ["medium", "中"], ["high", "高"], ["max", "最高"]];

export function chatEffortMarkup(scope = "下一条消息") {
  return `<label class="chat-effort" title="仅用于${scope}；实际可用档位取决于模型">
    <span>思考强度</span><select aria-label="思考强度">${levels.map(([value, name]) => `<option value="${value}"${value === "" ? " selected" : ""}>${name}</option>`).join("")}</select>
  </label>`;
}

export function readChatEffort(root) {
  return root.querySelector(".chat-effort select")?.value || undefined;
}
