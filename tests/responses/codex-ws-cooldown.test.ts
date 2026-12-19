import { describe, expect, test } from "bun:test";
import {
  CODEX_WS_COOLDOWN_FAILURE_THRESHOLD,
  CODEX_WS_COOLDOWN_FAILURE_WINDOW_MS,
  CODEX_WS_COOLDOWN_MAX_ROUTES,
  CODEX_WS_COOLDOWN_PREFERENCE_MS,
  CodexWsCooldownState,
  codexWsCooldownRouteKey,
  createCodexWsCooldownSubmission,
  decideCodexWsCooldown,
  isViableCodexWsCooldownHttpBody,
  type CodexWsCooldownLogFields,
} from "../../src/server/responses/codex-ws-cooldown";
import { CODEX_RESPONSES_HTTP_URL, CODEX_RESPONSES_WS_URL } from "../../src/server/responses/codex-ws-request";
import { CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS } from "../../src/server/responses/codex-ws-wire";
import type { OcxProviderConfig } from "../../src/types";
import type { ProviderEgress } from "../../src/lib/provider-egress";

const KEY = "route-key-a";
const KEY_B = "route-key-b";

function harness(options: { maxRoutes?: number; leaseMs?: number; now?: () => number } = {}) {
  let now = 1_000_000;
  const logs: CodexWsCooldownLogFields[] = [];
  const state = new CodexWsCooldownState({
    now: options.now ?? (() => now),
    ...(options.maxRoutes !== undefined ? { maxRoutes: options.maxRoutes } : {}),
    ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    log: fields => { logs.push(fields); },
  });
  return {
    state,
    logs,
    now: () => now,
    advance(ms: number) { now += ms; },
    setNow(value: number) { now = value; },
  };
}

function fail(attempt: { settle: (outcome: "qualifying-disconnect", info?: { stage?: "no-upstream-frame" | "no-response-event"; closeCode?: number }) => void }, stage: "no-upstream-frame" | "no-response-event" = "no-upstream-frame", closeCode = 1011) {
  attempt.settle("qualifying-disconnect", { stage, closeCode });
}

function openPreference(h: ReturnType<typeof harness>, key = KEY) {
  const first = h.state.decide(key, "turn-1");
  expect(first?.transport).toBe("wss");
  if (first?.transport === "wss") fail(first.attempt);
  const second = h.state.decide(key, "turn-2");
  expect(second?.transport).toBe("wss");
  if (second?.transport === "wss") fail(second.attempt);
}

function claimProbe(h: ReturnType<typeof harness>, key = KEY) {
  openPreference(h, key);
  h.advance(CODEX_WS_COOLDOWN_PREFERENCE_MS);
  const probe = h.state.decide(key, "turn-probe");
  expect(probe?.transport).toBe("wss");
  if (probe?.transport !== "wss") throw new Error("probe was not claimed");
  expect(probe.reason).toBe("probe");
  return probe.attempt;
}

