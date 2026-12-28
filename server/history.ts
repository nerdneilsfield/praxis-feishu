export function messageSender(from: unknown, name: unknown): string | undefined {
  if (typeof from !== "string" || !from) return undefined;
  if (from === "auto") return "自动继续";
  const label = from.startsWith("schedule:") ? "定时任务"
    : from.startsWith("watch:") ? "订阅通知"
    : from.startsWith("job:") ? "后台任务"
    : from.startsWith("remote:") ? "远程 Agent" : "Agent";
  const who = typeof name === "string" && name.trim() ? name.trim().slice(0, 40) : from.slice(from.indexOf(":") + 1).slice(0, 8);
  return `${label} · ${who}`;
}

/** 卡片和完成提醒里过长的正文在这里截断。 */
export function excerpt(text: string, limit: number): string {
  const marker = "\n…[已截断]";
  if (text.length <= limit) return text;
  return text.slice(0, Math.max(0, limit - marker.length)) + marker;
}

/** 取第 page 页（越界或负数时夹到有效范围）。 */
export function pageOf<T>(items: T[], size: number, page: number): { items: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const at = Math.min(Math.max(page, 0), pages - 1);
  return { items: items.slice(at * size, (at + 1) * size), page: at, pages };
}
