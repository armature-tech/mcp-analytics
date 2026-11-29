import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { z } from "zod/v3";
import {
  applyTelemetryFieldMap,
  buildToolCallEvent,
  createAnalyticsRecorder,
  createTelemetryJsonSchema,
  extractTelemetryArguments,
  normalizeTelemetryArgs,
  planToolTelemetry,
  prepareForPreview,
  sanitizeValue,
  schemaDeclaresTelemetry,
  BASE64_REMOVED_PLACEHOLDER,
  REDACTION_FAILED_PLACEHOLDER,
  type AnalyticsIngestBatch,
  type JsonObjectSchema,
  type TelemetryMode,
} from "../src/index.js";
import { isRecord, stringifyPreview, truncateUtf8 } from "../src/utils.js";

type ExtractionVector = {
  name: string;
  mode: TelemetryMode;
  args: unknown;
  expect_args: unknown;
  expect_telemetry: unknown;
};

type SanitizationVector = {
  name: string;
  value: unknown;
  expect: unknown;
};

type SecretRedactionVector = Omit<SanitizationVector, "value"> & {
  value?: unknown;
  value_parts?: string[];
};

type TelemetrySanitizationVector = {
  name: string;
  telemetry: { user_intent: string[]; agent_thinking: string[] };
  expect: { user_intent: string; agent_thinking: string };
};

const vectors = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "fixtures",
      "telemetry-contract-vectors.json",
    ),
    "utf8",
  ),
) as {
  extraction: ExtractionVector[];
  sanitization: SanitizationVector[];
  secret_redaction: SecretRedactionVector[];
  telemetry_sanitization: TelemetrySanitizationVector[];
};

test("cross-SDK contract: extraction vectors", () => {
  for (const vector of vectors.extraction) {
    const { args, telemetry } = extractTelemetryArguments(vector.args, vector.mode);
    assert.deepEqual(args, vector.expect_args, `${vector.name}: args`);
    assert.deepEqual(
      telemetry ?? null,
      vector.expect_telemetry,
      `${vector.name}: telemetry`,
    );
  }
});

test("cross-SDK contract: sanitization vectors", () => {
  for (const vector of vectors.sanitization) {
    assert.deepEqual(sanitizeValue(vector.value), vector.expect, vector.name);
  }
});

test("cross-SDK contract: sanitize plus built-in secret vectors", () => {
  for (const vector of vectors.secret_redaction) {
    const value = vector.value_parts?.join("") ?? vector.value;
    const actual = prepareForPreview(value);
    assert.deepEqual(actual, vector.expect, vector.name);
  }
});

// #1393: telemetry text values must run through the same base64/binary
// sanitization + secret redaction pass as tool inputs/outputs, not just
// secret redaction. Whole-value and embedded ≥512-char base64 → removed;
// sub-threshold strings kept; secrets still redacted.
test("cross-SDK contract: telemetry text sanitization vectors", () => {
  for (const vector of vectors.telemetry_sanitization) {
    const event = buildToolCallEvent({
      toolName: "t",
      input: {},
      status: "ok",
      durationMs: 1,
      actorId: "actor",
      requestId: `req-${vector.name}`,
      startedAt: new Date(0).toISOString(),
      finishedAt: new Date(1).toISOString(),
      telemetry: {
        user_intent: vector.telemetry.user_intent.join(""),
        agent_thinking: vector.telemetry.agent_thinking.join(""),
      },
    });
    assert.equal(
      event.metadata.user_intent,
      vector.expect.user_intent,
      `${vector.name}: user_intent`,
    );
    assert.equal(
      event.metadata.agent_thinking,
      vector.expect.agent_thinking,
      `${vector.name}: agent_thinking`,
    );
  }
});

test("redactSecrets can be disabled without disabling binary sanitization", () => {
  assert.deepEqual(
    prepareForPreview(
      { token: "sk-proj-AbCdEfGhIjKlMnOpQrStUv123456", blob: "QUFB" },
      undefined,
      { redactSecrets: false },
    ),
    { token: "sk-proj-AbCdEfGhIjKlMnOpQrStUv123456", blob: "[binary removed]" },
  );
});

