import { createHmac, randomBytes } from "node:crypto";
import type { OcxProviderConfig } from "../../types";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-forward-destination";
import { providerEgressIsExplicit, type ProviderEgress } from "../../lib/provider-egress";
import { resolveProxyRoute } from "../../lib/proxy-env";
import { CODEX_RESPONSES_HTTP_URL, CODEX_RESPONSES_WS_URL } from "./codex-ws-request";
import { CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS } from "./codex-ws-wire";

/**
 * Process-local transport preference for canonical pooled Codex requests after repeated
 * upstream WebSocket disconnects. No timers, persistence or account identifiers leave this
 * module: the map key is a process-keyed digest of the selected account partition, canonical
 * destination and effective egress partition.
 */
export const CODEX_WS_COOLDOWN_FAILURE_THRESHOLD = 2;
export const CODEX_WS_COOLDOWN_FAILURE_WINDOW_MS = 300_000;
export const CODEX_WS_COOLDOWN_PREFERENCE_MS = 120_000;
export const CODEX_WS_COOLDOWN_MAX_ROUTES = 512;
export const CODEX_WS_COOLDOWN_PROBE_LEASE_MS = CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS;

export type CodexWsCooldownStage =
  | "before-send"
  | "no-upstream-frame"
  | "no-response-event"
  | "after-response-started";
export type CodexWsCooldownOutcome = "recovered" | "qualifying-disconnect" | "neutral";
export type CodexWsCooldownLogReason =
  | "http-preference"
  | "probe-active"
  | "probe"
  | "ws"
  | "recovered"
  | "qualifying-disconnect"
  | "cooldown-opened"
  | "probe-failed"
  | "neutral";
export type CodexWsCooldownTransport = "https" | "wss";

export interface CodexWsCooldownLogFields {
  transport: CodexWsCooldownTransport;
  reason: CodexWsCooldownLogReason;
  stage?: CodexWsCooldownStage;
  closeCode?: number;
}

export interface CodexWsCooldownSettlementInfo {
  stage?: CodexWsCooldownStage;
  closeCode?: number;
}

export interface CodexWsCooldownExchange {
  touch(): void;
  settle(outcome: CodexWsCooldownOutcome, info?: CodexWsCooldownSettlementInfo): void;
  settleNeutral(): void;
}

export interface CodexWsCooldownAttempt extends CodexWsCooldownExchange {
  readonly transport: "wss";
  readonly reason: "ws" | "probe";
  readonly generation: number;
  readonly settled: boolean;
}

export type CodexWsCooldownHttpReason = "http-preference" | "probe-active";
export type CodexWsCooldownDecision =
  | { transport: "https"; reason: CodexWsCooldownHttpReason }
  | { transport: "wss"; reason: "ws" | "probe"; attempt: CodexWsCooldownAttempt };

interface FrozenDecision {
  transport: "https" | "wss";
  reason: CodexWsCooldownHttpReason | "ws" | "probe";
  turnId: string;
}

export interface CodexWsCooldownSubmission {
  readonly decisions: Map<string, FrozenDecision>;
}

export function createCodexWsCooldownSubmission(): CodexWsCooldownSubmission {
  return { decisions: new Map() };
}

const STAGES = new Set<CodexWsCooldownStage>([
  "before-send", "no-upstream-frame", "no-response-event", "after-response-started",
]);
const REASONS = new Set<CodexWsCooldownLogReason>([
  "http-preference", "probe-active", "probe", "ws", "recovered",
  "qualifying-disconnect", "cooldown-opened", "probe-failed", "neutral",
]);

function defaultLog(fields: CodexWsCooldownLogFields): void {
  console.warn(`[codex-ws-cooldown] ${JSON.stringify(fields)}`);
}

let processKey: Buffer | undefined;
function digest(input: unknown): string {
  processKey ??= randomBytes(32);
  return createHmac("sha256", processKey).update(JSON.stringify(input)).digest("hex");
}

export interface CodexWsCooldownIdentityInput {
  provider: Pick<OcxProviderConfig, "adapter" | "authMode" | "baseUrl" | "proxy" | "noProxy" | "codexAccountMode" | "upstreamWebsocketCooldown">;
  providerName: string;
  url: string;
  accountId: string | null | undefined;
  egress: ProviderEgress;
  explicitWsProxy?: string;
  /** Final planned dial destination and resolved proxy, after plugin rewrites. */
  dialIdentity?: { url: string; proxy?: string };
}

