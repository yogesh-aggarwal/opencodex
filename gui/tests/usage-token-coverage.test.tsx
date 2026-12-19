import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import { LOCALES } from "../src/i18n/shared";
import { usageV2Copy } from "../src/i18n/v2-pages/usage-copy";
import Usage from "../src/pages/Usage";
import { tokenDisplay } from "../src/components/v2-usage/usage-model";
import { isUsageReport } from "../src/components/v2-usage/usage-validation";

const globals = [
  "document", "window", "navigator", "localStorage", "sessionStorage", "fetch",
  "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT",
] as const;

let previous: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let win: Window;
let root: Root | null = null;

function isoDay(offset = 0): string {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() + offset);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])) as typeof previous;
  win = new Window({ url: "http://localhost/#dashboard" });
  class TestResizeObserver {
    observe() {}
    disconnect() {}
  }
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    sessionStorage: { configurable: true, value: win.sessionStorage },
    ResizeObserver: { configurable: true, value: TestResizeObserver },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  win.localStorage.setItem("ocx-lang", "en");
  clearClientResourceStoresForTests();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  clearClientResourceStoresForTests();
  win.close();
  for (const key of globals) {
    const descriptor = previous[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out: ${document.body.innerHTML}`);
    await act(async () => { await new Promise(resolve => win.setTimeout(resolve, 10)); });
  }
}

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container);
  await act(async () => { root!.render(<LanguageProvider>{node}</LanguageProvider>); });
  return container;
}

function usagePayload(options?: { legacy?: boolean }) {
  const today = isoDay();
  const coverage = (measured: number, total: number) => options?.legacy ? {} : { tokenCoverage: { measured, total } };
  return {
    range: "30d",
    surface: "all",
    sourceFilter: { client: "all", device: { kind: "all" } },
    legacyUnclassifiedRequests: 0,
    since: null,
    generatedAt: Date.now(),
    summary: {
      requests: 5, measuredRequests: 3, reportedRequests: 3, unreportedRequests: 2,
      unsupportedRequests: 0, estimatedRequests: 0, inputTokens: 0, outputTokens: 0,
      cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 12, coverageRatio: 0.6,
      ...coverage(3, 5),
    },
    days: [{
      date: today,
      requests: 5,
      measuredRequests: 3,
      reportedRequests: 3,
      totalTokens: 12,
      ...coverage(3, 5),
      models: [
        { provider: "openai", model: "zero-model", requests: 1, attemptCount: 1, totalTokens: 0, ...coverage(1, 1) },
        { provider: "openai", model: "gpt-image-2", requests: 3, attemptCount: 3, totalTokens: 12, ...coverage(2, 3) },
        { provider: "openai", model: "missing-model", requests: 1, attemptCount: 1, totalTokens: 0, ...coverage(0, 1) },
      ],
    }],
    models: [
      {
        provider: "openai", model: "gpt-image-2", requests: 3, measuredRequests: 2, reportedRequests: 2,
        estimatedRequests: 0, totalTokens: 12, inputTokens: 0, outputTokens: 0, shareRatio: 1,
        ...coverage(2, 3),
      },
    ],
    providers: [{
      provider: "openai", requests: 5, measuredRequests: 3, reportedRequests: 3,
      estimatedRequests: 0, totalTokens: 12, shareRatio: 1, ...coverage(3, 5),
    }],
    apps: [{
      client: "codex", requests: 5, measuredRequests: 3, totalTokens: 12,
      pricedRequests: 0, unpricedRequests: 5, shareRatio: 1, ...coverage(3, 5),
    }],
    historyTruncated: false, truncatedPrefixBytes: 0,
    entriesTruncated: false, entriesDropped: 0,
  };
}

async function renderDayTooltip(payload = usagePayload()): Promise<string> {
  globalThis.fetch = (async () => Response.json(payload)) as typeof fetch;
  const container = await mount(<Usage apiBase="http://usage-token-coverage-test" />);
  await waitFor(() => container.querySelectorAll(".daybar").length === 30);
  const today = container.querySelectorAll<HTMLElement>(".daybar")[29]!;
  await act(async () => { today.focus(); });
  return document.querySelector(".daybar-tip")?.textContent ?? "";
}

test("day tooltip distinguishes measured zero, mixed partial, missing, and legacy values", async () => {
  const text = await renderDayTooltip();
  expect(text).toContain("12 partial 3 of 5 reported");
  expect(text).toContain("zero-model");
  expect(text).toContain("0");
  expect(text).toContain("gpt-image-2");
  expect(text).toContain("12 partial 2 of 3 reported");
  expect(text).toContain("missing-model");
  expect(text).toContain("Unavailable");
  expect(text).not.toContain("missing-model0");

  await act(async () => root?.unmount());
  root = null;
  clearClientResourceStoresForTests();
  document.body.innerHTML = "";
  const legacyText = await renderDayTooltip(usagePayload({ legacy: true }));
  expect(legacyText).not.toContain("Unavailable");
  expect(legacyText).not.toContain("partial");
  expect(legacyText).toContain("12 tokens");
});

test("coverage copy exists in every locale and validates optional counts", () => {
  for (const { code: locale } of LOCALES) {
    const copy = usageV2Copy(locale) as Record<string, string>;
    for (const key of ["tokenUnavailable", "tokenPartial", "tokenCoverageLabel"]) {
      expect(copy[`usageV2.${key}`]?.trim().length).toBeGreaterThan(0);
    }
  }
  expect(usageV2Copy("de")["usageV2.tokenUnavailable"]).not.toBe("Unavailable");
  expect(usageV2Copy("fr")["usageV2.tokenPartial"]).not.toBe("partial");
  for (const locale of ["de", "fr", "ja", "ko", "ru", "zh", "zh-TW", "tr", "vi", "pt", "es"] as const) {
    const copy = usageV2Copy(locale) as Record<string, string>;
    const t = (key: string, vars?: Record<string, string | number>) => {
      let value = copy[key] ?? key;
      for (const [name, replacement] of Object.entries(vars ?? {})) value = value.replaceAll(`{${name}}`, String(replacement));
      return value;
    };
    const unknown = tokenDisplay(0, { measured: 0, total: 1 }, locale, t as any);
    expect(unknown.text).toBe(copy["usageV2.tokenUnavailable"]);
    expect(unknown.text).not.toContain("usageV2.");
    const partial = tokenDisplay(12, { measured: 2, total: 3 }, locale, t as any);
    expect(partial.partialMarker).toBe(copy["usageV2.tokenPartial"]);
    expect(partial.coverageLabel).toBe(t("usageV2.tokenCoverageLabel", { measured: 2, total: 3 }));
  }

  const report = usagePayload();
  expect(isUsageReport(report)).toBe(true);
  const invalid = structuredClone(report) as Record<string, any>;
  invalid.days[0].models[1].tokenCoverage = { measured: 4, total: 3 };
  expect(isUsageReport(invalid)).toBe(false);
  const fractional = structuredClone(report) as Record<string, any>;
  fractional.days[0].tokenCoverage = { measured: 1.5, total: 3 };
  expect(isUsageReport(fractional)).toBe(false);
  const negative = structuredClone(report) as Record<string, any>;
  negative.summary.tokenCoverage = { measured: -1, total: 5 };
  expect(isUsageReport(negative)).toBe(false);
  const missingTotal = structuredClone(report) as Record<string, any>;
  missingTotal.days[0].models[0].tokenCoverage = { measured: 1 };
  expect(isUsageReport(missingTotal)).toBe(false);
  const legacy = structuredClone(report) as Record<string, any>;
  delete legacy.summary.tokenCoverage;
  delete legacy.days[0].tokenCoverage;
  delete legacy.days[0].models[0].tokenCoverage;
  delete legacy.days[0].models[1].tokenCoverage;
  delete legacy.days[0].models[2].tokenCoverage;
  delete legacy.models[0].tokenCoverage;
  delete legacy.providers[0].tokenCoverage;
  delete legacy.apps[0].tokenCoverage;
  expect(isUsageReport(legacy)).toBe(true);
});