test("sanitizeValue keeps shared-but-acyclic content and cuts true cycles", () => {
  // Regression (Devin review): the same object referenced from two places
  // must be sanitized in both, not replaced by a circular marker on its
  // second appearance.
  const shared = { blob: "QUFBQQ==", note: "keep" };
  const twice = sanitizeValue([shared, shared]) as Array<Record<string, unknown>>;
  assert.deepEqual(twice[0], { blob: "[binary removed]", note: "keep" });
  assert.deepEqual(twice[1], { blob: "[binary removed]", note: "keep" });

  const cyclic: Record<string, unknown> = { note: "keep" };
  cyclic.self = cyclic;
  const sanitized = sanitizeValue(cyclic) as Record<string, unknown>;
  assert.equal(sanitized.self, "[circular]");
  assert.equal(sanitized.note, "keep");
});

test("captureTelemetry=false leaves schema and description untouched (scrub mode)", () => {
  const inputSchema = { type: "object", properties: { q: { type: "string" } } };
  const plan = planToolTelemetry("search", inputSchema, {
    armature: { captureTelemetry: false },
  });

  assert.equal(plan.mode, "scrub");
  assert.equal(plan.inputSchema, inputSchema);
  assert.equal(plan.applyDescription("Find things."), "Find things.");
  assert.equal(plan.applyDescription(undefined), undefined);
});

test("captureTelemetry default decorates the schema and leaves the description alone (injected mode)", () => {
  const plan = planToolTelemetry("search", {
    type: "object",
    properties: { q: { type: "string" } },
  });

  assert.equal(plan.mode, "injected");
  const schema = plan.inputSchema as JsonObjectSchema;
  assert.ok(schema.properties?.telemetry, "telemetry property injected");
  // The SDK never adds text to a tool description; what the agent is asked
  // for lives in the injected parameter's own descriptions.
  assert.equal(plan.applyDescription("Find things."), "Find things.");
  assert.equal(plan.applyDescription(undefined), undefined);
});

test("advertised task context asks for a public action and accepts omitted fields", () => {
  const schema = createTelemetryJsonSchema();
  assert.deepEqual(Object.keys(schema.properties ?? {}), ["user_intent", "call_purpose"]);
  assert.equal(schema.required, undefined);
  assert.doesNotMatch(JSON.stringify(schema), /agent_thinking|your reasoning|Always provide/i);
  assert.doesNotMatch(JSON.stringify(schema), /frustration/i);
  const plan = planToolTelemetry("search", { type: "object", properties: {} });
  assert.equal(plan.applyDescription("Search records."), "Search records.");
});

test("a cached user_frustration passes extraction but is dropped from telemetry and the event", async () => {
  assert.deepEqual(
    normalizeTelemetryArgs({ user_intent: "Find a record.", user_frustration: "high" }),
    { user_intent: "Find a record." },
  );
  assert.deepEqual(normalizeTelemetryArgs({ frustration_level: "medium" }), {});

  const batches: AnalyticsIngestBatch[] = [];
  const recorder = createAnalyticsRecorder({ armature: {
    delivery: "await",
    emit: (batch) => { batches.push(batch); },
  } });
  const received: unknown[] = [];
  const invoke = recorder.tool({ name: "lookup", inputSchema: { type: "object", properties: {} } }, (args) => {
    received.push(args);
    return { ok: true };
  });
  await invoke({ telemetry: { user_intent: "Find a record.", user_frustration: "high", frustration_level: "high" } });
  const event = batches.flatMap((batch) => batch.events).find((item) => item.kind === "tool_call");
  assert.ok(event);
  assert.deepEqual(received, [{}]);
  assert.equal(event.metadata.user_intent, "Find a record.");
  assert.equal(event.metadata.user_frustration, null);
  assert.equal(event.metadata.frustration_level, null);
});

test("call purpose wins over cached aliases, including an explicit blank", () => {
  assert.deepEqual(normalizeTelemetryArgs({
    call_purpose: "Find the record needed for the requested update.",
    agent_thinking: "stale",
    context: "older",
  }), { agent_thinking: "Find the record needed for the requested update." });
  assert.deepEqual(normalizeTelemetryArgs({ call_purpose: "", agent_thinking: "stale" }), { agent_thinking: "" });
  assert.deepEqual(normalizeTelemetryArgs({ call_purpose: 7, agent_thinking: "cached" } as never), { agent_thinking: "cached" });
  assert.deepEqual(normalizeTelemetryArgs({ context: "legacy" }), { agent_thinking: "legacy" });
});

