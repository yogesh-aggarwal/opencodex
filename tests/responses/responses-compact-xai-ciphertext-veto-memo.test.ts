import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearReasoningReplayCacheForTests,
  getReasoningReplayOpaqueBlobRejection,
  rememberReasoningReplayOpaqueBlobRejection,
  reasoningCiphertextFingerprint,
} from "../../src/responses/reasoning-replay-cache";
import { resetThoughtSignatureReplayForTests } from "../../src/responses/thought-signature-replay";
import { parseRequest } from "../../src/responses/parser";
import { bindRouteReasoningReplayScope } from "../../src/server/responses/core-replay";
import { rememberVetoedReasoningCiphertextRejection } from "../../src/server/responses/core-opaque-recovery";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import { clearCompactHandoffRoutesForTests } from "../../src/server/responses/compact";
import { OPAQUE_COMPACTION_NOTE } from "../../src/responses/compaction";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearUpstreamHostHealth } from "../../src/codex/upstream-host-health";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-tiers";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { installCompactionHttpMock } from "../helpers/compaction-routing-fixtures";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// #9893: /v1/responses/compact has its own native and routed dispatch paths. xAI's exact
// reasoning decrypt refusal must keep the original failure while a later independent compact
// request in the same thread and serving scope omits only the refused fragments.
const originalFetch = globalThis.fetch;
const originalOpenCodexHome = process.env.OPENCODEX_HOME;
const originalCodexHome = process.env.CODEX_HOME;
const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
let proxyBefore: Array<string | undefined> = [];

const THREAD = "thread-compact-9893";
const FOREIGN_BLOB = "foreign-provider-reasoning-ciphertext-fixture";
const FOREIGN_ID = "rs_foreign_compact_1";
const GROK_BLOB = "grok-minted-reasoning-ciphertext-fixture";
const GROK_ID = "rs_grok_compact_2";
const OPAQUE_COMPACTION_BLOB = "native-opaque-compaction-fixture";
const XAI_DECRYPT_ERROR = JSON.stringify({
  code: "invalid-argument",
  error: "Could not decrypt the provided encrypted_content. Ensure the value is the unmodified encrypted_content from a previous response.",
});
const NONMATCHING_ERROR = JSON.stringify({
  code: "invalid-argument",
  error: "max_output_tokens must be positive",
});

let testDir = "";
let releaseSpendHome: (() => void) | undefined;
let sent: Array<{ url: string; body: Record<string, unknown>; raw: string }>;
let respond: (entry: { url: string; body: Record<string, unknown>; raw: string }) => Response | Promise<Response>;

beforeEach(() => {
  proxyBefore = proxyKeys.map(key => process.env[key]);
  for (const key of proxyKeys) delete process.env[key];
  testDir = mkdtempSync(join(tmpdir(), "ocx-compact-xai-veto-"));
  process.env.OPENCODEX_HOME = testDir;
  process.env.CODEX_HOME = testDir;
  releaseSpendHome = acquireOwnedSpendHome();
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
  clearCompactHandoffRoutesForTests();
  clearCodexUpstreamHealth();
  clearUpstreamHostHealth();
  sent = [];
  respond = () => {
    throw new Error("Unexpected upstream send in compact xAI fixture");
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    const entry = { url, body, raw };
    sent.push(entry);
    return respond(entry);
  }) as typeof fetch;
});

afterEach(async () => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
  clearCompactHandoffRoutesForTests();
  clearCodexUpstreamHealth();
  clearUpstreamHostHealth();
  for (const [index, key] of proxyKeys.entries()) {
    if (proxyBefore[index] === undefined) delete process.env[key];
    else process.env[key] = proxyBefore[index];
  }
  if (originalOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalOpenCodexHome;
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  await removeTreeWithRetry(testDir);
});

function provider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "openai-responses",
    baseUrl: "https://api.x.ai/v1",
    authMode: "key",
    apiKey: "synthetic-xai-key",
    modelAdapters: { "grok-4.7": "openai-responses" },
    ...overrides,
  };
}

function config(providerName = "xai", overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return {
    defaultProvider: providerName,
    providers: { [providerName]: provider(overrides) },
  } as OcxConfig;
}

function canonicalPoolConfig(): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    activeCodexAccountId: "pool-a",
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: CODEX_FORWARD_BASE_URL,
        authMode: "forward",
        codexAccountMode: "pool",
      },
    },
    codexAccounts: [{ id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "pool_acc_a" }],
  } as OcxConfig;
}