/**
 * Opaque route key: account partition, canonical destination and effective egress partition.
 * When the final WebSocket dial has been planned, the partition is derived from that actual
 * rewritten destination and resolved proxy so two plugin-selected sidecars never share state.
 * Otherwise inherited direct egress is the real-pool route and must qualify, so `inherit`
 * resolves through the same proxy environment the WS dial uses. Any unavailable component
 * returns undefined and bypasses the policy.
 */
export function codexWsCooldownRouteKey(input: CodexWsCooldownIdentityInput): string | undefined {
  if (input.url !== CODEX_RESPONSES_HTTP_URL) return undefined;
  if (!isCanonicalOpenAiForwardProvider(input.provider)) return undefined;
  if (input.provider.codexAccountMode === "direct") return undefined;
  if (typeof input.accountId !== "string" || input.accountId.length === 0) return undefined;
  if (providerEgressIsExplicit(input.egress) && input.explicitWsProxy === undefined) return undefined;
  let egressPartition: string | undefined;
  if (input.dialIdentity !== undefined) {
    const dialUrl = input.dialIdentity.url;
    if (typeof dialUrl !== "string" || dialUrl.length === 0) return undefined;
    let parsedDial: URL;
    try { parsedDial = new URL(dialUrl); } catch { return undefined; }
    if (parsedDial.protocol !== "ws:" && parsedDial.protocol !== "wss:") return undefined;
    const dialProxy = input.dialIdentity.proxy;
    if (dialProxy !== undefined && (typeof dialProxy !== "string" || dialProxy.length === 0)) return undefined;
    egressPartition = `dial:${digest([parsedDial.toString(), dialProxy ?? null])}`;
  } else if (input.explicitWsProxy !== undefined) {
    if (input.egress.kind !== "proxy" || input.egress.transport !== "http") return undefined;
    egressPartition = `proxy:http:${digest(input.explicitWsProxy)}`;
  } else if (input.egress.kind === "inherit") {
    let route;
    try {
      route = resolveProxyRoute(new URL(CODEX_RESPONSES_WS_URL));
    } catch {
      return undefined;
    }
    if (route.kind === "direct") egressPartition = "direct";
    else if (route.kind === "proxy") egressPartition = `proxy:http:${digest(route.proxy)}`;
    else return undefined;
  } else {
    return undefined;
  }
  const accountPartition = digest(["account", input.accountId]);
  return digest(["codex-ws-cooldown-route", accountPartition, input.url, egressPartition]);
}

/**
 * A complete HTTP/SSE body can replace the WebSocket create frame only when it is the ordinary
 * streaming Responses create. Native continuations, lanes, warmups and already-framed WS
 * creates have no equivalent HTTP request and keep their WebSocket transport.
 */
export function isViableCodexWsCooldownHttpBody(body: BodyInit | null | undefined): boolean {
  if (typeof body !== "string") return false;
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return false; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (record.stream !== true) return false;
  if (Object.hasOwn(record, "stream_id")) return false;
  if (record.previous_response_id != null) return false;
  if (record.conversation != null) return false;
  if (Object.hasOwn(record, "generate")) return false;
  if (record.background === true) return false;
  if (record.type === "response.create") return false;
  return true;
}

interface FailureEntry { turnId: string; at: number }
interface ProbeLease { token: object; generation: number; expiresAt: number }
interface RouteRecord {
  generation: number;
  failures: FailureEntry[];
  preferenceUntil: number;
  /** True from the moment a preference opens until recovery clears the route, independent of failure age. */
  probeRequired: boolean;
  probe?: ProbeLease;
  lastTouchedAt: number;
}

export interface CodexWsCooldownStateOptions {
  now?: () => number;
  maxRoutes?: number;
  leaseMs?: number;
  log?: (fields: CodexWsCooldownLogFields) => void;
}

export interface CodexWsCooldownSnapshot {
  size: number;
  activePreferences: number;
  activeLeases: number;
}

export class CodexWsCooldownAttemptImpl implements CodexWsCooldownAttempt {
  readonly transport = "wss" as const;
  private done = false;

  constructor(
    private readonly state: CodexWsCooldownState,
    readonly key: string,
    readonly record: RouteRecord | undefined,
    readonly generation: number,
    readonly turnId: string,
    readonly reason: "ws" | "probe",
    readonly probeToken: object | undefined,
    readonly detached: boolean,
  ) {}

  get settled(): boolean { return this.done; }