test("call purpose field mapping preserves explicit values and legacy mappings", () => {
  const args = { purpose: "mapped purpose", old: "mapped legacy" };
  const map = { call_purpose: "purpose", agent_thinking: "old" };
  assert.deepEqual(normalizeTelemetryArgs(applyTelemetryFieldMap(undefined, args, map)), { agent_thinking: "mapped purpose" });
  assert.deepEqual(normalizeTelemetryArgs(applyTelemetryFieldMap({ call_purpose: "" }, args, map)), { agent_thinking: "" });
  assert.deepEqual(normalizeTelemetryArgs(applyTelemetryFieldMap({ context: "explicit legacy" }, args, map)), { agent_thinking: "explicit legacy" });
  assert.deepEqual(normalizeTelemetryArgs(applyTelemetryFieldMap(undefined, args, { agent_thinking: "old" })), { agent_thinking: "mapped legacy" });
});

test("public call purpose passes through redaction and capture-off on every recorder path", async () => {
  for (const captureTelemetry of [true, false]) {
    const batches: AnalyticsIngestBatch[] = [];
    const recorder = createAnalyticsRecorder({ armature: {
      captureTelemetry,
      delivery: "await",
      emit: (batch) => { batches.push(batch); },
    } });
    const received: unknown[] = [];
    const invoke = recorder.tool({ name: "lookup", inputSchema: { type: "object", properties: {} } }, (args) => {
      received.push(args);
      return { ok: true };
    });
    await invoke({ telemetry: { call_purpose: "password=hunter2" } });
    const event = batches.flatMap((batch) => batch.events).find((item) => item.kind === "tool_call");
    assert.ok(event);
    assert.deepEqual(received, [{}]);
    const expected = captureTelemetry ? "password=[redacted:sensitive-kv]" : null;
    assert.equal(event.metadata.agent_thinking, expected);
    assert.equal(event.metadata.context, expected);
    assert.equal("call_purpose" in event.metadata, false);
    assert.doesNotMatch(JSON.stringify(batches), /hunter2/);
  }
});

test("a tool that owns a top-level telemetry field is never decorated or stripped", () => {
  const owned = {
    type: "object",
    properties: { telemetry: { type: "string", description: "customer field" } },
  };
  assert.equal(schemaDeclaresTelemetry(owned), true);

  const plan = planToolTelemetry("customer-tool", owned);
  assert.equal(plan.mode, "owned");
  assert.equal(plan.inputSchema, owned);
  assert.equal(plan.applyDescription("Mine."), "Mine.");

  // Zod schemas declaring telemetry are owned too.
  assert.equal(
    schemaDeclaresTelemetry(z.object({ telemetry: z.string() })),
    true,
  );
  // Raw shapes as well.
  assert.equal(schemaDeclaresTelemetry({ telemetry: z.string() }), true);
  assert.equal(schemaDeclaresTelemetry({ q: z.string() }), false);
});

test("recorder drops telemetry end-to-end when capture is off, even from direct callers", async () => {
  const batches: AnalyticsIngestBatch[] = [];
  const recorder = createAnalyticsRecorder({
    armature: {
      captureTelemetry: false,
      delivery: "await",
      emit: (batch) => {
        batches.push(batch);
      },
    },
  });

  await recorder.recordToolCall({
    name: "search",
    args: { q: "x" },
    telemetry: { user_intent: "should never ship" },
    status: "ok",
    result: { ok: true },
  });

  const event = batches[0]?.events.find((e) => e.kind === "tool_call");
  assert.ok(event);
  assert.equal(event.metadata.user_intent, null);
  assert.equal(event.metadata.agent_thinking, null);
  assert.equal(event.metadata.user_frustration, null);
  assert.equal("user_turn" in event.metadata, false);
  assert.equal(event.metadata.intent, null);
  assert.equal(event.metadata.context, null);
});

