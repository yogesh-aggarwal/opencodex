import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAccountNeedsReauth } from "../../src/codex/auth-api";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearPoolRecoveryState } from "../../src/routing/probe-lease";
import {
  clearAllManualPreferences,
  forgetRuntimeActiveCodexAccount,
} from "../../src/codex/routing/active-account";
import { handleResponses } from "../../src/server/responses";
import { codexWsPool } from "../../src/server/responses/codex-ws-pool";
import {
  __codexWsCooldownSnapshotForTests,
  __resetCodexWsCooldownForTests,
} from "../../src/server/responses/codex-ws-cooldown";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

const ACCOUNT_A = "work";
const ACCOUNT_B = "other";
const PROXY_ENV_KEYS = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
] as const;
const RealWebSocket = globalThis.WebSocket;
const RealFetch = globalThis.fetch;
const savedEnv = new Map<string, string | undefined>();
let home = "";
let previousHomes: Array<string | undefined>;
let releaseSpendHome: (() => void) | undefined;
let warnSpy: ReturnType<typeof spyOn> | undefined;
let now = 1_000_000;
const cooldownLogs: string[] = [];

type Listener = (event: unknown) => void;
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static mode: "fail" | "succeed" = "fail";
  static OPEN = 1;
  url: string;
  options?: { headers?: HeadersInit; proxy?: string };
  headers: Headers;
  proxy?: string;
  readyState = 0;
  frames: string[] = [];
  listeners = new Map<string, Listener[]>();

  constructor(url: string, options?: { headers?: HeadersInit; proxy?: string }) {
    this.url = url;
    this.options = options;
    this.headers = new Headers(options?.headers);
    this.proxy = options?.proxy;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open", {});
    });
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
    this.frames.push(data);
    queueMicrotask(() => {
      if (FakeWebSocket.mode === "fail") {
        this.emit("close", { code: 1011 });
        return;
      }
      this.emit("message", { data: JSON.stringify({
        type: "response.created", response: { id: "r-dispatch", status: "in_progress", output: [] },
      }) });
      this.emit("message", { data: JSON.stringify({
        type: "response.completed", response: { id: "r-dispatch", status: "completed", output: [] },
      }) });
    });
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", {});
  }
}

interface HttpCall { url: string; init?: RequestInit }

function installHttp(response: () => Response = () => completedSse()) {
  const calls: HttpCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.endsWith("/responses")) return Response.json({ rate_limit: { primary_window: { used_percent: 10 } } });
    calls.push({ url, init });
    return response();
  }) as typeof fetch;
  return calls;
}

