export function formatMessageTimestamp(
  timestamp: number | undefined,
  nowMs: number = Date.now(),
): string {
  if (!timestamp || !Number.isFinite(timestamp)) {
    return "";
  }

  const diffMs = nowMs - timestamp;
  const mins = Math.floor(diffMs / 60_000);

  if (mins < 1) {
    return "just now";
  }

  if (mins < 60) {
    return `${mins}m ago`;
  }

  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    return `${hrs}h ago`;
  }

  const d = new Date(timestamp);
  const hours = d.getHours().toString().padStart(2, "0");
  const minutes = d.getMinutes().toString().padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${hours}:${minutes}`;
}

export function formatConversationAge(
  ts: number,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(ts)) {
    return "";
  }

  const diffMs = nowMs - ts;
  const mins = Math.floor(diffMs / 60_000);

  if (mins < 1) {
    return "just now";
  }

  if (mins < 60) {
    return `${mins}m ago`;
  }

  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    return `${hrs}h ago`;
  }

  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}