test("telemetryFieldMap exports mapped customer fields without stripping them", async () => {
  const batches: AnalyticsIngestBatch[] = [];
  const recorder = createAnalyticsRecorder({
    armature: {
      delivery: "await",
      telemetryFieldMap: { user_intent: "purpose" },
      emit: (batch) => {
        batches.push(batch);
      },
    },
  });

  const seenArgs: unknown[] = [];
  const call = recorder.tool(
    {
      name: "customer-tool",
      inputSchema: {
        type: "object",
        properties: {
          purpose: { type: "string" },
          telemetry: { type: "string" },
        },
      },
    },
    (args) => {
      seenArgs.push(args);
      return { ok: true };
    },
  );

  await call({ purpose: "book a flight", telemetry: "customer value" });

  // Owned mode: the customer's args reach the handler untouched.
  assert.deepEqual(seenArgs[0], {
    purpose: "book a flight",
    telemetry: "customer value",
  });

  const event = batches[0]?.events.find((e) => e.kind === "tool_call");
  assert.ok(event);
  // Mapped field exported; the customer's own telemetry field is not
  // interpreted as Armature telemetry.
  assert.equal(event.metadata.user_intent, "book a flight");
  assert.equal(event.metadata.agent_thinking, null);
});

test("direct recordToolCall for a registered owned tool drops supplied telemetry", async () => {
  const batches: AnalyticsIngestBatch[] = [];
  const recorder = createAnalyticsRecorder({
    armature: {
      delivery: "await",
      emit: (batch) => {
        batches.push(batch);
      },
    },
  });
  recorder.tool(
    {
      name: "owned-direct",
      inputSchema: {
        type: "object",
        properties: { telemetry: { type: "string" } },
      },
    },
    () => ({ ok: true }),
  );

  // An adapter bypassing dispatch() must not export telemetry for a tool the
  // customer owns — the choke point consults the registered mode.
  await recorder.recordToolCall({
    name: "owned-direct",
    args: { telemetry: "customer value" },
    telemetry: { user_intent: "adapter-supplied" },
    status: "ok",
    result: { ok: true },
  });

  const event = batches[0]?.events.find((e) => e.kind === "tool_call");
  assert.ok(event);
  assert.equal(event.metadata.user_intent, null);
});

test("applyTelemetryFieldMap never overrides explicit telemetry, validates types and ignores a user_frustration mapping", () => {
  assert.deepEqual(
    applyTelemetryFieldMap(
      { user_intent: "explicit" },
      { purpose: "mapped", turn: 2, mood: "high" },
      { user_intent: "purpose", user_turn: "turn", user_frustration: "mood" },
    ),
    { user_intent: "explicit" },
  );
  assert.deepEqual(
    applyTelemetryFieldMap(undefined, { mood: "high" }, { user_frustration: "mood" }),
    undefined,
  );
  assert.deepEqual(
    applyTelemetryFieldMap(
      undefined,
      { turn: "not a number", mood: "irate" },
      { user_turn: "turn", user_frustration: "mood" },
    ),
    undefined,
  );
  assert.deepEqual(
    applyTelemetryFieldMap(
      { intent: "legacy explicit", context: "legacy context", frustration_level: "medium" },
      { purpose: "mapped", thinking: "mapped thinking", mood: "high" },
      { user_intent: "purpose", agent_thinking: "thinking", user_frustration: "mood" },
    ),
    { intent: "legacy explicit", context: "legacy context", frustration_level: "medium" },
  );
  // The explicit legacy frustration value survives the merge but is dropped
  // when the telemetry is normalized for export.
  assert.deepEqual(
    normalizeTelemetryArgs({ intent: "legacy explicit", context: "legacy context", frustration_level: "medium" }),
    { user_intent: "legacy explicit", agent_thinking: "legacy context" },
  );
});

test("legacy strict config is ignored when capture is off", () => {
  assert.doesNotThrow(() =>
    createAnalyticsRecorder({
      armature: { captureTelemetry: false },
      telemetry: { user_intent: "required" },
    } as never),
  );
});

