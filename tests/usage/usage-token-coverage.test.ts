import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getUsageAggregate, resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";
import { parseHubUsage } from "../../src/remote/hub-usage";
import { foldUsageAppRows } from "../../src/usage/app-breakdown";
import { resetUsageReadCacheForTests, type PersistedUsageEntry } from "../../src/usage/log";
import { createUsageSummaryAccumulator, summarizeUsage } from "../../src/usage/summary";

const NOW = Date.UTC(2026, 5, 28, 12, 0, 0);

function entry(overrides: Partial<PersistedUsageEntry> & { ts?: number }): PersistedUsageEntry {
  const { ts = NOW, ...rest } = overrides;
  return {
    requestId: rest.requestId ?? `req-${ts}`,
    timestamp: ts,
    provider: rest.provider ?? "custom-images",
    model: rest.model ?? "gpt-image-2",
    status: rest.status ?? 200,
    durationMs: rest.durationMs ?? 10,
    usageStatus: rest.usageStatus ?? "unreported",
    ...(rest.surface ? { surface: rest.surface } : {}),
    ...(rest.accountLogLabel ? { accountLogLabel: rest.accountLogLabel } : {}),
    ...(rest.client ? { client: rest.client } : {}),
    ...(rest.usage ? { usage: rest.usage } : {}),
    ...(rest.totalTokens !== undefined ? { totalTokens: rest.totalTokens } : {}),
    ...(rest.attempts ? { attempts: rest.attempts } : {}),
  };
}

function attempt(
  ordinal: number,
  overrides: Partial<NonNullable<PersistedUsageEntry["attempts"]>[number]>,
): NonNullable<PersistedUsageEntry["attempts"]>[number] {
  return {
    ordinal,
    provider: "custom-images",
    model: "gpt-image-2",
    adapter: "openai-responses",
    status: 200,
    durationMs: 10,
    sendCount: 1,
    recoveryKinds: [],
    usageStatus: "reported",
    ...overrides,
  } as NonNullable<PersistedUsageEntry["attempts"]>[number];
}