function completedSse(): Response {
  return new Response(`event: response.completed\ndata: ${JSON.stringify({
    type: "response.completed",
    response: { id: "r-http", status: "completed", output: [] },
  })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function clearPoolState() {
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearPoolRotationState();
  clearPoolRecoveryState();
  for (const id of [ACCOUNT_A, ACCOUNT_B]) clearAccountNeedsReauth(id);
}

function poolConfig(providerOverrides: Partial<OcxProviderConfig> = {}, activeAccount = ACCOUNT_A): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    activeCodexAccountId: activeAccount,
    activeCodexAccountPinned: activeAccount,
    autoSwitchThreshold: 0,
    upstreamFailoverThreshold: 0,
    accountPoolStrategy: "fill-first",
    // Neither row configures egress: real pool requests leave over the inherited direct route.
    codexAccounts: [
      { id: ACCOUNT_A, label: "display-label-a" },
      { id: ACCOUNT_B, label: "display-label-b" },
    ],
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
        upstreamWebsocketCooldown: true,
        ...providerOverrides,
      },
    },
  } as OcxConfig;
}

function turn(): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.5", input: "hello", stream: true, store: false }),
  });
}

async function send(config: OcxConfig): Promise<Response> {
  forgetRuntimeActiveCodexAccount();
  clearAllManualPreferences();
  const response = await handleResponses(turn(), config, { model: "", provider: "" }, {
    codexWsRuntimeIdentity: "1.4.0",
  });
  await response.text().catch(() => "");
  return response;
}

beforeEach(() => {
  for (const key of PROXY_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  previousHomes = ["OPENCODEX_HOME", "CODEX_HOME"].map(key => process.env[key]);
  home = mkdtempSync(join(tmpdir(), "ocx-ws-cooldown-dispatch-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  writeFileSync(join(home, "codex-accounts.json"), JSON.stringify(Object.fromEntries(
    [ACCOUNT_A, ACCOUNT_B].map(id => [id, {
      credential: {
        accessToken: `${id}-access`,
        refreshToken: `${id}-grant`,
        expiresAt: Date.now() + 3_600_000,
        chatgptAccountId: `acc-${id}`,
      },
      generation: 1,
      refreshGrantFingerprint: createHash("sha256")
        .update(`codex-refresh-grant:${id}-grant`).digest("hex"),
    }]),
  )));
  bindStoredCodexPoolRoutingForTests();
  releaseSpendHome = acquireOwnedSpendHome();
  clearPoolState();
  for (const id of [ACCOUNT_A, ACCOUNT_B]) setAccountQuotaFromParsed(id, { weeklyPercent: 10 });
  now = 1_000_000;
  __resetCodexWsCooldownForTests(() => now);
  FakeWebSocket.instances = [];
  FakeWebSocket.mode = "fail";
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  cooldownLogs.length = 0;
  const originalWarn = console.warn;
  warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.includes("[codex-ws-cooldown]")) cooldownLogs.push(line);
    else originalWarn(...args);
  });
});

afterEach(async () => {
  warnSpy?.mockRestore();
  warnSpy = undefined;
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  clearPoolState();
  __resetCodexWsCooldownForTests();
  codexWsPool.dispose();
  globalThis.WebSocket = RealWebSocket;
  globalThis.fetch = RealFetch;
  await drainAndRemoveFixtureRoots({
    roots: [{ path: home, remove: removeTreeAfterBackgroundWork }],
    restoreEnvironment: () => {
      for (const key of PROXY_ENV_KEYS) {
        const value = savedEnv.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const [index, key] of ["OPENCODEX_HOME", "CODEX_HOME"].entries()) {
        const value = previousHomes[index];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  });
}, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

test("real pool requests qualify when egress is direct: WS, WS, HTTP for A; B and alternate egress stay on WS", async () => {
  const httpCalls = installHttp();
  FakeWebSocket.mode = "fail";
  for (let i = 0; i < 2; i += 1) {
    const failed = await send(poolConfig());
    expect(failed.status).toBe(502);
  }
  expect(FakeWebSocket.instances).toHaveLength(2);
  expect(FakeWebSocket.instances.map(ws => ws.frames.length)).toEqual([1, 1]);
  expect(FakeWebSocket.instances.map(ws => ws.headers.get("authorization"))).toEqual([
    `Bearer ${ACCOUNT_A}-access`, `Bearer ${ACCOUNT_A}-access`,
  ]);
  expect(httpCalls).toHaveLength(0);

  const aThird = await send(poolConfig());
  expect(aThird.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(2);
  expect(httpCalls).toHaveLength(1);
  expect(JSON.parse(String(httpCalls[0]!.init?.body))).toMatchObject({ model: "gpt-5.5", stream: true });

  FakeWebSocket.mode = "succeed";
  const bTurn = await send(poolConfig({}, ACCOUNT_B));
  expect(bTurn.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(3);
  expect(FakeWebSocket.instances[2]!.headers.get("authorization")).toBe(`Bearer ${ACCOUNT_B}-access`);
  expect(FakeWebSocket.instances[2]!.headers.get("chatgpt-account-id")).toBe("acc-other");
  expect(httpCalls).toHaveLength(1);

  process.env.HTTPS_PROXY = "http://127.0.0.1:18080";
  FakeWebSocket.mode = "fail";
  for (let i = 0; i < 2; i += 1) {
    const altFailed = await send(poolConfig());
    expect(altFailed.status).toBe(502);
  }
  expect(FakeWebSocket.instances).toHaveLength(5);
  expect(FakeWebSocket.instances.slice(3).map(ws => ws.proxy)).toEqual([
    "http://127.0.0.1:18080", "http://127.0.0.1:18080",
  ]);
  expect(httpCalls).toHaveLength(1);

  FakeWebSocket.mode = "succeed";
  const altThird = await send(poolConfig());
  expect(altThird.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(5);
  expect(httpCalls).toHaveLength(2);

  // A direct route keeps its own HTTP preference; an alternate egress does not perturb it.
  const directFourth = await send(poolConfig());
  expect(directFourth.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(5);
  expect(httpCalls).toHaveLength(3);

  expect(cooldownLogs.length).toBeGreaterThan(0);
  const parsed = cooldownLogs.map(line => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>);
  for (const entry of parsed) {
    expect(Object.keys(entry).every(key => ["transport", "reason", "stage", "closeCode"].includes(key))).toBe(true);
  }
  expect(parsed.some(entry => entry.transport === "https" && entry.reason === "http-preference")).toBe(true);
  expect(parsed.some(entry => entry.transport === "wss" && entry.reason === "ws")).toBe(true);
});

test("disable via config reload rolls back to WS, while explicit HTTP wins without clearing state", async () => {
  const httpCalls = installHttp();
  FakeWebSocket.mode = "fail";
  expect((await send(poolConfig())).status).toBe(502);
  expect((await send(poolConfig())).status).toBe(502);
  expect(__codexWsCooldownSnapshotForTests().activePreferences).toBe(1);

  FakeWebSocket.mode = "succeed";
  const disabled = await send(poolConfig({ upstreamWebsocketCooldown: false }));
  expect(disabled.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(3);
  expect(httpCalls).toHaveLength(0);

  const reloaded = await send(poolConfig({ upstreamWebsocketCooldown: true }));
  expect(reloaded.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(3);
  expect(httpCalls).toHaveLength(1);

  const explicitHttp = await send(poolConfig({ upstreamWebsocket: false }));
  expect(explicitHttp.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(3);
  expect(httpCalls).toHaveLength(2);
  expect(__codexWsCooldownSnapshotForTests().activePreferences).toBe(1);

  const stillPreferred = await send(poolConfig());
  expect(stillPreferred.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(3);
  expect(httpCalls).toHaveLength(3);
});

test.each([
  ["absent", undefined, false],
  ["enabled false", { enabled: false }, false],
  ["enabled true", { enabled: true }, true],
  ["empty object", {}, true],
  ["one replacement", { enabled: true, replacements: 1 }, true],
  ["two replacements", { replacements: 2 }, true],
] as const)("probe socket death reopens immediately with retryOnReset %s (replacement=%s)", async (_name, retryOnReset, replacementExpected) => {
  const httpCalls = installHttp();
  const provider = retryOnReset === undefined ? {} : { retryOnReset };
  FakeWebSocket.mode = "fail";
  for (let i = 0; i < 2; i += 1) {
    const failed = await send(poolConfig(provider));
    expect(failed.status).toBe(replacementExpected ? 200 : 502);
  }
  expect(__codexWsCooldownSnapshotForTests()).toMatchObject({ activePreferences: 1, activeLeases: 0 });
  const httpBeforeProbe = httpCalls.length;
  expect(httpBeforeProbe).toBe(replacementExpected ? 2 : 0);

  now += 120_000;
  FakeWebSocket.instances = [];
  cooldownLogs.length = 0;
  const probe = await send(poolConfig(provider));
  expect(FakeWebSocket.instances).toHaveLength(1);
  expect(FakeWebSocket.instances[0]!.frames).toHaveLength(1);
  expect(httpCalls).toHaveLength(httpBeforeProbe + (replacementExpected ? 1 : 0));
  expect(probe.status).toBe(replacementExpected ? 200 : 502);
  expect(__codexWsCooldownSnapshotForTests()).toMatchObject({ size: 1, activePreferences: 1, activeLeases: 0 });

  const parsed = cooldownLogs.map(line => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>);
  const probeFailures = parsed.filter(entry => entry.reason === "probe-failed");
  expect(probeFailures).toEqual([
    { transport: "wss", reason: "probe-failed", stage: "no-upstream-frame", closeCode: 1011 },
  ]);
  expect(parsed.some(entry => entry.reason === "recovered" || entry.reason === "cooldown-opened")).toBe(false);

  FakeWebSocket.mode = "succeed";
  const next = await send(poolConfig(provider));
  expect(next.status).toBe(200);
  expect(FakeWebSocket.instances).toHaveLength(1);
  expect(httpCalls).toHaveLength(httpBeforeProbe + (replacementExpected ? 2 : 1));
  expect(__codexWsCooldownSnapshotForTests()).toMatchObject({ activePreferences: 1, activeLeases: 0 });
});