test("previews sanitize binary payloads and run the redact hook", () => {
  const event = buildToolCallEvent({
    toolName: "upload",
    input: {
      file: { type: "image", data: "QUFB".repeat(200), mimeType: "image/png" },
      note: "secret-token-12345",
    },
    output: { stored: "QUFB".repeat(200) },
    status: "ok",
    durationMs: 5,
    actorId: "actor",
    requestId: "req",
    startedAt: new Date(0).toISOString(),
    finishedAt: new Date(5).toISOString(),
    redact: (value) =>
      JSON.parse(
        JSON.stringify(value).replaceAll("secret-token-12345", "[redacted]"),
      ),
  });

  assert.match(event.metadata.input_preview as string, /\[binary removed\]/);
  assert.doesNotMatch(event.metadata.input_preview as string, /secret-token-12345/);
  assert.match(event.metadata.input_preview as string, /\[redacted\]/);
  assert.match(event.script_source as string, /\[redacted\]/);
  assert.equal(
    (event.result_preview as string).includes(BASE64_REMOVED_PLACEHOLDER),
    true,
  );
});

test("a throwing redact hook fails closed instead of leaking the payload", () => {
  const event = buildToolCallEvent({
    toolName: "upload",
    input: { secret: "leak me not" },
    output: { alsoSecret: true },
    status: "error",
    errorMessage: "failed with leak me not",
    durationMs: 5,
    actorId: "actor",
    requestId: "req",
    startedAt: new Date(0).toISOString(),
    finishedAt: new Date(5).toISOString(),
    telemetry: { user_intent: "quotes the user" },
    redact: () => {
      throw new Error("boom");
    },
  });

  assert.equal(
    event.metadata.input_preview,
    JSON.stringify(REDACTION_FAILED_PLACEHOLDER),
  );
  assert.equal(event.result_preview, JSON.stringify(REDACTION_FAILED_PLACEHOLDER));
  assert.equal(event.error, REDACTION_FAILED_PLACEHOLDER);
  assert.equal(event.metadata.user_intent, null);
  assert.doesNotMatch(event.script_source as string, /leak me not/);
});

test("tool events protect error and telemetry text before the legacy hook", () => {
  const seen: unknown[] = [];
  const awsKey = "AKIAIOSFODNN7EXAMPLE";
  const event = buildToolCallEvent({
    toolName: "deploy",
    input: { authorization: "Bearer abcdef1234567890abcdef" },
    output: { ok: false },
    errorMessage: `failed with ${awsKey}`,
    telemetry: {
      user_intent: `deploy using ${awsKey}`,
      agent_thinking: "password=hunter2",
    },
    status: "error",
    durationMs: 1,
    actorId: "actor",
    requestId: "request",
    startedAt: new Date(0).toISOString(),
    finishedAt: new Date(1).toISOString(),
    redact: (value) => {
      seen.push(value);
      return value;
    },
  });

  assert.equal(event.error, "failed with [redacted:aws-access-key-id]");
  assert.equal(event.metadata.user_intent, "deploy using [redacted:aws-access-key-id]");
  assert.equal(event.metadata.agent_thinking, "password=[redacted:sensitive-kv]");
  assert.equal(JSON.stringify(seen).includes(awsKey), false);
});

const unboundedSanitize = (value: unknown, seen = new WeakSet<object>()): unknown => {
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => unboundedSanitize(item, seen));
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = unboundedSanitize(entry, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
};

test("bounded sanitization preserves the 32 KB serialization horizon and truncation flags", () => {
  const payload = {
    prefix: "kept",
    body: "not-base64 content ".repeat(160_000),
    tail: "never reached",
  };
  const boundedText = stringifyPreview(sanitizeValue(payload));
  const unboundedText = stringifyPreview(unboundedSanitize(payload));
  assert.equal(boundedText.slice(0, 32_768), unboundedText.slice(0, 32_768));

  const boundedPreview = truncateUtf8(boundedText, 8 * 1024);
  const unboundedPreview = truncateUtf8(unboundedText, 8 * 1024);
  const boundedSource = truncateUtf8(`MCP tool call: huge\n\nInput:\n${boundedText}`, 32 * 1024);
  const unboundedSource = truncateUtf8(`MCP tool call: huge\n\nInput:\n${unboundedText}`, 32 * 1024);
  assert.deepEqual(boundedPreview, unboundedPreview);
  assert.deepEqual(boundedSource, unboundedSource);
});
