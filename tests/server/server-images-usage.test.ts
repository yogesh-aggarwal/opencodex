import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { startServer } from "../../src/server";
import { extractImageResponseUsage } from "../../src/server/image-usage";
import {
  getUsageSummaryCacheEntry,
  resetUsageSummaryCacheForTests,
  setUsageSummaryCacheEntry,
} from "../../src/server/management/usage-summary-cache";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { managementFetch } from "../helpers/management-auth";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SERVER_BUDGET_MS);

const previousHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;
const DIRECT_CHATGPT_TOKEN = fakeChatGptJwt({ chatgpt_account_id: "acct-images-usage" });
let testDir = "";
let isolatedCodexHome: IsolatedCodexHome | null = null;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "ocx-server-images-usage-"));
  process.env.OPENCODEX_HOME = testDir;
  isolatedCodexHome = installIsolatedCodexHome("ocx-server-images-usage-codex-");
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  resetUsageSummaryCacheForTests();
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  resetUsageSummaryCacheForTests();
  globalThis.fetch = originalFetch;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  if (testDir && existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  testDir = "";
});

function forwardConfig(): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "direct",
      },
    },
  } as OcxConfig;
}

interface UpstreamReply {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
}

function installUpstream(reply: UpstreamReply, paths: string[] = []) {
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      paths.push(new URL(req.url).pathname);
      await req.arrayBuffer();
      return new Response(reply.body === undefined ? null : reply.body, {
        status: reply.status ?? 200,
        headers: reply.headers ?? { "content-type": "application/json" },
      });
    },
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    let path: string | undefined;
    if (url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api/codex")) {
      path = url.pathname.slice("/backend-api/codex".length);
    } else if (url.hostname === "api.openai.com" && url.pathname.startsWith("/v1")) {
      path = url.pathname;
    }
    if (path) return originalFetch(new URL(`${path}${url.search}`, upstream.url), init);
    return originalFetch(input, init);
  }) as typeof fetch;
  return upstream;
}

function persistedRows(): Array<Record<string, unknown>> {
  const path = join(testDir, "usage.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function sendImage(
  server: { url: URL },
  endpoint: "generations" | "edits",
): Promise<Response> {
  return fetch(new URL(`/v1/images/${endpoint}`, server.url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
      "chatgpt-account-id": "acct-images-usage",
    },
    body: JSON.stringify(endpoint === "generations"
      ? { prompt: "a train", model: "gpt-image-2", size: "auto" }
      : {
          prompt: "make it blue",
          model: "gpt-image-2",
          images: [{ image_url: "data:image/png;base64,aGk=" }],
        }),
  });
}

