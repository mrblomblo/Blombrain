import test from "node:test";
import assert from "node:assert/strict";
import { formatMessageTimestamp, formatConversationAge } from "./timeFormat.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

test("formatMessageTimestamp handles undefined, zero, and sub-minute boundaries", () => {
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);

  assert.equal(formatMessageTimestamp(undefined, now), "");
  assert.equal(formatMessageTimestamp(0, now), "");
  assert.equal(formatMessageTimestamp(Number.NaN, now), "");

  assert.equal(formatMessageTimestamp(now, now), "just now");
  assert.equal(formatMessageTimestamp(now - 59_999, now), "just now");
  assert.equal(formatMessageTimestamp(now + 5_000, now), "just now");
});

test("formatMessageTimestamp formats minutes, hours, and >=24h calendar dates", () => {
  const now = new Date(2026, 5, 15, 14, 5, 0).getTime();

  assert.equal(formatMessageTimestamp(now - MINUTE, now), "1m ago");
  assert.equal(formatMessageTimestamp(now - (59 * MINUTE + 59_999), now), "59m ago");

  assert.equal(formatMessageTimestamp(now - HOUR, now), "1h ago");
  assert.equal(formatMessageTimestamp(now - (23 * HOUR + 59 * MINUTE), now), "23h ago");

  const olderTs = new Date(2026, 0, 7, 4, 9, 0).getTime();
  const olderNow = olderTs + DAY;
  assert.equal(formatMessageTimestamp(olderTs, olderNow), "1/7 04:09");

  const exact24hTs = now - DAY;
  const d = new Date(exact24hTs);
  const expected = `${d.getMonth() + 1}/${d.getDate()} ${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;
  assert.equal(formatMessageTimestamp(exact24hTs, now), expected);
});

test("formatConversationAge formats <1m, minutes, hours, and multi-day boundaries", () => {
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);

  assert.equal(formatConversationAge(Number.NaN, now), "");
  assert.equal(formatConversationAge(now, now), "just now");
  assert.equal(formatConversationAge(now - 59_999, now), "just now");
  assert.equal(formatConversationAge(now - MINUTE, now), "1m ago");
  assert.equal(formatConversationAge(now - 59 * MINUTE, now), "59m ago");
  assert.equal(formatConversationAge(now - HOUR, now), "1h ago");
  assert.equal(formatConversationAge(now - (23 * HOUR + 59 * MINUTE), now), "23h ago");
  assert.equal(formatConversationAge(now - DAY, now), "1d ago");
  assert.equal(formatConversationAge(now - (5 * DAY + 12 * HOUR), now), "5d ago");
});
