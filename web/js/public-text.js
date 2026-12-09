/* Shared by the task inspector and its public history endpoint; no DOM or provider dependency. */
export function publicText(value) {
  if (typeof value !== "string") return "";
  if (!value.includes("<")) return value.trim();
  let start = 0, result = "";
  const stack = [];
  for (const token of value.matchAll(/<(\/?)(think(?:ing)?|reasoning|analysis)\b[^>]*>/gi)) {
    if (!stack.length) result += value.slice(start, token.index);
    const tag = token[2].toLowerCase();
    if (token[1]) { if (stack.pop() !== tag) return ""; }
    else stack.push(tag);
    start = token.index + token[0].length;
  }
  if (!stack.length) result += value.slice(start);
  return result.replace(/<\/?(?:think(?:ing)?|reasoning|analysis)\b[^>]*$/i, "").trim();
}