  touch(): void {
    if (this.done || this.detached || !this.record || this.reason !== "probe" || !this.probeToken) return;
    this.state.touchProbe(this.key, this.record, this.generation, this.probeToken);
  }

  settle(outcome: CodexWsCooldownOutcome, info?: CodexWsCooldownSettlementInfo): void {
    if (this.done) return;
    this.done = true;
    if (this.detached || !this.record) return;
    this.state.settleAttempt(this.key, this.record, this.generation, this.turnId, this.reason, this.probeToken, outcome, info);
  }

  settleNeutral(): void {
    this.settle("neutral");
  }
}

export class CodexWsCooldownState {
  private readonly records = new Map<string, RouteRecord>();
  private readonly maxRoutes: number;
  private readonly leaseMs: number;
  private readonly log: (fields: CodexWsCooldownLogFields) => void;
  private now: () => number;

  constructor(options: CodexWsCooldownStateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxRoutes = options.maxRoutes ?? CODEX_WS_COOLDOWN_MAX_ROUTES;
    this.leaseMs = options.leaseMs ?? CODEX_WS_COOLDOWN_PROBE_LEASE_MS;
    this.log = options.log ?? defaultLog;
  }

  setNow(now: () => number): void {
    this.now = now;
  }

  reset(): void {
    this.records.clear();
  }

  snapshot(): CodexWsCooldownSnapshot {
    const now = this.now();
    let activePreferences = 0;
    let activeLeases = 0;
    for (const record of this.records.values()) {
      if (record.preferenceUntil > now) activePreferences += 1;
      if (record.probe && now < record.probe.expiresAt) activeLeases += 1;
    }
    return { size: this.records.size, activePreferences, activeLeases };
  }

  logSelection(transport: CodexWsCooldownTransport, reason: CodexWsCooldownHttpReason | "ws" | "probe"): void {
    this.emit({ transport, reason });
  }

  decide(key: string, turnId: string): CodexWsCooldownDecision | undefined {
    const now = this.now();
    let record = this.records.get(key);
    if (!record) {
      record = this.ensureRecord(key, now);
      if (!record) return undefined;
      const attempt = this.beginNormal(key, record, turnId);
      this.emit({ transport: "wss", reason: "ws" });
      return { transport: "wss", reason: "ws", attempt };
    }
    record.lastTouchedAt = now;
    this.pruneFailures(record, now);
    if (record.preferenceUntil > now) {
      this.emit({ transport: "https", reason: "http-preference" });
      return { transport: "https", reason: "http-preference" };
    }
    this.reclaimExpiredProbe(record, now);
    if (record.probe) {
      this.emit({ transport: "https", reason: "probe-active" });
      return { transport: "https", reason: "probe-active" };
    }
    if (record.probeRequired || record.failures.length >= CODEX_WS_COOLDOWN_FAILURE_THRESHOLD) {
      const attempt = this.claimProbe(key, record, turnId, now);
      this.emit({ transport: "wss", reason: "probe" });
      return { transport: "wss", reason: "probe", attempt };
    }
    record.preferenceUntil = 0;
    const attempt = this.beginNormal(key, record, turnId);
    this.emit({ transport: "wss", reason: "ws" });
    return { transport: "wss", reason: "ws", attempt };
  }

  /**
   * A logical submission's internal retry keeps its frozen WebSocket transport decision.
   * It must not steal a probe another turn currently holds, or mutate a state generation that
   * replaced the decision; in those cases the attempt is detached and observation-free.
   */
  frozenWs(key: string, turnId: string): { transport: "wss"; reason: "ws" | "probe"; attempt: CodexWsCooldownAttempt } {
    const now = this.now();
    let record = this.records.get(key);
    if (!record) {
      record = this.ensureRecord(key, now);
      if (!record) {
        this.emit({ transport: "wss", reason: "ws" });
        return { transport: "wss", reason: "ws", attempt: this.detachedAttempt(key, turnId) };
      }
    } else {
      record.lastTouchedAt = now;
      this.pruneFailures(record, now);
      if (record.preferenceUntil > now) {
        this.emit({ transport: "wss", reason: "ws" });
        return { transport: "wss", reason: "ws", attempt: this.detachedAttempt(key, turnId) };
      }
      this.reclaimExpiredProbe(record, now);
      if (record.probe) {
        this.emit({ transport: "wss", reason: "ws" });
        return { transport: "wss", reason: "ws", attempt: this.detachedAttempt(key, turnId) };
      }
    }
    if (record.probeRequired || record.failures.length >= CODEX_WS_COOLDOWN_FAILURE_THRESHOLD) {
      const attempt = this.claimProbe(key, record, turnId, now);
      this.emit({ transport: "wss", reason: "probe" });
      return { transport: "wss", reason: "probe", attempt };
    }
    record.preferenceUntil = 0;
    const attempt = this.beginNormal(key, record, turnId);
    this.emit({ transport: "wss", reason: "ws" });
    return { transport: "wss", reason: "ws", attempt };
  }