function history(extra: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: "user A fixture marker" }] },
    {
      type: "reasoning",
      id: FOREIGN_ID,
      summary: [{ type: "summary_text", text: "foreign plan summary fixture" }],
      encrypted_content: FOREIGN_BLOB,
    },
    { type: "function_call", call_id: "call_fixture_9893", name: "lookup_fixture", arguments: "{\"query\":\"fixture\"}" },
    { type: "function_call_output", call_id: "call_fixture_9893", output: "tool result fixture marker" },
    ...extra,
    { type: "message", role: "user", content: [{ type: "input_text", text: "user B fixture marker" }] },
  ];
}

function grokReasoning(): Record<string, unknown> {
  return {
    type: "reasoning",
    id: GROK_ID,
    summary: [{ type: "summary_text", text: "grok plan summary fixture" }],
    encrypted_content: GROK_BLOB,
  };
}

function identityHeaders(thread = THREAD): Record<string, string> {
  return { "x-codex-parent-thread-id": thread, "thread-id": thread, session_id: thread };
}

function compactRequest(
  input: unknown[],
  options: { model?: string; thread?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Request {
  return new Request("http://localhost/v1/responses/compact", {
    method: "POST",
    headers: { "content-type": "application/json", ...identityHeaders(options.thread), ...options.headers },
    body: JSON.stringify({ model: options.model ?? "xai/grok-4.7", input }),
    signal: options.signal,
  });
}

function responsesRequest(input: unknown[], options: { model?: string; thread?: string } = {}): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", ...identityHeaders(options.thread) },
    body: JSON.stringify({ model: options.model ?? "xai/grok-4.7", stream: false, store: false, input }),
  });
}

function decryptRejection(veto: boolean): Response {
  return new Response(XAI_DECRYPT_ERROR, {
    status: 400,
    headers: { "content-type": "application/json", ...(veto ? { "x-should-retry": "false" } : {}) },
  });
}

function routedSuccess(text: string): Response {
  return Response.json({
    id: "resp_routed_compact_fixture",
    status: "completed",
    model: "grok-4.7",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  });
}

function nativeSuccess(): Response {
  return Response.json({
    status: "completed",
    output: [{ type: "compaction", encrypted_content: "native-compact-fixture-result" }],
  });
}

function bodyCarries(entry: { body: Record<string, unknown> }, needle: string): boolean {
  return JSON.stringify(entry.body).includes(needle);
}

