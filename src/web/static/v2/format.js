export function formatTimestamp(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  const str = String(raw).trim();
  const isDigits = /^\d+$/.test(str);
  let input = raw;
  if (isDigits) {
    const num = Number(str);
    if (!Number.isFinite(num) || num < 1e9) return str;
    input = num < 1e12 ? num * 1000 : num;
  }
  const date = new Date(input);
  if (!Number.isFinite(date.getTime())) return str;
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