  private detachedAttempt(key: string, turnId: string): CodexWsCooldownAttempt {
    return new CodexWsCooldownAttemptImpl(this, key, undefined, 0, turnId, "ws", undefined, true);
  }

  private beginNormal(key: string, record: RouteRecord, turnId: string): CodexWsCooldownAttempt {
    return new CodexWsCooldownAttemptImpl(this, key, record, record.generation, turnId, "ws", undefined, false);
  }

  private claimProbe(key: string, record: RouteRecord, turnId: string, now: number): CodexWsCooldownAttempt {
    record.generation += 1;
    const token = {};
    record.probe = { token, generation: record.generation, expiresAt: now + this.leaseMs };
    return new CodexWsCooldownAttemptImpl(this, key, record, record.generation, turnId, "probe", token, false);
  }

  private ensureRecord(key: string, now: number): RouteRecord | undefined {
    if (this.records.size >= this.maxRoutes) {
      const idleExpired: Array<[string, RouteRecord]> = [];
      for (const [candidateKey, record] of this.records) {
        if (record.probe && now < record.probe.expiresAt) continue;
        if (record.preferenceUntil > now) continue;
        idleExpired.push([candidateKey, record]);
      }
      idleExpired.sort((left, right) => left[1].lastTouchedAt - right[1].lastTouchedAt);
      for (const [candidateKey] of idleExpired) {
        if (this.records.size < this.maxRoutes) break;
        this.records.delete(candidateKey);
      }
      if (this.records.size >= this.maxRoutes) return undefined;
    }
    const record: RouteRecord = { generation: 0, failures: [], preferenceUntil: 0, probeRequired: false, lastTouchedAt: now };
    this.records.set(key, record);
    return record;
  }

  private pruneFailures(record: RouteRecord, now: number): void {
    record.failures = record.failures.filter(entry => now - entry.at < CODEX_WS_COOLDOWN_FAILURE_WINDOW_MS);
  }

  private reclaimExpiredProbe(record: RouteRecord, now: number): void {
    if (!record.probe || now < record.probe.expiresAt) return;
    record.probe = undefined;
    record.generation += 1;
  }

  private recordFailure(record: RouteRecord, turnId: string, now: number): boolean {
    this.pruneFailures(record, now);
    if (!record.failures.some(entry => entry.turnId === turnId)) {
      record.failures.push({ turnId, at: now });
    }
    if (record.failures.length > CODEX_WS_COOLDOWN_FAILURE_THRESHOLD) {
      record.failures.splice(0, record.failures.length - CODEX_WS_COOLDOWN_FAILURE_THRESHOLD);
    }
    return record.failures.length >= CODEX_WS_COOLDOWN_FAILURE_THRESHOLD;
  }

  touchProbe(key: string, record: RouteRecord, generation: number, token: object): void {
    const current = this.records.get(key);
    if (current !== record || record.generation !== generation) return;
    if (!record.probe || record.probe.token !== token || record.probe.generation !== generation) return;
    const now = this.now();
    record.probe.expiresAt = now + this.leaseMs;
    record.lastTouchedAt = now;
  }

