import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { providerFetch, type ProviderFetch, type ProviderFetchOptions } from "../../src/server/responses/fetch-helpers";
import { BOUNDED_WS_RUNTIME, streamingInit } from "../helpers/ws-upstream-fixtures";
import {
  __codexWsCooldownSnapshotForTests,
  __resetCodexWsCooldownForTests,
  createCodexWsCooldownSubmission,
} from "../../src/server/responses/codex-ws-cooldown";
import { CODEX_RESPONSES_HTTP_URL } from "../../src/server/responses/codex-ws-request";
import { MAX_CODEX_WS_FRAME_BYTES } from "../../src/server/responses/codex-ws-wire";
import { bindUpstreamHistorySlimConfig } from "../../src/server/responses/history-slim";
import { setCodexWsIncrementalUpload } from "../../src/server/responses/codex-ws-incremental";
import type { NativeResponseControl } from "../../src/server/responses/native-response-control";
import { registerUpstreamRewriter, resetUpstreamRewritersForTests } from "../../src/plugins/upstream-hooks";
import type { OcxProviderConfig } from "../../src/types";

const CODEX_URL = CODEX_RESPONSES_HTTP_URL;
const PROXY_ENV_KEYS = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
] as const;

type Listener = (event: unknown) => void;
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static script: (ws: FakeWebSocket) => void = ws => { ws.emit("open", {}); };
  url: string;
  options?: { headers?: HeadersInit; proxy?: string };
  headers: Headers;
  proxy?: string;
  sent: string[] = [];
  closed = false;
  listeners = new Map<string, Listener[]>();

  constructor(url: string, options?: { headers?: HeadersInit; proxy?: string }) {
    this.url = url;
    this.options = options;
    this.headers = new Headers(options?.headers);
    this.proxy = options?.proxy;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => FakeWebSocket.script(this));
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(value => value !== listener));
  }

  emit(type: string, event: unknown = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", {});
  }
}

const RealWebSocket = globalThis.WebSocket;
let savedEnv: Record<string, string | undefined>;
let now = 1_000_000;