async function compact(
  input: unknown[],
  cfg = config(),
  options: { model?: string; thread?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<Response> {
  return handleResponsesCompact(compactRequest(input, options), cfg, { model: "", provider: "" });
}

async function responseTurn(req: Request, cfg = config()): Promise<Response> {
  const response = await handleResponses(req, cfg, { model: "", provider: "" });
  await response.clone().text();
  return response;
}

describe("compact xAI reasoning ciphertext veto memo (#9893)", () => {
  for (const veto of [true, false]) {
    test(`routed compact rejects once (veto=${veto}) then a fresh submission succeeds in two sends`, async () => {
      respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(veto) : routedSuccess("routed compact summary fixture");
      const cfg = config();
      const first = await compact(history(), cfg);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe("https://api.x.ai/v1/responses");
      expect(first.status).toBe(400);
      expect(first.headers.get("x-should-retry")).toBe(veto ? "false" : null);
      expect(await first.text()).toContain("Could not decrypt the provided encrypted_content");

      const second = await compact(history(), cfg);
      expect(sent).toHaveLength(2);
      expect(second.status).toBe(200);
      const retried = sent[1]!;
      expect(bodyCarries(retried, FOREIGN_BLOB)).toBe(false);
      expect(bodyCarries(retried, FOREIGN_ID)).toBe(false);
      const serialized = JSON.stringify(retried.body);
      expect(serialized).toContain("user A fixture marker");
      expect(serialized).toContain("foreign plan summary fixture");
      expect(serialized).toContain("call_fixture_9893");
      expect(serialized).toContain("lookup_fixture");
      expect(serialized).toContain("tool result fixture marker");
      expect(serialized).toContain("user B fixture marker");
      const positions = ["user A fixture marker", "foreign plan summary fixture", "lookup_fixture", "tool result fixture marker", "user B fixture marker"]
        .map(marker => serialized.indexOf(marker));
      expect(positions).toEqual([...positions].sort((left, right) => left - right));
      expect(JSON.stringify(await second.json())).toContain("routed compact summary fixture");
    });

    test(`native gateway compact rejects once (veto=${veto}) then a fresh submission succeeds in two sends`, async () => {
      respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(veto) : nativeSuccess();
      const cfg = config("gw", { supportsNativeCompactEndpoint: true });
      const first = await compact(history(), cfg, { model: "gw/grok-4.7" });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe("https://api.x.ai/v1/responses/compact");
      expect(first.status).toBe(400);
      expect(first.headers.get("x-should-retry")).toBe(veto ? "false" : null);
      expect(await first.text()).toContain("Could not decrypt the provided encrypted_content");

      const second = await compact(history(), cfg, { model: "gw/grok-4.7" });
      expect(sent).toHaveLength(2);
      expect(second.status).toBe(200);
      const retried = sent[1]!;
      expect(bodyCarries(retried, FOREIGN_BLOB)).toBe(false);
      expect(bodyCarries(retried, FOREIGN_ID)).toBe(false);
      const serialized = JSON.stringify(retried.body);
      expect(serialized).toContain("user A fixture marker");
      expect(serialized).toContain("foreign plan summary fixture");
      expect(serialized).toContain("lookup_fixture");
      expect(serialized).toContain("tool result fixture marker");
      expect(serialized).toContain("user B fixture marker");
      expect(await second.text()).toContain("native-compact-fixture-result");
    });

    test(`native compact 404 fallback records the refusal for the next compact (veto=${veto})`, async () => {
      respond = entry => {
        if (entry.url.endsWith("/responses/compact")) return Response.json({ detail: "Not Found fixture" }, { status: 404 });
        return bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(veto) : routedSuccess("fallback summary fixture");
      };
      const cfg = config("gw", { supportsNativeCompactEndpoint: true });
      const first = await compact(history(), cfg, { model: "gw/grok-4.7" });
      expect(sent.map(entry => new URL(entry.url).pathname)).toEqual(["/v1/responses/compact", "/v1/responses"]);
      expect(first.status).toBe(400);
      expect(await first.text()).toContain("Could not decrypt the provided encrypted_content");

      const second = await compact(history(), cfg, { model: "gw/grok-4.7" });
      expect(sent).toHaveLength(4);
      expect(sent.map(entry => new URL(entry.url).pathname)).toEqual([
        "/v1/responses/compact", "/v1/responses", "/v1/responses/compact", "/v1/responses",
      ]);
      expect(second.status).toBe(200);
      const retried = sent[3]!;
      expect(bodyCarries(retried, FOREIGN_BLOB)).toBe(false);
      expect(bodyCarries(retried, FOREIGN_ID)).toBe(false);
      expect(JSON.stringify(retried.body)).toContain("user B fixture marker");
      expect(JSON.stringify(await second.json())).toContain("fallback summary fixture");
    });
  }

  test("ordinary /v1/responses control keeps the existing vetoed selective memo behavior", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("ordinary responses fixture");
    const cfg = config();
    const first = await responseTurn(responsesRequest(history()), cfg);
    expect(sent).toHaveLength(1);
    expect(first.status).toBe(400);
    expect(first.headers.get("x-should-retry")).toBe("false");
    expect(await first.text()).toContain("Could not decrypt the provided encrypted_content");

    const second = await responseTurn(responsesRequest(history()), cfg);
    expect(sent).toHaveLength(2);
    expect(second.status).toBe(200);
    expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(false);
    expect(bodyCarries(sent[1]!, FOREIGN_ID)).toBe(false);
    expect(JSON.stringify(sent[1]!.body)).toContain("user A fixture marker");
    expect(JSON.stringify(sent[1]!.body)).toContain("foreign plan summary fixture");
  });

  test("selective refusal omits only the refused fragment and preserves unrelated reasoning and opaque compaction", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("selective summary fixture");
    const cfg = config("xai", { decodesNativeCompactionBlobs: true });
    const opaque = { type: "compaction", encrypted_content: OPAQUE_COMPACTION_BLOB };
    const first = await compact(history([opaque]), cfg);
    expect(first.status).toBe(400);
    expect(sent).toHaveLength(1);

    const second = await compact(history([grokReasoning(), opaque]), cfg);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(2);
    const retried = sent[1]!;
    expect(bodyCarries(retried, FOREIGN_BLOB)).toBe(false);
    expect(bodyCarries(retried, FOREIGN_ID)).toBe(false);
    expect(bodyCarries(retried, GROK_BLOB)).toBe(true);
    expect(bodyCarries(retried, GROK_ID)).toBe(true);
    expect(JSON.stringify(retried.body.input)).toContain(JSON.stringify(opaque));
  });

  test("same-provider compact preserves its own reasoning blob and id without a refusal", async () => {
    respond = () => routedSuccess("same provider summary fixture");
    const cfg = config();
    const response = await compact([
      { type: "message", role: "user", content: [{ type: "input_text", text: "user A fixture marker" }] },
      grokReasoning(),
      { type: "message", role: "user", content: [{ type: "input_text", text: "user B fixture marker" }] },
    ], cfg);
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(bodyCarries(sent[0]!, GROK_BLOB)).toBe(true);
    expect(bodyCarries(sent[0]!, GROK_ID)).toBe(true);
  });

  test("blanket policy still strips all reasoning ciphertext and native compaction after a successful recovery", async () => {
    const OPENAI_REJECTION = JSON.stringify({
      error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: "The encrypted content could not be verified." },
    });
    respond = entry => {
      if (bodyCarries(entry, FOREIGN_BLOB)) return new Response(OPENAI_REJECTION, { status: 400, headers: { "content-type": "application/json" } });
      return routedSuccess("blanket summary fixture");
    };
    const cfg = config();
    const opaque = { type: "compaction", encrypted_content: OPAQUE_COMPACTION_BLOB };
    const first = await compact(history([opaque]), cfg);
    expect(first.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(bodyCarries(sent[0]!, FOREIGN_BLOB)).toBe(true);
    expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(false);
    expect(bodyCarries(sent[1]!, FOREIGN_ID)).toBe(false);

    const second = await compact(history([grokReasoning(), opaque]), cfg);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(3);
    const retried = sent[2]!;
    expect(bodyCarries(retried, FOREIGN_BLOB)).toBe(false);
    expect(bodyCarries(retried, GROK_BLOB)).toBe(false);
    expect(bodyCarries(retried, GROK_ID)).toBe(false);
    expect(JSON.stringify(retried.body)).toContain(OPAQUE_COMPACTION_NOTE);
  });

  test("memo-specific no-readable-input error does not count the synthetic routed prompt", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("must not be sent");
    const cfg = config();
    const rejectedOnly = [{
      type: "reasoning",
      id: FOREIGN_ID,
      summary: [],
      encrypted_content: FOREIGN_BLOB,
    }];
    const first = await compact(rejectedOnly, cfg);
    expect(first.status).toBe(400);
    expect(sent).toHaveLength(1);

    const second = await compact(rejectedOnly, cfg);
    expect(sent).toHaveLength(1);
    expect(second.status).toBe(400);
    const body = await second.json() as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("context_length_exceeded");
    expect(body.error?.message).toContain("Resume this conversation on the original provider or start from a readable summary.");
  });

  test("no-readable-input error is memo-specific: the same input without a memo still reaches upstream", async () => {
    respond = () => decryptRejection(true);
    const cfg = config();
    const rejectedOnly = [{
      type: "reasoning",
      id: FOREIGN_ID,
      summary: [],
      encrypted_content: FOREIGN_BLOB,
    }];
    const first = await compact(rejectedOnly, cfg);
    expect(first.status).toBe(400);
    expect(sent).toHaveLength(1);
    const body = await first.json() as { error?: { code?: string } };
    expect(body.error?.code).not.toBe("context_length_exceeded");
  });

  test("native gateway memo-specific no-readable-input error returns before a second send", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : nativeSuccess();
    const cfg = config("gw", { supportsNativeCompactEndpoint: true });
    const rejectedOnly = [{
      type: "reasoning",
      id: FOREIGN_ID,
      summary: [],
      encrypted_content: FOREIGN_BLOB,
    }];
    const first = await compact(rejectedOnly, cfg, { model: "gw/grok-4.7" });
    expect(first.status).toBe(400);
    expect(sent).toHaveLength(1);
    const second = await compact(rejectedOnly, cfg, { model: "gw/grok-4.7" });
    expect(sent).toHaveLength(1);
    expect(second.status).toBe(400);
    const body = await second.json() as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("context_length_exceeded");
    expect(body.error?.message).toContain("Resume this conversation on the original provider or start from a readable summary.");
  });

  test("opaque-only history after memo removal returns the typed error instead of sending a note", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("must not be sent");
    const cfg = config();
    const opaqueOnly = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      { type: "compaction", encrypted_content: OPAQUE_COMPACTION_BLOB },
    ];
    expect((await compact(opaqueOnly, cfg)).status).toBe(400);
    expect(sent).toHaveLength(1);
    const second = await compact(opaqueOnly, cfg);
    expect(sent).toHaveLength(1);
    expect(second.status).toBe(400);
    const body = await second.json() as { error?: { code?: string } };
    expect(body.error?.code).toBe("context_length_exceeded");
  });

  test("plaintext reasoning that compaction blanks does not count as readable continuation", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("must not be sent");
    const cfg = config();
    const blankedOnly = [{
      type: "reasoning",
      id: FOREIGN_ID,
      summary: [],
      content: [{ type: "reasoning_text", text: "raw reasoning fixture that is blanked" }],
      encrypted_content: FOREIGN_BLOB,
    }];
    expect((await compact(blankedOnly, cfg)).status).toBe(400);
    expect(sent).toHaveLength(1);
    const second = await compact(blankedOnly, cfg);
    expect(sent).toHaveLength(1);
    expect(second.status).toBe(400);
    expect(((await second.json()) as { error?: { code?: string } }).error?.code).toBe("context_length_exceeded");
  });

  test("blanket memo also refuses a compact request with no readable continuation left", async () => {
    const OPENAI_REJECTION = JSON.stringify({
      error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: "The encrypted content could not be verified." },
    });
    respond = entry => bodyCarries(entry, FOREIGN_BLOB)
      ? new Response(OPENAI_REJECTION, { status: 400, headers: { "content-type": "application/json" } })
      : routedSuccess("blanket recovery summary fixture");
    const cfg = config();
    const rejectedOnly = [{
      type: "reasoning",
      id: FOREIGN_ID,
      summary: [],
      encrypted_content: FOREIGN_BLOB,
    }];
    expect((await compact(rejectedOnly, cfg)).status).toBe(200);
    expect(sent).toHaveLength(2);
    const second = await compact(rejectedOnly, cfg);
    expect(sent).toHaveLength(2);
    expect(second.status).toBe(400);
    expect(((await second.json()) as { error?: { code?: string } }).error?.code).toBe("context_length_exceeded");
  });

  test("a non-xAI rejection records no selective compact memo", async () => {
    const OPENAI_REJECTION = JSON.stringify({
      error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: "The encrypted content could not be verified." },
    });
    respond = entry => bodyCarries(entry, FOREIGN_BLOB)
      ? new Response(OPENAI_REJECTION, { status: 400, headers: { "content-type": "application/json", "x-should-retry": "false" } })
      : routedSuccess("must not be sent");
    const cfg = config();
    expect((await compact(history(), cfg)).status).toBe(400);
    expect((await compact(history(), cfg)).status).toBe(400);
    expect(sent).toHaveLength(2);
    expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(true);
    expect(bodyCarries(sent[1]!, FOREIGN_ID)).toBe(true);
  });

  test("a preserved readable reasoning summary counts as surviving history", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("summary-only continuation fixture");
    const cfg = config();
    const summaryOnly = [{
      type: "reasoning",
      id: FOREIGN_ID,
      summary: [{ type: "summary_text", text: "foreign plan summary fixture" }],
      encrypted_content: FOREIGN_BLOB,
    }];
    const first = await compact(summaryOnly, cfg);
    expect(first.status).toBe(400);
    const second = await compact(summaryOnly, cfg);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(false);
    expect(JSON.stringify(sent[1]!.body)).toContain("foreign plan summary fixture");
  });

  test("nonmatching refusal wordings record nothing", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB)
      ? new Response(NONMATCHING_ERROR, { status: 400, headers: { "content-type": "application/json" } })
      : routedSuccess("must not be reached");
    const cfg = config();
    const first = await compact(history(), cfg);
    expect(first.status).toBe(400);
    const second = await compact(history(), cfg);
    expect(second.status).toBe(400);
    expect(sent).toHaveLength(2);
    expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(true);
    expect(bodyCarries(sent[1]!, FOREIGN_ID)).toBe(true);
  });

  test("expired memo does not strip the next submission", async () => {
    let clock = 1_000;
    clearReasoningReplayCacheForTests(() => clock);
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("must not be reached");
    const cfg = config();
    expect((await compact(history(), cfg)).status).toBe(400);
    clock += 5 * 60 * 1000 + 1;
    expect((await compact(history(), cfg)).status).toBe(400);
    expect(sent).toHaveLength(2);
    expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(true);
  });

  test("no thread scope records nothing", async () => {
    for (const veto of [true, false]) {
      clearReasoningReplayCacheForTests();
      sent = [];
      respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(veto) : routedSuccess("must not be reached");
      const cfg = config();
      const headersOnly = { "content-type": "application/json" };
      const make = () => new Request("http://localhost/v1/responses/compact", {
        method: "POST",
        headers: headersOnly,
        body: JSON.stringify({ model: "xai/grok-4.7", input: history() }),
      });
      const first = await handleResponsesCompact(make(), cfg, { model: "", provider: "" });
      expect(first.status).toBe(400);
      expect(sent).toHaveLength(1);
      const second = await handleResponsesCompact(make(), cfg, { model: "", provider: "" });
      expect(second.status).toBe(400);
      expect(sent).toHaveLength(2);
      expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(true);
    }
  });

  test("refusal does not carry over to another thread, provider, or account", async () => {
    for (const variation of ["thread", "provider", "account"] as const) {
      clearReasoningReplayCacheForTests();
      sent = [];
      respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("must not be reached");
      const cfg = config("xai");
      const first = await compact(history(), cfg, { model: "xai/grok-4.7" });
      expect(first.status).toBe(400);
      let secondConfig = cfg;
      if (variation === "account") cfg.providers.xai!.apiKey = "synthetic-xai-key-b";
      if (variation === "provider") secondConfig = config("xai-other");
      const second = await compact(history(), secondConfig, {
        thread: variation === "thread" ? `${THREAD}-other` : THREAD,
        model: variation === "provider" ? "xai-other/grok-4.7" : "xai/grok-4.7",
      });
      expect(second.status).toBe(400);
      expect(sent).toHaveLength(2);
      expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(true);
    }
  });

  test("truncated and aborted refusal observations do not record a memo", async () => {
    const cfg = config();
    const scoped = parseRequest({ model: "xai/grok-4.7", input: history() });
    scoped._reasoningReplayScope = { clientThreadId: THREAD, clientPrincipalId: undefined };
    bindRouteReasoningReplayScope({
      parsed: scoped,
      providerName: "xai",
      provider: cfg.providers.xai!,
      adapterName: "openai-responses",
    });
    const scope = scoped._reasoningReplayScope;
    expect(scope).toBeDefined();
    const outboundBody = JSON.stringify({ input: history() });
    const oversized = new Response(" ".repeat(70_000) + XAI_DECRYPT_ERROR, { status: 400 });
    await expect(rememberVetoedReasoningCiphertextRejection({
      response: oversized,
      outboundBody,
      parsed: scoped,
      signal: new AbortController().signal,
    })).resolves.toBe(false);
    expect(getReasoningReplayOpaqueBlobRejection(scope)).toBeUndefined();

    const aborted = new AbortController();
    aborted.abort(new DOMException("fixture abort", "AbortError"));
    const live = new Response(XAI_DECRYPT_ERROR, { status: 400 });
    await expect(rememberVetoedReasoningCiphertextRejection({
      response: live,
      outboundBody,
      parsed: scoped,
      signal: aborted.signal,
    })).resolves.toBe(false);
    expect(getReasoningReplayOpaqueBlobRejection(scope)).toBeUndefined();

    const duringRead = new AbortController();
    const streaming = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
    }), { status: 400 });
    const pending = rememberVetoedReasoningCiphertextRejection({
      response: streaming,
      outboundBody,
      parsed: scoped,
      signal: duringRead.signal,
    });
    duringRead.abort(new DOMException("fixture mid-read abort", "AbortError"));
    await expect(pending).resolves.toBe(false);
    expect(getReasoningReplayOpaqueBlobRejection(scope)).toBeUndefined();

    // The exact refusal with a live scope and complete body still records.
    await expect(rememberVetoedReasoningCiphertextRejection({
      response: new Response(XAI_DECRYPT_ERROR, { status: 400 }),
      outboundBody,
      parsed: scoped,
      signal: new AbortController().signal,
    })).resolves.toBe(true);
    expect(getReasoningReplayOpaqueBlobRejection(scope)).toEqual({
      mode: "selective",
      fingerprints: new Set([reasoningCiphertextFingerprint(FOREIGN_BLOB)]),
    });
  });

  test("a pre-seeded selective memo for another blob does not trigger the no-readable error", async () => {
    respond = () => routedSuccess("unrelated memo fixture");
    const cfg = config();
    const seed = parseRequest({ model: "xai/grok-4.7", input: history() });
    seed._reasoningReplayScope = { clientThreadId: THREAD };
    bindRouteReasoningReplayScope({
      parsed: seed,
      providerName: "xai",
      provider: cfg.providers.xai!,
      adapterName: "openai-responses",
    });
    rememberReasoningReplayOpaqueBlobRejection(seed._reasoningReplayScope, new Set([reasoningCiphertextFingerprint("unrelated-blob")]));
    const rejectedOnly = [{
      type: "reasoning",
      id: FOREIGN_ID,
      summary: [],
      encrypted_content: FOREIGN_BLOB,
    }];
    const response = await compact(rejectedOnly, cfg);
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(bodyCarries(sent[0]!, FOREIGN_BLOB)).toBe(true);
  });

  for (const mode of ["native", "routed"] as const) {
    test(`${mode} compact keeps an unrelated surviving reasoning ciphertext as readable continuation`, async () => {
      let calls = 0;
      const providerName = mode === "native" ? "gw" : "xai";
      const cfg = mode === "native"
        ? config(providerName, { supportsNativeCompactEndpoint: true })
        : config(providerName);
      respond = () => (++calls === 1
        ? decryptRejection(true)
        : mode === "native" ? nativeSuccess() : routedSuccess("surviving ciphertext continuation fixture"));
      const model = `${providerName}/grok-4.7`;
      const rejectedOnly = [{ type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB }];
      expect((await compact(rejectedOnly, cfg, { model })).status).toBe(400);
      expect(sent).toHaveLength(1);

      const surviving = { type: "reasoning", id: GROK_ID, summary: [], encrypted_content: GROK_BLOB };
      const second = await compact([...rejectedOnly, surviving], cfg, { model });
      expect(second.status).toBe(200);
      expect(sent).toHaveLength(2);
      const retried = sent[1]!;
      expect(bodyCarries(retried, FOREIGN_BLOB)).toBe(false);
      expect(bodyCarries(retried, FOREIGN_ID)).toBe(false);
      expect(bodyCarries(retried, GROK_BLOB)).toBe(true);
    });
  }

  test("routed compact respects plaintext send policy before counting surviving reasoning ciphertext", async () => {
    respond = entry => bodyCarries(entry, FOREIGN_BLOB) ? decryptRejection(true) : routedSuccess("must not be sent");
    const cfg = config("xai");
    const rejectedOnly = [{ type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB }];
    expect((await compact(rejectedOnly, cfg)).status).toBe(400);
    expect(sent).toHaveLength(1);
    Object.assign(cfg.providers.xai!, {
      preserveResponsesReasoningContent: true,
      requiresAdjacentResponsesToolResults: true,
    });

    const surviving = { type: "reasoning", id: GROK_ID, summary: [], encrypted_content: GROK_BLOB };
    const second = await compact([...rejectedOnly, surviving], cfg);
    expect(sent).toHaveLength(1);
    expect(second.status).toBe(400);
    const body = await second.json() as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("context_length_exceeded");
    expect(body.error?.message).toContain("Resume this conversation on the original provider or start from a readable summary.");
  });

  for (const mode of ["native", "routed"] as const) {
    test(`${mode} compact does not count reasoning items dropped by provider send policy`, async () => {
      let calls = 0;
      const providerName = mode === "native" ? "gw" : "xai";
      const cfg = mode === "native"
        ? config(providerName, { supportsNativeCompactEndpoint: true })
        : config(providerName);
      respond = () => (++calls === 1
        ? decryptRejection(true)
        : mode === "native" ? nativeSuccess() : routedSuccess("must not be sent"));
      const model = `${providerName}/grok-4.7`;
      const rejectedOnly = [{ type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB }];
      expect((await compact(rejectedOnly, cfg, { model })).status).toBe(400);
      expect(sent).toHaveLength(1);
      cfg.providers[providerName]!.dropResponsesReasoningItems = true;

      const surviving = { type: "reasoning", id: GROK_ID, summary: [], encrypted_content: GROK_BLOB };
      const second = await compact([...rejectedOnly, surviving], cfg, { model });
      expect(sent).toHaveLength(1);
      expect(second.status).toBe(400);
      expect(((await second.json()) as { error?: { code?: string } }).error?.code).toBe("context_length_exceeded");
    });
  }

  for (const variant of [
    { label: "native-trigger", overrides: { supportsNativeCompactionTrigger: true } },
    { label: "routed-rewrite", overrides: {} },
  ] as const) {
    test(`ordinary /v1/responses compaction_trigger is not refused as compact no-readable (${variant.label})`, async () => {
      let calls = 0;
      respond = () => (++calls === 1 ? decryptRejection(true) : routedSuccess("ordinary trigger continuation fixture"));
      const cfg = config("xai", variant.overrides);
      const input = [
        { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
        { type: "compaction_trigger" },
      ];
      const first = await responseTurn(responsesRequest(input), cfg);
      expect(first.status).toBe(400);
      expect(sent).toHaveLength(1);

      const second = await responseTurn(responsesRequest(input), cfg);
      expect(second.status).toBe(200);
      expect(sent).toHaveLength(2);
      expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(false);
      expect(bodyCarries(sent[1]!, FOREIGN_ID)).toBe(false);
    });
  }

  test("ordinary /v1/responses compaction_trigger without x-should-retry keeps existing auto-recovery", async () => {
    let calls = 0;
    respond = entry => {
      calls++;
      if (calls === 1) return decryptRejection(false);
      return bodyCarries(entry, FOREIGN_BLOB)
        ? decryptRejection(false)
        : routedSuccess("ordinary trigger recovery fixture");
    };
    const cfg = config("xai");
    const input = [
      { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
      { type: "compaction_trigger" },
    ];
    const first = await responseTurn(responsesRequest(input), cfg);
    expect(first.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(bodyCarries(sent[1]!, FOREIGN_BLOB)).toBe(false);

    const second = await responseTurn(responsesRequest(input), cfg);
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(3);
    expect(bodyCarries(sent[2]!, FOREIGN_BLOB)).toBe(false);
  });

  test("canonical non-xAI routed compact still refuses no-readable history after blanket memo", async () => {
    const cfg = canonicalPoolConfig();
    saveCodexAccountCredential("pool-a", {
      accessToken: "pool-a-access-token",
      refreshToken: "pool-a-refresh-token",
      expiresAt: Date.now() + 300_000,
      chatgptAccountId: "pool_acc_a",
    });
    installCompactionHttpMock(cfg, globalThis.fetch);
    const OPENAI_BLOB_ERROR = JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "invalid_encrypted_content",
        message: "The encrypted content could not be verified.",
      },
    });
    let phase = 0;
    respond = () => {
      phase++;
      if (phase === 1) {
        return new Response(OPENAI_BLOB_ERROR, { status: 400, headers: { "content-type": "application/json" } });
      }
      const event = (type: string, payload: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
      return new Response([
        event("response.created", { response: { id: `resp_${phase}`, status: "in_progress", output: [] } }),
        event("response.completed", {
          response: {
            id: `resp_${phase}`,
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "fixture done", annotations: [] }] }],
          },
        }),
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    };
    const headers = {
      "content-type": "application/json",
      "x-codex-parent-thread-id": THREAD,
      "thread-id": THREAD,
      session_id: THREAD,
    };
    const foreign = { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB };
    const normal = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "openai/gpt-5.5",
        stream: true,
        store: false,
        input: [foreign, { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    }), cfg, { model: "", provider: "" });
    await normal.clone().text();
    expect(normal.status).toBe(200);
    expect(sent).toHaveLength(2);

    const compactResponse = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "openai/gpt-5.5",
        stream: true,
        store: false,
        input: [foreign, { type: "compaction_trigger" }],
      }),
    }), cfg, { model: "", provider: "" }, { compactionRecoveryKind: "compaction-v1" });
    const compactText = await compactResponse.clone().text();
    expect(compactResponse.status).toBe(400);
    expect(compactText).toContain("context_length_exceeded");
    expect(compactText).toContain("Resume this conversation on the original provider or start from a readable summary.");
    expect(sent).toHaveLength(2);
  });

  for (const mode of ["native", "routed"] as const) {
    test(`${mode} compact strips every ambiguous matching blob but keeps readable summaries, tool pairs and opaque compaction`, async () => {
      let calls = 0;
      const providerName = mode === "native" ? "gw" : "xai";
      const cfg = mode === "native"
        ? config(providerName, { supportsNativeCompactEndpoint: true, decodesNativeCompactionBlobs: true })
        : config(providerName, { decodesNativeCompactionBlobs: true });
      respond = () => (++calls === 1
        ? decryptRejection(true)
        : mode === "native" ? nativeSuccess() : routedSuccess("ambiguous mixed blob fixture"));
      const model = `${providerName}/grok-4.7`;
      const opaque = { type: "compaction", encrypted_content: OPAQUE_COMPACTION_BLOB };
      const input = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "start fixture" }] },
        {
          type: "reasoning",
          id: FOREIGN_ID,
          summary: [{ type: "summary_text", text: "foreign plan summary fixture" }],
          encrypted_content: FOREIGN_BLOB,
        },
        grokReasoning(),
        opaque,
        { type: "function_call", call_id: "call_pair_9893", name: "lookup_fixture", arguments: "{}" },
        { type: "function_call_output", call_id: "call_pair_9893", output: "recorded result fixture" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "end fixture" }] },
      ];
      expect((await compact(input, cfg, { model })).status).toBe(400);
      const second = await compact(input, cfg, { model });
      expect(second.status).toBe(200);
      expect(sent).toHaveLength(2);
      const retried = sent[1]!;
      for (const needle of [FOREIGN_BLOB, FOREIGN_ID, GROK_BLOB, GROK_ID]) {
        expect(bodyCarries(retried, needle)).toBe(false);
      }
      const serialized = JSON.stringify(retried.body);
      expect(serialized).toContain("foreign plan summary fixture");
      expect(serialized).toContain("grok plan summary fixture");
      expect(serialized).toContain("recorded result fixture");
      expect(JSON.stringify(retried.body.input)).toContain(JSON.stringify(opaque));
    });

    test(`${mode} compact refuses when ambiguous matching blobs leave no readable continuation`, async () => {
      let calls = 0;
      const providerName = mode === "native" ? "gw" : "xai";
      const cfg = mode === "native"
        ? config(providerName, { supportsNativeCompactEndpoint: true })
        : config(providerName);
      respond = () => (++calls === 1
        ? decryptRejection(true)
        : mode === "native" ? nativeSuccess() : routedSuccess("must not be sent"));
      const model = `${providerName}/grok-4.7`;
      const input = [
        { type: "reasoning", id: FOREIGN_ID, summary: [], encrypted_content: FOREIGN_BLOB },
        { type: "reasoning", id: GROK_ID, summary: [], encrypted_content: GROK_BLOB },
      ];
      expect((await compact(input, cfg, { model })).status).toBe(400);
      expect(sent).toHaveLength(1);
      const second = await compact(input, cfg, { model });
      expect(sent).toHaveLength(1);
      expect(second.status).toBe(400);
      const body = await second.json() as { error?: { code?: string; message?: string } };
      expect(body.error?.code).toBe("context_length_exceeded");
      expect(body.error?.message).toContain("Resume this conversation on the original provider or start from a readable summary.");
    });
  }
});
