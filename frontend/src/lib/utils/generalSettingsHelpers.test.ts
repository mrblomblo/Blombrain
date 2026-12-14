import test from "node:test";
import assert from "node:assert/strict";
import {
  SANDBOX_PROVIDER_OPTIONS,
  AUTO_NAME_MODE_OPTIONS,
  TOOL_ROUTING_MODE_OPTIONS,
  OVERFLOW_BEHAVIOR_OPTIONS,
  REASONING_INJECTION_OPTIONS,
  isLoopbackHostStr,
  validateWebConfigInput,
  clampSubagentNumericSettings,
} from "./generalSettingsHelpers.ts";

test("static settings option arrays preserve expected values", () => {
  assert.deepEqual(
    SANDBOX_PROVIDER_OPTIONS.map((o) => o.value),
    ["auto", "bwrap", "seatbelt", "docker"],
  );
  assert.deepEqual(
    AUTO_NAME_MODE_OPTIONS.map((o) => o.value),
    ["first_words", "active_model", "designated_model"],
  );
  assert.deepEqual(
    TOOL_ROUTING_MODE_OPTIONS.map((o) => o.value),
    ["off", "active_model", "designated_model"],
  );
  assert.deepEqual(
    OVERFLOW_BEHAVIOR_OPTIONS.map((o) => o.value),
    ["truncate_middle", "rolling", "stop"],
  );
  assert.deepEqual(
    REASONING_INJECTION_OPTIONS.map((o) => o.value),
    ["all", "latest", "none"],
  );
});

test("isLoopbackHostStr identifies IPv4, localhost, and bracketed IPv6 loopback hosts", () => {
  assert.equal(isLoopbackHostStr("127.0.0.1"), true);
  assert.equal(isLoopbackHostStr(" localhost "), true);
  assert.equal(isLoopbackHostStr("LOCALHOST"), true);
  assert.equal(isLoopbackHostStr("::1"), true);
  assert.equal(isLoopbackHostStr("[::1]"), true);
  assert.equal(isLoopbackHostStr("0.0.0.0"), false);
  assert.equal(isLoopbackHostStr("192.168.1.10"), false);
  assert.equal(isLoopbackHostStr(""), false);
});

test("validateWebConfigInput trims valid inputs and rejects malformed hosts or ports", () => {
  assert.deepEqual(validateWebConfigInput(" 127.0.0.1 ", " 4300 "), {
    ok: true,
    host: "127.0.0.1",
    port: 4300,
  });
  assert.deepEqual(validateWebConfigInput("0.0.0.0", "65535"), {
    ok: true,
    host: "0.0.0.0",
    port: 65535,
  });

  const emptyHost = validateWebConfigInput("   ", "4300");
  assert.equal(emptyHost.ok, false);

  const schemeHost = validateWebConfigInput("http://127.0.0.1", "4300");
  assert.equal(schemeHost.ok, false);

  const slashHost = validateWebConfigInput("127.0.0.1/path", "4300");
  assert.equal(slashHost.ok, false);

  const spaceHost = validateWebConfigInput("127.0.0.1 extra", "4300");
  assert.equal(spaceHost.ok, false);

  const emptyPort = validateWebConfigInput("127.0.0.1", " ");
  assert.equal(emptyPort.ok, false);

  const lowPort = validateWebConfigInput("127.0.0.1", "0");
  assert.equal(lowPort.ok, false);

  const highPort = validateWebConfigInput("127.0.0.1", "65536");
  assert.equal(highPort.ok, false);

  const floatPort = validateWebConfigInput("127.0.0.1", "4300.5");
  assert.equal(floatPort.ok, false);

  const nonNumericPort = validateWebConfigInput("127.0.0.1", "abc");
  assert.equal(nonNumericPort.ok, false);
});

test("clampSubagentNumericSettings enforces bounds, rounding, and fallback defaults", () => {
  assert.deepEqual(
    clampSubagentNumericSettings({
      maxConcurrent: "3.6",
      maxToolRounds: "120",
      timeoutMinutes: "15",
      mainModelMaxToolRounds: 500,
    }),
    {
      subagentMaxConcurrent: 4,
      subagentMaxToolRounds: 120,
      subagentTimeoutSec: 900,
    },
  );

  // Lower bounds and invalid fallback behavior
  assert.deepEqual(
    clampSubagentNumericSettings({
      maxConcurrent: "-2",
      maxToolRounds: "1",
      timeoutMinutes: "-10",
      mainModelMaxToolRounds: 100,
    }),
    {
      subagentMaxConcurrent: 1,
      subagentMaxToolRounds: 5,
      subagentTimeoutSec: 0,
    },
  );

  // Max concurrent has no upper bound
  assert.deepEqual(
    clampSubagentNumericSettings({
      maxConcurrent: "99",
      maxToolRounds: "900",
      timeoutMinutes: "2000",
      mainModelMaxToolRounds: 250,
    }),
    {
      subagentMaxConcurrent: 99,
      subagentMaxToolRounds: 250,
      subagentTimeoutSec: 1440 * 60,
    },
  );

  // Non-numeric / empty inputs fall back safely
  assert.deepEqual(
    clampSubagentNumericSettings({
      maxConcurrent: "abc",
      maxToolRounds: "",
      timeoutMinutes: "not-a-number",
    }),
    {
      subagentMaxConcurrent: 2,
      subagentMaxToolRounds: 60,
      subagentTimeoutSec: 0,
    },
  );
});