function completedSse(): Response {
  return new Response(`event: response.completed\ndata: ${JSON.stringify({
    type: "response.completed",
    response: { id: "resp-http", status: "completed", output: [] },
  })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const FAILURE_SCRIPTS = {
  "close-1011": (ws: FakeWebSocket) => { ws.emit("open", {}); ws.emit("close", { code: 1011 }); },
  "transport-error": (ws: FakeWebSocket) => { ws.emit("open", {}); ws.emit("error", {}); },
  "pongs-and-metadata": (ws: FakeWebSocket) => {
    ws.emit("open", {});
    ws.emit("pong", {});
    ws.emit("message", { data: JSON.stringify({ type: "codex.response.metadata", headers: {} }) });
    ws.emit("message", { data: JSON.stringify({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 10 } } }) });
    ws.emit("close", { code: 1006 });
  },
  "incomplete-frame": (ws: FakeWebSocket) => {
    ws.emit("open", {});
    ws.emit("close", { code: 1006 });
  },
} as const;

type FailureMode = keyof typeof FAILURE_SCRIPTS;

async function drain(response: Response): Promise<void> {
  await response.text().catch(() => "");
}

function canonicalProvider(overrides: Partial<OcxProviderConfig> & { fetch?: typeof fetch } = {}): OcxProviderConfig & { fetch?: typeof fetch } {
  return {
    adapter: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    authMode: "forward",
    upstreamWebsocketCooldown: true,
    ...overrides,
  };
}

interface HarnessOptions {
  provider?: Partial<OcxProviderConfig>;
  accountId?: string;
  http?: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response> | Response;
  fetchOptions?: Partial<ProviderFetchOptions>;
}

function createHarness(options: HarnessOptions = {}) {
  const httpCalls: Array<{ input: Parameters<typeof fetch>[0]; init?: RequestInit }> = [];
  const provider = canonicalProvider({
    ...options.provider,
    fetch: (async (input, init) => {
      httpCalls.push({ input, init });
      return options.http ? options.http(input, init) : completedSse();
    }) as typeof fetch,
  });
  const send = (init: RequestInit = streamingInit(), fetchOverrides: Partial<ProviderFetchOptions> = {}) => {
    const submission = createCodexWsCooldownSubmission();
    const executor: ProviderFetch = providerFetch(provider, BOUNDED_WS_RUNTIME, {
      providerName: "openai",
      account: () => undefined,
      codexPoolAccountId: () => options.accountId ?? "account-a",
      codexWsCooldownSubmission: submission,
      ...options.fetchOptions,
      ...fetchOverrides,
    });
    return executor(CODEX_URL, init);
  };
  return { provider, send, httpCalls };
}

async function openPreference(harness: ReturnType<typeof createHarness>, mode: FailureMode = "close-1011") {
  FakeWebSocket.script = FAILURE_SCRIPTS[mode];
  for (let i = 0; i < 2; i += 1) {
    const response = await harness.send();
    expect(response.status).toBe(502);
    await drain(response);
  }
  expect(FakeWebSocket.instances).toHaveLength(2);
  expect(harness.httpCalls).toHaveLength(0);
}

beforeEach(() => {
  savedEnv = Object.fromEntries(PROXY_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of PROXY_ENV_KEYS) delete process.env[key];
  now = 1_000_000;
  __resetCodexWsCooldownForTests(() => now);
  FakeWebSocket.instances = [];
  FakeWebSocket.script = ws => { ws.emit("open", {}); };
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  globalThis.WebSocket = RealWebSocket;
  setCodexWsIncrementalUpload(false);
  bindUpstreamHistorySlimConfig(null);
  resetUpstreamRewritersForTests();
  __resetCodexWsCooldownForTests();
  for (const key of PROXY_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("codex WebSocket cooldown transport selection", () => {
  test("serves two qualifying turns over WS, the third over HTTP, and leaves another account and egress on WS", async () => {
    const harness = createHarness();
    await openPreference(harness, "close-1011");

    const third = await harness.send();
    expect(third.status).toBe(200);
    await drain(third);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(harness.httpCalls).toHaveLength(1);

    FakeWebSocket.script = ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "r-b", status: "in_progress", output: [] } }) });
      ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-b", status: "completed", output: [] } }) });
    };
    const other = await harness.send(streamingInit(), { codexPoolAccountId: () => "account-b" });
    expect(other.status).toBe(200);
    await drain(other);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(FakeWebSocket.instances[2]!.sent).toHaveLength(1);
    expect(harness.httpCalls).toHaveLength(1);

    process.env.HTTPS_PROXY = "http://127.0.0.1:18080";
    const alternateEgress = await harness.send();
    expect(alternateEgress.status).toBe(200);
    await drain(alternateEgress);
    expect(FakeWebSocket.instances).toHaveLength(4);
    expect(FakeWebSocket.instances[3]!.proxy).toBe("http://127.0.0.1:18080");
    expect(FakeWebSocket.instances[3]!.sent).toHaveLength(1);
    expect(harness.httpCalls).toHaveLength(1);
    delete process.env.HTTPS_PROXY;

    const directAgain = await harness.send();
    expect(directAgain.status).toBe(200);
    await drain(directAgain);
    expect(FakeWebSocket.instances).toHaveLength(4);
    expect(harness.httpCalls).toHaveLength(2);
  });

  test.each(Object.keys(FAILURE_SCRIPTS) as FailureMode[])("compares every failing turn's sends with the feature off (%s)", async mode => {
    const off = createHarness({ provider: { upstreamWebsocketCooldown: false } });
    FakeWebSocket.script = FAILURE_SCRIPTS[mode];
    for (let i = 0; i < 3; i += 1) {
      const response = await off.send();
      expect(response.status).toBe(502);
      await drain(response);
    }
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(FakeWebSocket.instances.map(ws => ws.sent.length)).toEqual([1, 1, 1]);
    expect(off.httpCalls).toHaveLength(0);
    expect(__codexWsCooldownSnapshotForTests().size).toBe(0);

    FakeWebSocket.instances = [];
    const on = createHarness();
    FakeWebSocket.script = FAILURE_SCRIPTS[mode];
    for (let i = 0; i < 2; i += 1) {
      const response = await on.send();
      expect(response.status).toBe(502);
      await drain(response);
    }
    const finalTurn = await on.send();
    expect(finalTurn.status).toBe(200);
    await drain(finalTurn);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances.map(ws => ws.sent.length)).toEqual([1, 1]);
    expect(on.httpCalls).toHaveLength(1);
  });

  test("keeps HTTP preference on HTTP when the HTTP send fails, without clearing or counting HTTP outcomes", async () => {
    const failure = new Error("fixture HTTP transport failure");
    const harness = createHarness({
      http: () => { throw failure; },
    });
    await openPreference(harness);
    await expect(harness.send()).rejects.toBe(failure);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(harness.httpCalls).toHaveLength(1);
    expect(__codexWsCooldownSnapshotForTests()).toMatchObject({ size: 1, activePreferences: 1, activeLeases: 0 });
    await expect(harness.send()).rejects.toBe(failure);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(harness.httpCalls).toHaveLength(2);
  });

  test("sends a complete HTTP body under incremental upload preference and never dials WS", async () => {
    setCodexWsIncrementalUpload(true);
    const harness = createHarness({ fetchOptions: { codexWsCaller: "principal:test" } });
    await openPreference(harness);
    const fullBody = JSON.stringify({
      model: "gpt-5.5", stream: true,
      input: [{ role: "user", content: "first" }, { role: "user", content: "second" }],
      client_metadata: { thread_id: "thread-1", turn_id: "turn-3" },
    });
    const response = await harness.send({ ...streamingInit(), body: fullBody });
    expect(response.status).toBe(200);
    await drain(response);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(harness.httpCalls).toHaveLength(1);
    const sentBody = JSON.parse(String(harness.httpCalls[0]!.init?.body)) as Record<string, unknown>;
    expect(sentBody.stream).toBe(true);
    expect(sentBody.input).toEqual([{ role: "user", content: "first" }, { role: "user", content: "second" }]);
    expect(sentBody.previous_response_id).toBeUndefined();
  });

  test("lets explicit HTTP, httpOnly, native control before attachment, and WS-only continuations win", async () => {
    const harness = createHarness();
    await openPreference(harness);
    const prefetch = FakeWebSocket.instances.length;

    const preferredHttp = await harness.send();
    expect(preferredHttp.status).toBe(200);
    await drain(preferredHttp);
    expect(FakeWebSocket.instances).toHaveLength(prefetch);
    expect(harness.httpCalls).toHaveLength(1);

    const httpOnly = await harness.send(streamingInit(), { httpOnly: true } as never);
    expect(httpOnly.status).toBe(200);
    await drain(httpOnly);
    expect(FakeWebSocket.instances).toHaveLength(prefetch);
    expect(harness.httpCalls).toHaveLength(2);

    const httpSwitch = createHarness({ provider: { upstreamWebsocket: false } });
    const switched = await httpSwitch.send();
    expect(switched.status).toBe(200);
    await drain(switched);
    expect(FakeWebSocket.instances).toHaveLength(prefetch);
    expect(httpSwitch.httpCalls).toHaveLength(1);

    const attachCalls: number[] = [];
    const inactiveControl: NativeResponseControl = {
      kind: "steering", relayActive: false, attached: false, ended: false,
      attach() { attachCalls.push(1); return () => {}; },
      observe() { return false; }, steer() {}, continue() { return false; },
    };
    FakeWebSocket.script = FAILURE_SCRIPTS["close-1011"];
    const keptControl = await harness.send(streamingInit(), { nativeControl: inactiveControl });
    expect(keptControl.status).toBe(502);
    await drain(keptControl);
    expect(FakeWebSocket.instances).toHaveLength(prefetch + 1);
    expect(harness.httpCalls).toHaveLength(2);
    expect(attachCalls).toHaveLength(1);

    FakeWebSocket.script = ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-native", status: "completed", output: [] } }) });
    };
    const activeControl: NativeResponseControl = {
      ...inactiveControl, attached: true, relayActive: true, kind: "steering",
      observe(payload) { return payload.type === "response.completed"; },
    };
    const active = await harness.send(streamingInit(), { nativeControl: activeControl });
    expect(active.status).toBe(200);
    await drain(active);
    expect(FakeWebSocket.instances).toHaveLength(prefetch + 2);
    expect(harness.httpCalls).toHaveLength(2);

    for (const [name, body] of [
      ["stream_id", { model: "gpt-5.5", stream: true, input: "x", stream_id: "lane-1" }],
      ["previous_response_id", { model: "gpt-5.5", stream: true, input: "x", previous_response_id: "resp-1" }],
      ["generate", { model: "gpt-5.5", stream: true, input: "x", generate: false }],
      ["background", { model: "gpt-5.5", stream: true, input: "x", background: true }],
      ["frame-type", { model: "gpt-5.5", stream: true, input: "x", type: "response.create" }],
    ] as const) {
      const before = FakeWebSocket.instances.length;
      const held = await harness.send({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(held.status, name).toBe(200);
      await drain(held);
      expect(FakeWebSocket.instances.length, name).toBe(before + 1);
    }
  });

  test("direct codexAccountMode bypasses the pooled preference without consulting or clearing it", async () => {
    const pooled = createHarness();
    await openPreference(pooled, "close-1011");
    const direct = createHarness({ provider: { codexAccountMode: "direct" } });
    FakeWebSocket.script = ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-direct", status: "completed", output: [] } }) });
    };
    const directResponse = await direct.send();
    expect(directResponse.status).toBe(200);
    await drain(directResponse);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(direct.httpCalls).toHaveLength(0);

    const stillPreferred = await pooled.send();
    expect(stillPreferred.status).toBe(200);
    await drain(stillPreferred);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(pooled.httpCalls).toHaveLength(1);
  });

  test.each([1002, 1003, 1007, 1008, 1009, 1010])(
    "protocol refusal close %d is neutral and does not open a preference",
    async code => {
      const harness = createHarness();
      FakeWebSocket.script = ws => { ws.emit("open", {}); ws.emit("close", { code }); };
      for (let i = 0; i < 2; i += 1) {
        const response = await harness.send();
        expect(response.status).toBe(502);
        await drain(response);
      }
      FakeWebSocket.script = ws => {
        ws.emit("open", {});
        ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "r-neutral", status: "in_progress", output: [] } }) });
        ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-neutral", status: "completed", output: [] } }) });
      };
      const third = await harness.send();
      expect(third.status).toBe(200);
      await drain(third);
      expect(FakeWebSocket.instances).toHaveLength(3);
      expect(harness.httpCalls).toHaveLength(0);
    },
  );

  test("first application event settles recovery while the probe stream is still open", async () => {
    const harness = createHarness();
    await openPreference(harness, "close-1011");
    now += 120_000;
    FakeWebSocket.instances = [];
    let probeSocket: FakeWebSocket | undefined;
    FakeWebSocket.script = ws => { probeSocket = ws; ws.emit("open", {}); };
    const probePromise = harness.send();
    for (let attempt = 0; attempt < 50 && !probeSocket; attempt += 1) await Promise.resolve();
    expect(probeSocket).toBeDefined();

    probeSocket!.emit("message", { data: JSON.stringify({
      type: "response.created", response: { id: "r-early", status: "in_progress", output: [] },
    }) });
    FakeWebSocket.script = ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-concurrent", status: "completed", output: [] } }) });
    };
    const concurrent = await harness.send();
    expect(concurrent.status).toBe(200);
    await drain(concurrent);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(harness.httpCalls).toHaveLength(0);

    probeSocket!.emit("message", { data: JSON.stringify({
      type: "response.completed", response: { id: "r-early", status: "completed", output: [] },
    }) });
    const probe = await probePromise;
    expect(probe.status).toBe(200);
    await drain(probe);
  });

  test("preference expiry still claims an exclusive probe after the first failure ages out", async () => {
    const harness = createHarness();
    FakeWebSocket.script = FAILURE_SCRIPTS["close-1011"];
    const firstFailure = await harness.send();
    expect(firstFailure.status).toBe(502);
    await drain(firstFailure);
    now += 299_000;
    const secondFailure = await harness.send();
    expect(secondFailure.status).toBe(502);
    await drain(secondFailure);
    now += 120_000;

    FakeWebSocket.instances = [];
    let probeSocket: FakeWebSocket | undefined;
    FakeWebSocket.script = ws => { probeSocket = ws; ws.emit("open", {}); };
    const probePromise = harness.send();
    for (let attempt = 0; attempt < 50 && !probeSocket; attempt += 1) await Promise.resolve();
    expect(probeSocket).toBeDefined();

    FakeWebSocket.script = ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-http", status: "completed", output: [] } }) });
    };
    const concurrent = await harness.send();
    expect(concurrent.status).toBe(200);
    await drain(concurrent);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(harness.httpCalls).toHaveLength(1);

    probeSocket!.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "r-probe", status: "in_progress", output: [] } }) });
    probeSocket!.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-probe", status: "completed", output: [] } }) });
    const probe = await probePromise;
    expect(probe.status).toBe(200);
    await drain(probe);
  });

  test("partitions plugin-rewritten WebSocket dial destinations and resolved proxies", async () => {
    process.env.HTTPS_PROXY = "http://proxy-egress.test:8080";
    const unregister = registerUpstreamRewriter("fixture-sidecar", target => {
      const route = target.headers.get("x-fixture-route");
      if (route === "sidecar-a") target.url = "ws://127.0.0.1:8787/backend-api/codex/responses";
      if (route === "sidecar-b") target.url = "ws://127.0.0.1:8788/backend-api/codex/responses";
    });
    try {
      const harness = createHarness();
      const initFor = (route: string): RequestInit => ({
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test", "x-fixture-route": route },
        body: JSON.stringify({ model: "gpt-5.5", stream: true, input: "hello" }),
      });
      FakeWebSocket.script = FAILURE_SCRIPTS["close-1011"];
      for (let i = 0; i < 2; i += 1) {
        const response = await harness.send(initFor("sidecar-a"));
        expect(response.status).toBe(502);
        await drain(response);
      }
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(FakeWebSocket.instances.map(ws => [ws.url, ws.proxy])).toEqual([
        ["ws://127.0.0.1:8787/backend-api/codex/responses", undefined],
        ["ws://127.0.0.1:8787/backend-api/codex/responses", undefined],
      ]);

      FakeWebSocket.script = ws => {
        ws.emit("open", {});
        ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-sidecar", status: "completed", output: [] } }) });
      };
      const otherSidecar = await harness.send(initFor("sidecar-b"));
      expect(otherSidecar.status).toBe(200);
      await drain(otherSidecar);
      expect(FakeWebSocket.instances).toHaveLength(3);
      expect(FakeWebSocket.instances[2]!.url).toBe("ws://127.0.0.1:8788/backend-api/codex/responses");
      expect(harness.httpCalls).toHaveLength(0);

      const preferredA = await harness.send(initFor("sidecar-a"));
      expect(preferredA.status).toBe(200);
      await drain(preferredA);
      expect(FakeWebSocket.instances).toHaveLength(3);
      expect(harness.httpCalls).toHaveLength(1);
    } finally {
      unregister();
    }
  });

  test("ignores dial failures, user aborts, local deadlines, protocol refusals, quota failures and late disconnects", async () => {
    let harness = createHarness();
    const cases: Array<{
      name: string;
      run: () => Promise<unknown>;
    }> = [
      {
        name: "dial failure",
        run: async () => {
          FakeWebSocket.script = ws => { ws.emit("error", {}); };
          const response = await harness.send();
          expect(response.status).toBe(200);
          await drain(response);
        },
      },
      {
        name: "user abort",
        run: async () => {
          const abort = new AbortController();
          FakeWebSocket.script = ws => {
            ws.emit("open", {});
            queueMicrotask(() => abort.abort(new DOMException("user cancelled", "AbortError")));
          };
          await expect(harness.send({ ...streamingInit(), signal: abort.signal })).rejects.toThrow();
        },
      },
      {
        name: "local deadline",
        run: async () => {
          const abort = new AbortController();
          FakeWebSocket.script = ws => {
            ws.emit("open", {});
            queueMicrotask(() => abort.abort(new DOMException("connect deadline", "TimeoutError")));
          };
          const response = await harness.send({ ...streamingInit(), signal: abort.signal });
          expect(response.status).toBe(504);
          await drain(response);
        },
      },
      {
        name: "protocol refusal",
        run: async () => {
          FakeWebSocket.script = ws => {
            ws.emit("open", {});
            queueMicrotask(() => ws.emit("message", { data: "x".repeat(MAX_CODEX_WS_FRAME_BYTES + 1) }));
          };
          const response = await harness.send();
          expect(response.status).toBe(502);
          await drain(response);
        },
      },
      {
        name: "quota failure",
        run: async () => {
          FakeWebSocket.script = ws => {
            ws.emit("open", {});
            ws.emit("message", { data: JSON.stringify({
              type: "error", status: 429,
              error: { code: "rate_limit_exceeded", message: "You have hit your usage limit." },
            }) });
          };
          const response = await harness.send();
          expect(response.status).toBe(429);
          await drain(response);
        },
      },
      {
        name: "late disconnect",
        run: async () => {
          FakeWebSocket.script = ws => {
            ws.emit("open", {});
            ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "r-late", status: "in_progress", output: [] } }) });
            ws.emit("close", { code: 1011 });
          };
          const response = await harness.send();
          expect(response.status).toBe(200);
          await drain(response);
        },
      },
    ];

    for (const entry of cases) {
      __resetCodexWsCooldownForTests(() => now);
      FakeWebSocket.instances = [];
      harness = createHarness();
      for (let i = 0; i < 2; i += 1) await entry.run();
      expect(__codexWsCooldownSnapshotForTests().activePreferences, entry.name).toBe(0);

      FakeWebSocket.instances = [];
      FakeWebSocket.script = FAILURE_SCRIPTS["close-1011"];
      const firstFailure = await harness.send();
      expect(firstFailure.status, entry.name).toBe(502);
      await drain(firstFailure);
      FakeWebSocket.script = ws => {
        ws.emit("open", {});
        ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-ok", status: "completed", output: [] } }) });
      };
      const stillWs = await harness.send();
      expect(stillWs.status, entry.name).toBe(200);
      await drain(stillWs);
      expect(FakeWebSocket.instances.length, entry.name).toBe(2);
      expect(harness.httpCalls.length, entry.name).toBe(entry.name === "dial failure" ? 2 : 0);
    }
  });

  test("releases a probe lease on pre-exchange setup exceptions and override bypasses", async () => {
    const harness = createHarness();
    await openPreference(harness);
    now += 120_000;
    await expect(harness.send(streamingInit(), {
      beforeDispatch: () => { throw new Error("fixture local pre-dial refusal"); },
    })).rejects.toThrow("fixture local pre-dial refusal");
    expect(__codexWsCooldownSnapshotForTests()).toMatchObject({ activePreferences: 0, activeLeases: 0 });

    FakeWebSocket.script = ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r-probe", status: "completed", output: [] } }) });
    };
    const override = await harness.send(streamingInit(), {
      dispatchOverride: async () => new Response("override-http", { status: 201 }),
    });
    expect(override.status).toBe(201);
    expect(__codexWsCooldownSnapshotForTests()).toMatchObject({ activePreferences: 0, activeLeases: 0 });

    const before = FakeWebSocket.instances.length;
    const recovered = await harness.send();
    expect(recovered.status).toBe(200);
    await drain(recovered);
    expect(FakeWebSocket.instances.length).toBe(before + 1);
    expect(__codexWsCooldownSnapshotForTests()).toMatchObject({ size: 0, activePreferences: 0, activeLeases: 0 });
  });

  test("first application event recovers transport even on incomplete/error terminals, while metadata and pongs do not", async () => {
    const harness = createHarness();
    await openPreference(harness, "pongs-and-metadata");
    now += 120_000;
    FakeWebSocket.instances = [];
    FakeWebSocket.script = ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.incomplete", response: { id: "r-inc", status: "incomplete", output: [] } }) });
    };
    const probe = await harness.send();
    expect(probe.status).toBe(200);
    await drain(probe);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(__codexWsCooldownSnapshotForTests().activePreferences).toBe(0);

    FakeWebSocket.instances = [];
    FakeWebSocket.script = ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.failed", response: { id: "r-fail", status: "failed", output: [] } }) });
    };
    const recovered = await harness.send();
    expect(recovered.status).toBe(200);
    await drain(recovered);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(harness.httpCalls).toHaveLength(0);
  });
});