describe("token display coverage", () => {
  test("unknown, measured zero, and mixed rows keep their own coverage counts", () => {
    const unknown = entry({ requestId: "unknown", usageStatus: "unreported" });
    const zero = entry({
      requestId: "zero",
      usageStatus: "reported",
      usage: { inputTokens: 0, outputTokens: 0 },
      totalTokens: 0,
    });
    const mixed = summarizeUsage([
      entry({ requestId: "reported", usageStatus: "reported", totalTokens: 12 }),
      entry({ requestId: "missing", ts: NOW + 1, usageStatus: "unreported" }),
      entry({
        requestId: "zero-in-mixed",
        ts: NOW + 2,
        usageStatus: "reported",
        usage: { inputTokens: 0, outputTokens: 0 },
        totalTokens: 0,
      }),
    ], "all", NOW);

    const singleUnknown = summarizeUsage([unknown], "all", NOW);
    expect(singleUnknown.summary.totalTokens).toBe(0);
    expect(singleUnknown.summary.tokenCoverage).toEqual({ measured: 0, total: 1 });
    expect(singleUnknown.days[0]?.totalTokens).toBe(0);
    expect(singleUnknown.days[0]?.tokenCoverage).toEqual({ measured: 0, total: 1 });
    expect(singleUnknown.days[0]?.models[0]?.totalTokens).toBe(0);
    expect(singleUnknown.days[0]?.models[0]?.tokenCoverage).toEqual({ measured: 0, total: 1 });

    const singleZero = summarizeUsage([zero], "all", NOW);
    expect(singleZero.summary.totalTokens).toBe(0);
    expect(singleZero.summary.tokenCoverage).toEqual({ measured: 1, total: 1 });
    expect(singleZero.days[0]?.tokenCoverage).toEqual({ measured: 1, total: 1 });
    expect(singleZero.days[0]?.models[0]?.tokenCoverage).toEqual({ measured: 1, total: 1 });

    expect(mixed.summary.totalTokens).toBe(12);
    expect(mixed.summary.tokenCoverage).toEqual({ measured: 2, total: 3 });
    const day = mixed.days.find(row => row.requests === 3)!;
    expect(day.totalTokens).toBe(12);
    expect(day.tokenCoverage).toEqual({ measured: 2, total: 3 });
    expect(day.models[0]).toMatchObject({
      model: "gpt-image-2",
      requests: 3,
      attemptCount: 3,
      totalTokens: 12,
      tokenCoverage: { measured: 2, total: 3 },
    });
    expect(mixed.models[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
    expect(mixed.providers[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
    expect(mixed.apps[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
  });

  test("total-only reported usage contributes to day subtotal and coverage without an input/output split", () => {
    const rows = [
      entry({ requestId: "total-only", client: "codex_cli", accountLogLabel: "main", usageStatus: "reported", totalTokens: 12 }),
      entry({ requestId: "unreported", ts: NOW + 1, client: "codex_cli", accountLogLabel: "main", usageStatus: "unreported" }),
      entry({
        requestId: "measured-zero",
        ts: NOW + 2,
        client: "codex_cli",
        accountLogLabel: "main",
        usageStatus: "reported",
        usage: { inputTokens: 0, outputTokens: 0 },
        totalTokens: 0,
      }),
    ];
    const sum = summarizeUsage(rows, "all", NOW);

    expect(sum.summary).toMatchObject({
      requests: 3,
      totalTokens: 12,
      inputTokens: 0,
      outputTokens: 0,
      unpricedRequests: 2,
      unmeteredRequests: 1,
      tokenCoverage: { measured: 2, total: 3 },
    });
    const day = sum.days.find(row => row.requests === 3)!;
    expect(day).toMatchObject({
      totalTokens: 12,
      measuredRequests: 2,
      tokenCoverage: { measured: 2, total: 3 },
    });
    expect(day.models[0]).toMatchObject({
      model: "gpt-image-2",
      requests: 3,
      attemptCount: 3,
      totalTokens: 12,
      tokenCoverage: { measured: 2, total: 3 },
    });
    expect(sum.models[0]).toMatchObject({
      model: "gpt-image-2",
      requests: 3,
      attemptCount: 3,
      totalTokens: 12,
      tokenCoverage: { measured: 2, total: 3 },
    });
    expect(sum.providers[0]).toMatchObject({
      provider: "custom-images",
      requests: 3,
      attemptCount: 3,
      totalTokens: 12,
      tokenCoverage: { measured: 2, total: 3 },
    });

    expect(sum.accounts[0]).toMatchObject({
      accountLogLabel: "main",
      requests: 3,
      attemptCount: 3,
      measuredAttempts: 2,
      unmeteredAttempts: 1,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 12,
      tokenCoverage: { measured: 2, total: 3 },
      unpricedAttempts: 2,
    });
    expect(sum.apps[0]).toMatchObject({
      client: "codex",
      requests: 3,
      totalTokens: 12,
      tokenCoverage: { measured: 2, total: 3 },
    });
  });

  test("total-only zero is measured identically across every breakdown", () => {
    const sum = summarizeUsage([
      entry({
        requestId: "total-only-zero",
        client: "codex_cli",
        accountLogLabel: "main",
        usageStatus: "reported",
        totalTokens: 0,
      }),
    ], "all", NOW);

    expect(sum.summary).toMatchObject({
      requests: 1,
      totalTokens: 0,
      tokenCoverage: { measured: 1, total: 1 },
      unmeteredRequests: 0,
      unpricedRequests: 1,
    });
    const day = sum.days.find(row => row.requests === 1)!;
    expect(day).toMatchObject({ totalTokens: 0, tokenCoverage: { measured: 1, total: 1 } });
    expect(day.models[0]).toMatchObject({
      model: "gpt-image-2",
      requests: 1,
      attemptCount: 1,
      totalTokens: 0,
      tokenCoverage: { measured: 1, total: 1 },
    });
    for (const row of [sum.models[0], sum.providers[0], sum.apps[0], sum.accounts[0]]) {
      expect(row).toMatchObject({
        totalTokens: 0,
        tokenCoverage: { measured: 1, total: 1 },
      });
    }
    expect(sum.accounts[0]).toMatchObject({
      measuredAttempts: 1,
      unmeteredAttempts: 0,
      unpricedAttempts: 1,
    });
  });

  test("unreported numeric totals stay in every breakdown while coverage stays zero", () => {
    const sum = summarizeUsage([
      entry({
        requestId: "unreported-usage",
        client: "codex_cli",
        accountLogLabel: "main",
        usageStatus: "unreported",
        usage: { inputTokens: 5, outputTokens: 5 },
        totalTokens: 10,
      }),
      entry({
        requestId: "unreported-total-only",
        ts: NOW + 1,
        client: "codex_cli",
        accountLogLabel: "main",
        usageStatus: "unreported",
        totalTokens: 7,
      }),
    ], "all", NOW);

    expect(sum.summary).toMatchObject({
      requests: 2,
      totalTokens: 17,
      tokenCoverage: { measured: 0, total: 2 },
      unmeteredRequests: 2,
    });
    const day = sum.days.find(row => row.requests === 2)!;
    expect(day).toMatchObject({ totalTokens: 17, tokenCoverage: { measured: 0, total: 2 } });
    expect(day.models[0]).toMatchObject({
      requests: 2,
      attemptCount: 2,
      totalTokens: 17,
      tokenCoverage: { measured: 0, total: 2 },
    });
    for (const row of [sum.models[0], sum.providers[0], sum.apps[0], sum.accounts[0]]) {
      expect(row).toMatchObject({
        totalTokens: 17,
        tokenCoverage: { measured: 0, total: 2 },
      });
    }
    expect(sum.accounts[0]).toMatchObject({
      measuredAttempts: 0,
      unmeteredAttempts: 2,
      totalTokens: 17,
    });
  });

  test("merges coverage across days and retries without changing request counts or ordering", () => {
    const rows = [
      entry({
        requestId: "day-one",
        ts: NOW - 86_400_000,
        provider: "openai",
        model: "gpt-5.5",
        usageStatus: "reported",
        usage: { inputTokens: 5, outputTokens: 5 },
        totalTokens: 10,
      }),
      entry({
        requestId: "day-two",
        ts: NOW,
        provider: "openai",
        model: "gpt-5.5",
        usageStatus: "unreported",
      }),
    ];
    const merged = summarizeUsage(rows, "all", NOW);
    expect(merged.models[0]).toMatchObject({
      requests: 2,
      attemptCount: 2,
      totalTokens: 10,
      tokenCoverage: { measured: 1, total: 2 },
    });
    expect(merged.providers[0]).toMatchObject({ tokenCoverage: { measured: 1, total: 2 } });
    expect(merged.days.map(day => day.tokenCoverage)).toEqual([
      { measured: 1, total: 1 },
      { measured: 0, total: 1 },
    ]);

    const retry = entry({
      requestId: "retry-row",
      usageStatus: "reported",
      usage: { inputTokens: 4, outputTokens: 6 },
      totalTokens: 10,
      attempts: [
        attempt(1, { usageStatus: "reported", usage: { inputTokens: 4, outputTokens: 6 }, totalTokens: 10 }),
        attempt(2, { usageStatus: "unreported", status: 502 }),
      ],
    });
    const retried = summarizeUsage([retry], "all", NOW);
    expect(retried.summary).toMatchObject({
      requests: 1,
      attemptCount: 2,
      totalTokens: 10,
      tokenCoverage: { measured: 1, total: 1 },
    });
    expect(retried.days[0]?.models[0]).toMatchObject({
      requests: 1,
      attemptCount: 2,
      totalTokens: 10,
      tokenCoverage: { measured: 1, total: 2 },
    });
    expect(retried.days[0]?.tokenCoverage).toEqual({ measured: 1, total: 1 });
    expect(retried.accounts).toEqual([]);
  });

  test("keeps overflow rows and model ordering stable while carrying coverage", () => {
    const rows = Array.from({ length: 258 }, (_, index) => entry({
      requestId: `overflow-${index}`,
      ts: NOW + index,
      provider: "openai",
      model: index === 257 ? "tail-rejected" : `model-${String(index).padStart(3, "0")}`,
      usageStatus: "reported",
      totalTokens: index === 257 ? 12 : undefined,
      usage: index === 257 ? undefined : { inputTokens: 0, outputTokens: 0 },
    }));
    const sum = summarizeUsage(rows, "all", NOW);
    const day = sum.days.find(row => row.requests === 258)!;
    expect(day.models).toHaveLength(256);
    const other = day.models.find(model => model.model === "other")!;
    expect(other).toMatchObject({
      requests: 3,
      attemptCount: 3,
      totalTokens: 12,
      tokenCoverage: { measured: 3, total: 3 },
    });
  });

  test("absent legacy coverage stays absent and hub projection accepts optional coverage", () => {
    const legacy = foldUsageAppRows(new Map([["codex", {
      requests: 1, measuredRequests: 0, totalTokens: 0, estimatedCostUsd: 0,
      pricedRequests: 0, unpricedRequests: 0, unmeteredRequests: 1,
    }]]), 0);
    expect(legacy[0]).not.toHaveProperty("tokenCoverage");

    const summary = summarizeUsage([
      entry({ requestId: "total", client: "codex_cli", usageStatus: "reported", totalTokens: 12 }),
      entry({ requestId: "missing", ts: NOW + 1, client: "codex_cli", usageStatus: "unreported" }),
      entry({
        requestId: "zero",
        ts: NOW + 2,
        client: "codex_cli",
        usageStatus: "reported",
        usage: { inputTokens: 0, outputTokens: 0 },
        totalTokens: 0,
      }),
    ], "all", NOW);
    const report = {
      ...summary,
      schemaVersion: 1,
      source: "hub",
      scope: "client",
      filter: { provider: null, model: null, matched: true, comboOverlap: false },
    };
    const parsed = parseHubUsage(report);
    expect(parsed?.summary.tokenCoverage).toEqual({ measured: 2, total: 3 });
    expect(parsed?.days.find(day => day.requests === 3)?.tokenCoverage).toEqual({ measured: 2, total: 3 });
    expect(parsed?.models[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
    expect(parsed?.providers[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
    expect(parsed?.apps?.[0]?.tokenCoverage).toEqual({ measured: 2, total: 3 });

    const legacyReport = structuredClone(report) as Record<string, any>;
    delete legacyReport.summary.tokenCoverage;
    delete legacyReport.days[0].tokenCoverage;
    delete legacyReport.days[0].models[0].tokenCoverage;
    delete legacyReport.models[0].tokenCoverage;
    delete legacyReport.providers[0].tokenCoverage;
    delete legacyReport.apps[0].tokenCoverage;
    const parsedLegacy = parseHubUsage(legacyReport);
    expect(parsedLegacy?.summary).not.toHaveProperty("tokenCoverage");
    expect(parsedLegacy?.days.find(day => day.requests === 3)).not.toHaveProperty("tokenCoverage");
    expect(parsedLegacy?.models[0]).not.toHaveProperty("tokenCoverage");
  });
});

describe("token coverage across aggregate cache reloads", () => {
  let testDir = "";
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    testDir = mkdtempSync(join(tmpdir(), "ocx-token-coverage-"));
    process.env.OPENCODEX_HOME = testDir;
    resetUsageAggregateCacheForTests();
    resetUsageReadCacheForTests();
  });

  afterEach(() => {
    resetUsageAggregateCacheForTests();
    resetUsageReadCacheForTests();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (testDir) rmSync(testDir, { recursive: true, force: true });
  });

  test("cold rebuild and reload return identical token coverage", async () => {
    const rows = [
      entry({ requestId: "total", usageStatus: "reported", totalTokens: 12, accountLogLabel: "main" }),
      entry({ requestId: "missing", ts: NOW + 1, usageStatus: "unreported", accountLogLabel: "main" }),
      entry({
        requestId: "zero",
        ts: NOW + 2,
        usageStatus: "reported",
        usage: { inputTokens: 0, outputTokens: 0 },
        totalTokens: 0,
        accountLogLabel: "main",
      }),
    ];
    writeFileSync(join(testDir, "usage.jsonl"), `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);

    const first = (await getUsageAggregate()).accumulator.summarize("all", NOW);
    resetUsageAggregateCacheForTests();
    resetUsageReadCacheForTests();
    const second = (await getUsageAggregate()).accumulator.summarize("all", NOW);

    expect(second).toEqual(first);
    expect(first.summary).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
    expect(first.days.find(day => day.requests === 3)).toMatchObject({
      totalTokens: 12,
      tokenCoverage: { measured: 2, total: 3 },
    });
    expect(first.days.find(day => day.requests === 3)?.models[0]).toMatchObject({
      totalTokens: 12,
      tokenCoverage: { measured: 2, total: 3 },
    });
    expect(first.models[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
    expect(first.providers[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
    expect(first.accounts[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 2, total: 3 } });
  });
});

test("clone mutations do not affect token coverage on the source accumulator", () => {
  const accumulator = createUsageSummaryAccumulator();
  accumulator.add(
    entry({ requestId: "clone-total-only", client: "codex_cli", accountLogLabel: "main", usageStatus: "reported", totalTokens: 12 }),
  );
  const snapshot = accumulator.clone().summarize("all", NOW);
  expect(snapshot.summary.tokenCoverage).toEqual({ measured: 1, total: 1 });
  snapshot.summary.tokenCoverage!.measured = 99;
  snapshot.summary.tokenCoverage!.total = 99;
  const snapshotDay = snapshot.days.find(row => row.requests === 1)!;
  snapshotDay.tokenCoverage!.measured = 99;
  snapshotDay.models[0]!.tokenCoverage!.total = 99;
  snapshot.models[0]!.tokenCoverage!.total = 99;
  snapshot.providers[0]!.tokenCoverage!.total = 99;
  snapshot.accounts[0]!.tokenCoverage!.total = 99;
  snapshot.apps[0]!.tokenCoverage!.total = 99;

  const source = accumulator.summarize("all", NOW);
  const sourceDay = source.days.find(row => row.requests === 1)!;
  expect(source.summary).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
  expect(sourceDay).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
  expect(sourceDay.models[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
  expect(source.models[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
  expect(source.providers[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
  expect(source.accounts[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
  expect(source.apps[0]).toMatchObject({ totalTokens: 12, tokenCoverage: { measured: 1, total: 1 } });
});