test("generation and edit relays capture reported usage once and preserve response bytes and headers", async () => {
  saveConfig(forwardConfig());
  for (const endpoint of ["generations", "edits"] as const) {
    const raw = new TextEncoder().encode(
      `{\n  "created": 1,\n  "data": [{"b64_json": "aGVsbG8="}],\n  "usage": {"total_tokens": 12, "input_tokens": 5, "output_tokens": 7, "input_tokens_details": {"text_tokens": 2, "image_tokens": 3}, "output_tokens_details": {"image_tokens": 7}}\n}`,
    );
    const paths: string[] = [];
    const upstream = installUpstream({
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-codex-imagegen-request-id": "img-req-123",
      },
      body: raw,
    }, paths);
    const server = startServer(0);
    try {
      const response = await sendImage(server, endpoint);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(response.headers.get("x-codex-imagegen-request-id")).toBe("img-req-123");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(raw);
      expect(paths).toEqual([`/images/${endpoint}`]);

      const rows = persistedRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        model: "gpt-image-2",
        status: 200,
        usageStatus: "reported",
        totalTokens: 12,
        usage: { inputTokens: 5, outputTokens: 7 },
      });
      expect(rows[0]?.usage).not.toHaveProperty("cachedInputTokens");
      expect(rows[0]?.usage).not.toHaveProperty("reasoningOutputTokens");

      const usage = await managementFetch(new URL("/api/usage?range=all", server.url)).then(res => res.json()) as {
        summary: { requests: number; totalTokens: number; tokenCoverage?: { measured: number; total: number }; unmeteredRequests: number; unpricedRequests: number };
        days: Array<{ requests: number; totalTokens: number; tokenCoverage?: { measured: number; total: number }; models: Array<{ model: string; totalTokens: number; tokenCoverage?: { measured: number; total: number } }> }>;
        models: Array<{ totalTokens: number; tokenCoverage?: { measured: number; total: number } }>;
        providers: Array<{ totalTokens: number; tokenCoverage?: { measured: number; total: number } }>;
      };
      expect(usage.summary).toMatchObject({
        requests: 1,
        totalTokens: 12,
        tokenCoverage: { measured: 1, total: 1 },
        unmeteredRequests: 0,
      });
      const day = usage.days.find(row => row.requests === 1)!;
      expect(day).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
      expect(day.models[0]).toMatchObject({
        model: "gpt-image-2",
        totalTokens: 12,
        tokenCoverage: { measured: 1, total: 1 },
      });
      expect(usage.models[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
      expect(usage.providers[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
    rmSync(join(testDir, "usage.jsonl"), { force: true });
    rmSync(join(testDir, "admin-api-token"), { force: true });
  }
});

test("total-only and explicit-zero usage are persisted measured without inventing splits or prices", async () => {
  saveConfig(forwardConfig());
  for (const { body, expectedTotal, expectedUnpriced } of [
    { body: `{"created":1,"data":[],"usage":{"total_tokens":12}}`, expectedTotal: 12, expectedUnpriced: 1 },
    { body: `{"created":1,"data":[],"usage":{"total_tokens":0}}`, expectedTotal: 0, expectedUnpriced: 1 },
    { body: `{"created":1,"data":[],"usage":{"input_tokens":0,"output_tokens":0}}`, expectedTotal: 0, expectedUnpriced: 1 },
  ]) {
    const upstream = installUpstream({ status: 200, headers: { "content-type": "application/json" }, body });
    const server = startServer(0);
    try {
      const response = await sendImage(server, "generations");
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(body);
      const rows = persistedRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        model: "gpt-image-2",
        status: 200,
        usageStatus: "reported",
        ...(expectedTotal !== undefined ? { totalTokens: expectedTotal } : {}),
      });
      if (expectedTotal > 0 || body.includes("total_tokens")) expect(rows[0]?.usage).toBeUndefined();
      const usage = await managementFetch(new URL("/api/usage?range=all", server.url)).then(res => res.json()) as {
        summary: { totalTokens: number; inputTokens: number; outputTokens: number; tokenCoverage?: { measured: number; total: number }; unmeteredRequests: number; unpricedRequests: number };
        days: Array<{ totalTokens: number; tokenCoverage?: { measured: number; total: number }; models: Array<{ totalTokens: number; tokenCoverage?: { measured: number; total: number } }> }>;
        models: Array<{ totalTokens: number; tokenCoverage?: { measured: number; total: number } }>;
        providers: Array<{ totalTokens: number; tokenCoverage?: { measured: number; total: number } }>;
      };
      expect(usage.summary).toMatchObject({
        totalTokens: expectedTotal,
        inputTokens: 0,
        outputTokens: 0,
        tokenCoverage: { measured: 1, total: 1 },
        unmeteredRequests: 0,
        unpricedRequests: expectedUnpriced,
      });
      expect(usage.days.find(day => day.tokenCoverage?.total === 1)).toMatchObject({
        totalTokens: expectedTotal,
        tokenCoverage: { measured: 1, total: 1 },
      });
      const dayModel = usage.days.flatMap(day => day.models).find(model => model.tokenCoverage?.total === 1)!;
      expect(dayModel).toMatchObject({
        totalTokens: expectedTotal,
        tokenCoverage: { measured: 1, total: 1 },
      });
      expect(usage.models[0]).toMatchObject({ totalTokens: expectedTotal, tokenCoverage: { measured: 1, total: 1 } });
      expect(usage.providers[0]).toMatchObject({ totalTokens: expectedTotal, tokenCoverage: { measured: 1, total: 1 } });
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
    rmSync(join(testDir, "usage.jsonl"), { force: true });
    rmSync(join(testDir, "admin-api-token"), { force: true });
  }
});

test("chat-style prompt/completion usage and supported details are captured once without double counting", async () => {
  saveConfig(forwardConfig());
  const body = `{"created":1,"data":[{"b64_json":"aGVsbG8="}],"usage":{"prompt_tokens":4,"completion_tokens":6,"total_tokens":10,"prompt_tokens_details":{"cached_tokens":2,"cache_write_tokens":1},"completion_tokens_details":{"reasoning_tokens":1},"input_tokens_details":{"text_tokens":4},"output_tokens_details":{"image_tokens":6}}}`;
  const upstream = installUpstream({ status: 200, headers: { "content-type": "application/json" }, body });
  const server = startServer(0);
  try {
    const response = await sendImage(server, "generations");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
    const rows = persistedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      model: "gpt-image-2",
      status: 200,
      usageStatus: "reported",
      totalTokens: 10,
      usage: {
        inputTokens: 4,
        outputTokens: 6,
        totalTokens: 10,
        cachedInputTokens: 2,
        cacheReadInputTokens: 2,
        cacheCreationInputTokens: 1,
        reasoningOutputTokens: 1,
      },
    });
    const usage = await managementFetch(new URL("/api/usage?range=all", server.url)).then(res => res.json()) as {
      summary: Record<string, unknown>;
      models: Array<{ totalTokens: number; tokenCoverage?: { measured: number; total: number } }>;
      providers: Array<{ totalTokens: number; tokenCoverage?: { measured: number; total: number } }>;
    };
    expect(usage.summary).toMatchObject({
      requests: 1,
      totalTokens: 10,
      inputTokens: 4,
      outputTokens: 6,
      cachedInputTokens: 2,
      cacheReadInputTokens: 2,
      cacheCreationInputTokens: 1,
      reasoningOutputTokens: 1,
      tokenCoverage: { measured: 1, total: 1 },
      unmeteredRequests: 0,
      unpricedRequests: 1,
    });
    expect(usage.models[0]).toMatchObject({ totalTokens: 10, tokenCoverage: { measured: 1, total: 1 } });
    expect(usage.providers[0]).toMatchObject({ totalTokens: 10, tokenCoverage: { measured: 1, total: 1 } });
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("missing usage, malformed JSON, invalid counters, and 204 relay unchanged and log once", async () => {
  saveConfig(forwardConfig());
  const cases = [
    {
      name: "missing usage",
      reply: { status: 200, headers: { "content-type": "application/json" }, body: `{"created":1,"data":[{"b64_json":"aGVsbG8="}]}` },
      expectedStatus: 200,
      expectedReported: false,
      expectedTotal: undefined,
    },
    {
      name: "malformed JSON",
      reply: { status: 200, headers: { "content-type": "application/json" }, body: `{"created":1,"data":[{"b64_json":"aGVsbG8="}],"usage":{"total_tokens":12}` },
      expectedStatus: 200,
      expectedReported: false,
      expectedTotal: undefined,
    },
    {
      name: "negative total",
      reply: { status: 200, headers: { "content-type": "application/json" }, body: `{"created":1,"data":[],"usage":{"total_tokens":-1}}` },
      expectedStatus: 200,
      expectedReported: false,
      expectedTotal: undefined,
    },
    {
      name: "fractional input",
      reply: { status: 200, headers: { "content-type": "application/json" }, body: `{"created":1,"data":[],"usage":{"input_tokens":1.5,"output_tokens":2}}` },
      expectedStatus: 200,
      expectedReported: false,
      expectedTotal: undefined,
    },
    {
      name: "unsafe total",
      reply: { status: 200, headers: { "content-type": "application/json" }, body: `{"created":1,"data":[],"usage":{"total_tokens":9007199254740992}}` },
      expectedStatus: 200,
      expectedReported: false,
      expectedTotal: undefined,
    },
    {
      name: "invalid total with valid split",
      reply: { status: 200, headers: { "content-type": "application/json" }, body: `{"created":1,"data":[],"usage":{"total_tokens":"12","input_tokens":5,"output_tokens":7}}` },
      expectedStatus: 200,
      expectedReported: false,
      expectedTotal: undefined,
    },
    {
      name: "204 null body",
      reply: { status: 204, headers: { "x-codex-imagegen-request-id": "img-req-204" }, body: null },
      expectedStatus: 204,
      expectedReported: false,
      expectedTotal: undefined,
    },
  ] as const;

  for (const item of cases) {
    const upstream = installUpstream(item.reply);
    const server = startServer(0);
    try {
      const response = await sendImage(server, "generations");
      expect(response.status).toBe(item.expectedStatus);
      if (item.expectedStatus === 204) {
        expect(response.body).toBeNull();
        expect(response.headers.get("x-codex-imagegen-request-id")).toBe("img-req-204");
      } else {
        expect(await response.text()).toBe(item.reply.body);
      }
      const rows = persistedRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        model: "gpt-image-2",
        status: item.expectedStatus,
        usageStatus: item.expectedReported ? "reported" : "unreported",
      });
      if (item.expectedTotal === undefined) expect(rows[0]).not.toHaveProperty("totalTokens");
      else expect(rows[0]?.totalTokens).toBe(item.expectedTotal);
      expect(rows[0]?.usage).toBeUndefined();
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
    rmSync(join(testDir, "usage.jsonl"), { force: true });
    rmSync(join(testDir, "admin-api-token"), { force: true });
  }
});

test("response usage scanner ignores nested usage, preserves last duplicate, and rejects malformed or oversized usage", () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  expect(extractImageResponseUsage(encode(`{"created":1,"data":[{"b64_json":"x","usage":{"total_tokens":99}}],"usage":{"total_tokens":12}}`)))
    .toEqual({ totalTokens: 12 });
  expect(extractImageResponseUsage(encode(`{"usage":{"total_tokens":1},"usage":{"total_tokens":2}}`)))
    .toEqual({ totalTokens: 2 });
  expect(extractImageResponseUsage(encode(`{"usage":{"input_tokens":0,"output_tokens":0}}`)))
    .toEqual({ usage: { inputTokens: 0, outputTokens: 0 }, totalTokens: 0 });
  expect(extractImageResponseUsage(encode(`{"data":[],"usage":{"total_tokens":12,"input_tokens_details":{"image_tokens":12}}}`)))
    .toEqual({ totalTokens: 12 });
  expect(extractImageResponseUsage(encode(`{"d\\u0061ta":[],"us\\u0061ge":{"total_tokens":4}}`)))
    .toEqual({ totalTokens: 4 });
  expect(extractImageResponseUsage(encode(`{"usage":{"total_tokens":12}} trailing`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"usage":{"total_tokens":12},"broken"}`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"usage":[]}`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"usage":{}}`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"usage":{"total_tokens":NaN}}`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"usage":{"total_tokens":12,"padding":"${"x".repeat(70 * 1024)}"}}`))).toBeUndefined();
});

test("response usage scanner validates escapes, rejects overflow, and reads prompt/completion with supported details", () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  expect(extractImageResponseUsage(encode(`{"data":[{"b64_json":"\\q"}],"usage":{"total_tokens":12}}`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"data":[{"b64_json":"\\uZZZZ"}],"usage":{"total_tokens":12}}`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"data":[{"b64_json":"a\\"b"}],"usage":{"total_tokens":12}}`))).toEqual({ totalTokens: 12 });
  expect(extractImageResponseUsage(encode(`{"usage":{"input_tokens":9007199254740991,"output_tokens":1}}`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"usage":{"input_tokens":9007199254740991,"output_tokens":1,"total_tokens":12}}`))).toBeUndefined();
  expect(extractImageResponseUsage(encode(`{"usage":{"input_tokens":5,"total_tokens":12}}`))).toEqual({ totalTokens: 12 });
  expect(extractImageResponseUsage(encode(`{"usage":{"prompt_tokens":2,"completion_tokens":3}}`)))
    .toEqual({ usage: { inputTokens: 2, outputTokens: 3 }, totalTokens: 5 });
  expect(extractImageResponseUsage(encode(`{"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}`)))
    .toEqual({ usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, totalTokens: 5 });
  expect(extractImageResponseUsage(encode(`{"usage":{"input_tokens":-1,"prompt_tokens":2,"completion_tokens":3}}`)))
    .toEqual({ usage: { inputTokens: 2, outputTokens: 3 }, totalTokens: 5 });
  expect(extractImageResponseUsage(encode(`{"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15,"input_tokens_details":{"cached_tokens":4,"cache_write_tokens":1,"cache_write_1h_tokens":2,"text_tokens":9},"output_tokens_details":{"reasoning_tokens":2,"image_tokens":5}}}`)))
    .toEqual({
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cachedInputTokens: 4,
        cacheReadInputTokens: 4,
        cacheCreationInputTokens: 1,
        cacheCreation1hInputTokens: 2,
        reasoningOutputTokens: 2,
      },
      totalTokens: 15,
    });
  expect(extractImageResponseUsage(encode(`{"usage":{"prompt_tokens":4,"completion_tokens":6,"prompt_tokens_details":{"cached_tokens":2},"completion_tokens_details":{"reasoning_tokens":1}}}`)))
    .toEqual({
      usage: {
        inputTokens: 4,
        outputTokens: 6,
        cachedInputTokens: 2,
        cacheReadInputTokens: 2,
        reasoningOutputTokens: 1,
      },
      totalTokens: 10,
    });
  expect(extractImageResponseUsage(encode(`{"usage":{"input_tokens":1,"output_tokens":2,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},"output_tokens_details":{"reasoning_tokens":0}}}`)))
    .toEqual({
      usage: {
        inputTokens: 1,
        outputTokens: 2,
        cachedInputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningOutputTokens: 0,
      },
      totalTokens: 3,
    });
  expect(extractImageResponseUsage(encode(`{"usage":{"input_tokens":5,"output_tokens":7,"input_tokens_details":{"cached_tokens":-1},"output_tokens_details":{"reasoning_tokens":"x"}}}`)))
    .toEqual({ usage: { inputTokens: 5, outputTokens: 7 }, totalTokens: 12 });
});

test("legacy cached usage summaries without token coverage are discarded and rebuilt", async () => {
  saveConfig(forwardConfig());
  const rows = [
    { requestId: "total-only", timestamp: Date.now(), provider: "custom-images", model: "gpt-image-2", status: 200, durationMs: 1, usageStatus: "reported", totalTokens: 12 },
    { requestId: "missing", timestamp: Date.now(), provider: "custom-images", model: "gpt-image-2", status: 200, durationMs: 1, usageStatus: "unreported" },
  ];
  await Bun.write(join(testDir, "usage.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const server = startServer(0);
  try {
    const first = await managementFetch(new URL("/api/usage?range=all", server.url)).then(res => res.json()) as Record<string, any>;
    expect(first.summary.tokenCoverage).toEqual({ measured: 1, total: 2 });
    const cached = getUsageSummaryCacheEntry("all:all")!;
    const staleSummary = structuredClone(cached.summary) as Record<string, any>;
    delete staleSummary.tokenCoverage;
    for (const day of staleSummary.days ?? []) {
      delete day.tokenCoverage;
      for (const model of day.models ?? []) delete model.tokenCoverage;
    }
    for (const list of [staleSummary.models, staleSummary.providers, staleSummary.apps]) {
      for (const row of list ?? []) delete row.tokenCoverage;
    }
    const { tokenCoverageVersion: _version, sizeBytes: _size, ...rest } = cached;
    setUsageSummaryCacheEntry("all:all", { ...rest, summary: staleSummary as typeof cached.summary });
    const second = await managementFetch(new URL("/api/usage?range=all", server.url)).then(res => res.json()) as Record<string, any>;
    expect(second.summary).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 2 } });
    expect(second.days.find((day: any) => day.requests === 2)).toMatchObject({
      totalTokens: 12,
      tokenCoverage: { measured: 1, total: 2 },
    });
    expect(second.days.find((day: any) => day.requests === 2).models[0]).toMatchObject({
      totalTokens: 12,
      tokenCoverage: { measured: 1, total: 2 },
    });
    expect(second.models[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 2 } });
    expect(second.providers[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 2 } });
    expect(getUsageSummaryCacheEntry("all:all")?.tokenCoverageVersion).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("large synthetic image responses preserve bytes and still capture trailing total-only usage", async () => {
  saveConfig(forwardConfig());
  const imageData = "A".repeat(8 * 1024 * 1024);
  const body = `{"created":1,"data":[{"b64_json":"${imageData}"}],"usage":{"total_tokens":21}}`;
  const upstream = installUpstream({
    status: 200,
    headers: { "content-type": "application/json" },
    body,
  });
  const server = startServer(0);
  try {
    const response = await sendImage(server, "generations");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
    const rows = persistedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      model: "gpt-image-2",
      usageStatus: "reported",
      totalTokens: 21,
    });
    expect(rows[0]?.usage).toBeUndefined();
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});