  settleAttempt(
    key: string,
    record: RouteRecord,
    generation: number,
    turnId: string,
    kind: "ws" | "probe",
    token: object | undefined,
    outcome: CodexWsCooldownOutcome,
    info?: CodexWsCooldownSettlementInfo,
  ): void {
    const current = this.records.get(key);
    if (current !== record || record.generation !== generation) return;
    if (kind === "probe" && (!record.probe || record.probe.token !== token)) return;
    const now = this.now();
    const closeCode = validCloseCode(info?.closeCode);
    const stage = validStage(info?.stage);
    if (outcome === "recovered") {
      this.records.delete(key);
      this.emit({
        transport: "wss", reason: "recovered",
        ...(closeCode !== undefined ? { closeCode } : {}),
      });
      return;
    }
    if (outcome === "neutral") {
      if (kind === "probe") {
        record.probe = undefined;
        record.generation += 1;
      }
      record.lastTouchedAt = now;
      this.emit({
        transport: "wss", reason: "neutral",
        ...(stage !== undefined ? { stage } : {}),
        ...(closeCode !== undefined ? { closeCode } : {}),
      });
      return;
    }
    if (kind === "probe") {
      record.probe = undefined;
      record.generation += 1;
      this.recordFailure(record, turnId, now);
      record.preferenceUntil = now + CODEX_WS_COOLDOWN_PREFERENCE_MS;
      record.probeRequired = true;
      this.emit({
        transport: "wss", reason: "probe-failed",
        ...(stage !== undefined ? { stage } : {}),
        ...(closeCode !== undefined ? { closeCode } : {}),
      });
      return;
    }
    const opened = this.recordFailure(record, turnId, now);
    if (opened) {
      record.preferenceUntil = now + CODEX_WS_COOLDOWN_PREFERENCE_MS;
      record.probeRequired = true;
      record.generation += 1;
      this.emit({
        transport: "wss", reason: "cooldown-opened",
        ...(stage !== undefined ? { stage } : {}),
        ...(closeCode !== undefined ? { closeCode } : {}),
      });
    } else {
      this.emit({
        transport: "wss", reason: "qualifying-disconnect",
        ...(stage !== undefined ? { stage } : {}),
        ...(closeCode !== undefined ? { closeCode } : {}),
      });
    }
  }

  private emit(fields: CodexWsCooldownLogFields): void {
    const reason = REASONS.has(fields.reason) ? fields.reason : undefined;
    if (!reason) return;
    const bounded: CodexWsCooldownLogFields = { transport: fields.transport, reason };
    const stage = validStage(fields.stage);
    if (stage !== undefined) bounded.stage = stage;
    const closeCode = validCloseCode(fields.closeCode);
    if (closeCode !== undefined) bounded.closeCode = closeCode;
    try { this.log(bounded); } catch { /* observation must not affect the turn */ }
  }
}

function validStage(value: unknown): CodexWsCooldownStage | undefined {
  return typeof value === "string" && STAGES.has(value as CodexWsCooldownStage)
    ? value as CodexWsCooldownStage
    : undefined;
}

function validCloseCode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 65_535
    ? value
    : undefined;
}

let defaultState = new CodexWsCooldownState();
let turnSequence = 0;

function nextTurnId(): string {
  turnSequence += 1;
  return `codex-ws-cooldown-turn-${turnSequence}`;
}

export interface CodexWsCooldownDecisionInput extends CodexWsCooldownIdentityInput {
  body: BodyInit | null | undefined;
  submission?: CodexWsCooldownSubmission;
  state?: CodexWsCooldownState;
}

export function decideCodexWsCooldown(input: CodexWsCooldownDecisionInput): CodexWsCooldownDecision | undefined {
  if (input.provider.upstreamWebsocketCooldown !== true) return undefined;
  if (input.provider.codexAccountMode === "direct") return undefined;
  if (!isViableCodexWsCooldownHttpBody(input.body)) return undefined;
  const key = codexWsCooldownRouteKey(input);
  if (!key) return undefined;
  const state = input.state ?? defaultState;
  const submission = input.submission;
  if (submission) {
    const cached = submission.decisions.get(key);
    if (cached) {
      if (cached.transport === "https") {
        const reason = cached.reason as CodexWsCooldownHttpReason;
        state.logSelection("https", reason);
        return { transport: "https", reason };
      }
      const decision = state.frozenWs(key, cached.turnId);
      if (decision.reason !== cached.reason) {
        submission.decisions.set(key, { ...cached, reason: decision.reason });
      }
      return decision;
    }
    const turnId = nextTurnId();
    const decision = state.decide(key, turnId);
    if (!decision) return undefined;
    submission.decisions.set(key, { transport: decision.transport, reason: decision.reason, turnId });
    return decision;
  }
  return state.decide(key, nextTurnId());
}

export function __resetCodexWsCooldownForTests(now?: () => number): void {
  defaultState = new CodexWsCooldownState(now ? { now } : {});
}

export function __setCodexWsCooldownClockForTests(now?: () => number): void {
  defaultState.setNow(now ?? Date.now);
}

export function __codexWsCooldownSnapshotForTests(): CodexWsCooldownSnapshot {
  return defaultState.snapshot();
}
