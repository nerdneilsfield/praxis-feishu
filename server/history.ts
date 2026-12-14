/** 卡片和完成提醒里过长的正文在这里截断。 */
export function excerpt(text: string, limit: number): string {
  const marker = "\n…[已截断]";
  if (text.length <= limit) return text;
  return text.slice(0, Math.max(0, limit - marker.length)) + marker;
}