const canonicalProvider = (overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig => ({
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "forward",
  upstreamWebsocketCooldown: true,
  ...overrides,
});

const directEgress: ProviderEgress = { kind: "direct", reason: "configured" };
const inheritEgress: ProviderEgress = { kind: "inherit" };
const validBody = JSON.stringify({ model: "gpt-5.5", stream: true, input: "hello" });

describe("codex WebSocket cooldown policy numbers", () => {
  test("uses the reviewed process-local bounds and the existing exchange silence deadline", () => {
    expect(CODEX_WS_COOLDOWN_FAILURE_THRESHOLD).toBe(2);
    expect(CODEX_WS_COOLDOWN_FAILURE_WINDOW_MS).toBe(300_000);
    expect(CODEX_WS_COOLDOWN_PREFERENCE_MS).toBe(120_000);
    expect(CODEX_WS_COOLDOWN_MAX_ROUTES).toBe(512);
    const h = harness();
    const probe = claimProbe(h);
    expect(probe.transport).toBe("wss");
    h.advance(CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS - 1);
    expect(h.state.decide(KEY, "concurrent")).toEqual({ transport: "https", reason: "probe-active" });
    h.advance(1);
    const replacement = h.state.decide(KEY, "concurrent");
    expect(replacement?.transport).toBe("wss");
    if (replacement?.transport === "wss") expect(replacement.reason).toBe("probe");
  });
});

describe("codex WebSocket cooldown state machine", () => {
  test("opens an HTTP preference after two distinct qualifying turns and preserves other routes", () => {
    const h = harness();
    const first = h.state.decide(KEY, "turn-a");
    expect(first).toMatchObject({ transport: "wss", reason: "ws" });
    if (first?.transport === "wss") fail(first.attempt, "no-upstream-frame", 1011);
    expect(h.state.decide(KEY, "turn-a2")).toMatchObject({ transport: "wss", reason: "ws" });
    const second = h.state.decide(KEY, "turn-a3");
    expect(second).toMatchObject({ transport: "wss", reason: "ws" });
    if (second?.transport === "wss") fail(second.attempt, "no-response-event", 1006);

    expect(h.state.decide(KEY, "turn-a4")).toEqual({ transport: "https", reason: "http-preference" });
    expect(h.state.decide(KEY_B, "turn-b1")).toMatchObject({ transport: "wss", reason: "ws" });
    const opened = h.logs.find(entry => entry.reason === "cooldown-opened");
    expect(opened).toEqual({ transport: "wss", reason: "cooldown-opened", stage: "no-response-event", closeCode: 1006 });
  });

  test("counts distinct qualifying turns only once and uses an exact rolling 300-second window", () => {
    const h = harness();
    const one = h.state.decide(KEY, "same-turn");
    if (one?.transport === "wss") fail(one.attempt);
    const duplicate = h.state.decide(KEY, "same-turn");
    if (duplicate?.transport === "wss") fail(duplicate.attempt, "no-response-event");
    expect(h.state.decide(KEY, "next")).toMatchObject({ transport: "wss", reason: "ws" });

    const atStart = harness();
    const first = atStart.state.decide(KEY, "t1");
    if (first?.transport === "wss") fail(first.attempt);
    atStart.advance(CODEX_WS_COOLDOWN_FAILURE_WINDOW_MS);
    const stale = atStart.state.decide(KEY, "t2");
    expect(stale).toMatchObject({ transport: "wss", reason: "ws" });
    if (stale?.transport === "wss") fail(stale.attempt);
    expect(atStart.state.decide(KEY, "t3")).toMatchObject({ transport: "wss", reason: "ws" });
  });

  test("keeps the preference active for exactly 120 seconds, then claims one probe", () => {
    const h = harness();
    openPreference(h);
    const openedAt = h.now();
    h.advance(CODEX_WS_COOLDOWN_PREFERENCE_MS - 1);
    expect(h.state.decide(KEY, "still-waiting")).toEqual({ transport: "https", reason: "http-preference" });
    h.advance(1);
    expect(h.now() - openedAt).toBe(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    const probe = h.state.decide(KEY, "probe-turn");
    expect(probe).toMatchObject({ transport: "wss", reason: "probe" });
    expect(h.state.decide(KEY, "concurrent")).toEqual({ transport: "https", reason: "probe-active" });
  });

  test("clears failure history on WS recovery and gets no WS evidence from HTTP decisions", () => {
    const h = harness();
    const failure = h.state.decide(KEY, "turn-1");
    if (failure?.transport === "wss") fail(failure.attempt);
    const recovered = h.state.decide(KEY, "turn-2");
    expect(recovered).toMatchObject({ transport: "wss", reason: "ws" });
    if (recovered?.transport === "wss") recovered.attempt.settle("recovered");
    const next = h.state.decide(KEY, "turn-3");
    if (next?.transport === "wss") fail(next.attempt);
    const nextAgain = h.state.decide(KEY, "turn-4");
    expect(nextAgain).toMatchObject({ transport: "wss", reason: "ws" });
    if (nextAgain?.transport === "wss") nextAgain.attempt.settle("recovered");

    openPreference(h);
    expect(h.state.decide(KEY, "http-turn")).toEqual({ transport: "https", reason: "http-preference" });
    expect(h.state.decide(KEY, "http-turn-2")).toEqual({ transport: "https", reason: "http-preference" });
    expect(h.state.snapshot()).toMatchObject({ size: 1, activePreferences: 1, activeLeases: 0 });
  });

  test("releases a neutral probe for the next turn, reopens on failure, and clears on recovery", () => {
    const h = harness();
    const probe = claimProbe(h);
    probe.settle("neutral", { stage: "before-send" });
    const replacement = h.state.decide(KEY, "probe-2");
    expect(replacement).toMatchObject({ transport: "wss", reason: "probe" });
    if (replacement?.transport !== "wss") throw new Error("missing replacement probe");

    // A stale callback from the released probe cannot mutate the replacement generation.
    probe.settle("recovered");
    probe.settle("qualifying-disconnect", { stage: "no-upstream-frame", closeCode: 1011 });
    expect(h.state.decide(KEY, "concurrent")).toEqual({ transport: "https", reason: "probe-active" });

    replacement.attempt.settle("qualifying-disconnect", { stage: "no-upstream-frame", closeCode: 1011 });
    expect(h.state.decide(KEY, "after-failure")).toEqual({ transport: "https", reason: "http-preference" });
    h.advance(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    const healthy = h.state.decide(KEY, "probe-3");
    expect(healthy).toMatchObject({ transport: "wss", reason: "probe" });
    if (healthy?.transport === "wss") healthy.attempt.settle("recovered");
    expect(h.state.decide(KEY, "healthy-next")).toMatchObject({ transport: "wss", reason: "ws" });
    expect(h.state.snapshot().size).toBe(1);
  });

  test("ignores stale completions after replacement", () => {
    const h = harness();
    const stale = h.state.decide(KEY, "stale-normal");
    if (stale?.transport !== "wss") throw new Error("missing stale attempt");
    openPreference(h);
    stale.attempt.settle("recovered");
    expect(h.state.decide(KEY, "during-preference")).toEqual({ transport: "https", reason: "http-preference" });
  });

  test("keeps the preference-to-probe phase after failure history ages out at preference expiry", () => {
    const h = harness();
    const first = h.state.decide(KEY, "aging-1");
    if (first?.transport === "wss") fail(first.attempt);
    h.advance(CODEX_WS_COOLDOWN_FAILURE_WINDOW_MS - 1_000);
    const second = h.state.decide(KEY, "aging-2");
    expect(second).toMatchObject({ transport: "wss", reason: "ws" });
    if (second?.transport === "wss") fail(second.attempt);
    expect(h.state.decide(KEY, "aging-preference")).toEqual({ transport: "https", reason: "http-preference" });

    h.advance(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    const probe = h.state.decide(KEY, "aging-probe");
    expect(probe).toMatchObject({ transport: "wss", reason: "probe" });
    expect(h.state.decide(KEY, "aging-concurrent")).toEqual({ transport: "https", reason: "probe-active" });
  });

  test("claims a replacement exclusive probe after an abandoned probe lease and failure history age out", () => {
    const h = harness();
    openPreference(h);
    h.advance(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    const firstProbe = h.state.decide(KEY, "stale-probe");
    expect(firstProbe).toMatchObject({ transport: "wss", reason: "probe" });
    h.advance(CODEX_WS_COOLDOWN_FAILURE_WINDOW_MS - CODEX_WS_COOLDOWN_PREFERENCE_MS + 1_000);

    const replacement = h.state.decide(KEY, "replacement-probe");
    expect(replacement).toMatchObject({ transport: "wss", reason: "probe" });
    expect(h.state.decide(KEY, "replacement-concurrent")).toEqual({ transport: "https", reason: "probe-active" });
    if (firstProbe?.transport === "wss") firstProbe.attempt.settle("recovered");
    expect(h.state.decide(KEY, "stale-recovery")).toEqual({ transport: "https", reason: "probe-active" });
  });

  test("keeps a live probe exclusive through long streams and activity extension, reclaims abandoned leases at the deadline", () => {
    const h = harness();
    const probe = claimProbe(h);
    h.advance(CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS - 1_000);
    probe.touch();
    h.advance(CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS - 1);
    expect(h.state.decide(KEY, "long-stream")).toEqual({ transport: "https", reason: "probe-active" });
    h.advance(1);
    // The lease now exceeds both the original prelude timeout and the second sliding window.
    expect(h.state.decide(KEY, "touch-expired-reclaimed")).toMatchObject({ transport: "wss", reason: "probe" });

    const abandoned = harness();
    const old = claimProbe(abandoned);
    abandoned.advance(CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS);
    const fresh = abandoned.state.decide(KEY, "replacement");
    expect(fresh).toMatchObject({ transport: "wss", reason: "probe" });
    old.settle("recovered");
    expect(abandoned.state.decide(KEY, "still-exclusive")).toEqual({ transport: "https", reason: "probe-active" });
  });

  test("bounds the map at 512 keys, evicts idle expired records first, and bypasses saturated active keys", () => {
    let now = 0;
    const state = new CodexWsCooldownState({ now: () => now, log: () => {} });
    for (let i = 0; i < CODEX_WS_COOLDOWN_MAX_ROUTES; i += 1) {
      const key = `key-${i}`;
      const first = state.decide(key, `turn-${i}-a`);
      if (first?.transport === "wss") fail(first.attempt);
      const second = state.decide(key, `turn-${i}-b`);
      if (second?.transport === "wss") fail(second.attempt);
      expect(state.decide(key, `turn-${i}-c`)).toEqual({ transport: "https", reason: "http-preference" });
    }
    expect(state.snapshot()).toMatchObject({ size: 512, activePreferences: 512, activeLeases: 0 });
    expect(state.decide("key-overflow", "overflow-turn")).toBeUndefined();

    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    expect(state.decide("key-new", "new-turn")).toMatchObject({ transport: "wss", reason: "ws" });
    expect(state.snapshot().size).toBe(512);
  });

  test("bypasses new keys when every slot holds an active probe lease", () => {
    let now = 0;
    const state = new CodexWsCooldownState({ maxRoutes: 1, now: () => now, log: () => {} });
    const first = state.decide("key-a", "a1");
    if (first?.transport === "wss") fail(first.attempt);
    const second = state.decide("key-a", "a2");
    if (second?.transport === "wss") fail(second.attempt);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const probe = state.decide("key-a", "a-probe");
    expect(probe).toMatchObject({ transport: "wss", reason: "probe" });
    expect(state.decide("key-b", "b1")).toBeUndefined();
    if (probe?.transport === "wss") probe.attempt.settle("neutral");
    expect(state.decide("key-b", "b2")).toMatchObject({ transport: "wss", reason: "ws" });
  });

  test("emits only bounded transport, reason, stage and numeric close code log fields", () => {
    const h = harness();
    const first = h.state.decide(KEY, "log-1");
    if (first?.transport === "wss") {
      first.attempt.settle("qualifying-disconnect", {
        stage: "no-response-event",
        closeCode: "1011" as unknown as number,
      });
    }
    const second = h.state.decide(KEY, "log-2");
    if (second?.transport === "wss") {
      second.attempt.settle("qualifying-disconnect", { stage: "no-upstream-frame", closeCode: 1011 });
    }
    expect(h.state.decide(KEY, "log-3")).toEqual({ transport: "https", reason: "http-preference" });

    const allowedReasons = new Set([
      "http-preference", "probe-active", "probe", "ws", "recovered",
      "qualifying-disconnect", "cooldown-opened", "probe-failed", "neutral",
    ]);
    const allowedStages = new Set(["before-send", "no-upstream-frame", "no-response-event", "after-response-started"]);
    for (const entry of h.logs) {
      expect(Object.keys(entry).every(key => ["transport", "reason", "stage", "closeCode"].includes(key))).toBe(true);
      expect(["https", "wss"]).toContain(entry.transport);
      expect(allowedReasons.has(entry.reason)).toBe(true);
      if (entry.stage !== undefined) expect(allowedStages.has(entry.stage)).toBe(true);
      if (entry.closeCode !== undefined) expect(Number.isSafeInteger(entry.closeCode)).toBe(true);
      expect(JSON.stringify(entry)).not.toContain(KEY);
      expect(JSON.stringify(entry)).not.toContain("1011\"");
    }
    const withStage = h.logs.find(entry => entry.stage === "no-upstream-frame");
    expect(withStage).toEqual({ transport: "wss", reason: "cooldown-opened", stage: "no-upstream-frame", closeCode: 1011 });
    expect(h.logs.find(entry => entry.reason === "qualifying-disconnect")).toEqual({
      transport: "wss", reason: "qualifying-disconnect", stage: "no-response-event",
    });
  });
});

describe("codex WebSocket cooldown identity and provider gating", () => {
  test("requires the opt-in flag, canonical pooled identity, canonical destination, and a viable complete HTTP body", () => {
    const h = harness();
    const base = {
      provider: canonicalProvider(),
      providerName: "openai",
      url: CODEX_RESPONSES_HTTP_URL,
      accountId: "pool-account-a",
      egress: inheritEgress,
      body: validBody,
      state: h.state,
    };
    const decided = decideCodexWsCooldown(base);
    expect(decided).toMatchObject({ transport: "wss", reason: "ws" });

    expect(decideCodexWsCooldown({ ...base, provider: canonicalProvider({ upstreamWebsocketCooldown: false }) })).toBeUndefined();
    expect(decideCodexWsCooldown({ ...base, provider: canonicalProvider({ upstreamWebsocketCooldown: undefined }) })).toBeUndefined();
    expect(decideCodexWsCooldown({ ...base, provider: canonicalProvider({ baseUrl: "https://gateway.example/v1" }) })).toBeUndefined();
    expect(decideCodexWsCooldown({ ...base, provider: canonicalProvider({ authMode: "key" }) })).toBeUndefined();
    expect(decideCodexWsCooldown({ ...base, provider: canonicalProvider({ codexAccountMode: "direct" }) })).toBeUndefined();
    expect(decideCodexWsCooldown({ ...base, url: CODEX_RESPONSES_WS_URL })).toBeUndefined();
    expect(decideCodexWsCooldown({ ...base, accountId: null })).toBeUndefined();
    expect(decideCodexWsCooldown({ ...base, accountId: "" })).toBeUndefined();
    expect(decideCodexWsCooldown({ ...base, egress: directEgress })).toBeUndefined();
    expect(codexWsCooldownRouteKey({ ...base, provider: canonicalProvider({ codexAccountMode: "direct" }) })).toBeUndefined();

    expect(isViableCodexWsCooldownHttpBody(validBody)).toBe(true);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", input: "x" }))).toBe(false);
    expect(isViableCodexWsCooldownHttpBody("not json")).toBe(false);
    expect(isViableCodexWsCooldownHttpBody(new Blob(["x"]) as unknown as string)).toBe(false);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", stream: true, input: "x", stream_id: "lane" }))).toBe(false);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", stream: true, input: "x", previous_response_id: "resp" }))).toBe(false);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", stream: true, input: "x", conversation: "conv" }))).toBe(false);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", stream: true, input: "x", generate: false }))).toBe(false);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", stream: true, input: "x", background: true }))).toBe(false);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", stream: true, input: "x", background: false }))).toBe(true);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", stream: true, input: "x", type: "response.create" }))).toBe(false);
    expect(isViableCodexWsCooldownHttpBody(JSON.stringify({ model: "m", stream: true, input: "x", previous_response_id: null }))).toBe(true);
  });

  test("keys by opaque account, canonical destination and effective egress", () => {
    const saved = { HTTPS_PROXY: process.env.HTTPS_PROXY, https_proxy: process.env.https_proxy, ALL_PROXY: process.env.ALL_PROXY, all_proxy: process.env.all_proxy, NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    delete process.env.HTTPS_PROXY; delete process.env.https_proxy; delete process.env.ALL_PROXY; delete process.env.all_proxy; delete process.env.NO_PROXY; delete process.env.no_proxy;
    try {
      const base = {
        provider: canonicalProvider(),
        providerName: "openai",
        url: CODEX_RESPONSES_HTTP_URL,
        accountId: "opaque-account-a",
        egress: inheritEgress,
      };
      const direct = codexWsCooldownRouteKey(base);
      expect(direct).toBeString();
      expect(direct).not.toContain("opaque-account-a");
      expect(codexWsCooldownRouteKey({ ...base })).toBe(direct);
      expect(codexWsCooldownRouteKey({ ...base, accountId: "opaque-account-b" })).not.toBe(direct);
      const proxyKey = codexWsCooldownRouteKey({
        ...base,
        egress: { kind: "proxy", proxyUrl: "http://user:secret@127.0.0.1:8080", transport: "http" },
        explicitWsProxy: "http://user:secret@127.0.0.1:8080",
      });
      expect(proxyKey).toBeString();
      expect(proxyKey).not.toBe(direct);
      expect(proxyKey).not.toContain("secret");

      process.env.HTTPS_PROXY = "http://127.0.0.1:18080";
      const envProxyKey = codexWsCooldownRouteKey(base);
      expect(envProxyKey).toBeString();
      expect(envProxyKey).not.toBe(direct);
      expect(envProxyKey).not.toContain("18080");

      process.env.NO_PROXY = "chatgpt.com";
      expect(codexWsCooldownRouteKey(base)).toBe(direct);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("freezes the transport decision per logical submission and route", () => {
    const h = harness();
    const provider = canonicalProvider();
    const input = {
      provider,
      providerName: "openai",
      url: CODEX_RESPONSES_HTTP_URL,
      accountId: "account-a",
      egress: inheritEgress,
      body: validBody,
      state: h.state,
    };
    const submission = createCodexWsCooldownSubmission();
    const routeKey = codexWsCooldownRouteKey(input)!;
    const first = decideCodexWsCooldown({ ...input, submission });
    expect(first).toMatchObject({ transport: "wss", reason: "ws" });
    if (first?.transport === "wss") first.attempt.settle("recovered");
    openPreference(h, routeKey);
    expect(h.state.decide(routeKey, "other-turn")).toEqual({ transport: "https", reason: "http-preference" });
    expect(decideCodexWsCooldown({ ...input, submission })).toMatchObject({ transport: "wss" });
    expect(decideCodexWsCooldown({ ...input, accountId: "account-b", submission })).toMatchObject({ transport: "wss", reason: "ws" });

    const httpSubmission = createCodexWsCooldownSubmission();
    const httpDecision = decideCodexWsCooldown({ ...input, submission: httpSubmission });
    expect(httpDecision).toEqual({ transport: "https", reason: "http-preference" });
    h.advance(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    expect(decideCodexWsCooldown({ ...input, submission: httpSubmission })).toEqual({ transport: "https", reason: "http-preference" });
    expect(decideCodexWsCooldown({ ...input, provider: canonicalProvider({ upstreamWebsocketCooldown: false }) })).toBeUndefined();
  });
});
