import type { Locale, TFn } from "../../i18n/shared";
import { cn } from "../../lib/utils";
import { tokenDisplay, type UsageTokenCoverage } from "./usage-model";

/**
 * One numeric token total with optional coverage. Legacy responses keep their prior numeric
 * rendering; current responses show Unavailable for unknown values and a visible partial marker
 * plus the reported/total count for mixed attributions.
 */
export function TokenValue({
  tokens,
  coverage,
  locale,
  t,
  className,
  formatKnown,
  formatPartial,
  formatUnknown,
}: {
  tokens: number;
  coverage?: UsageTokenCoverage;
  locale: Locale;
  t: TFn;
  className?: string;
  formatKnown?: (formatted: string) => string;
  formatPartial?: (formatted: string) => string;
  formatUnknown?: (formatted: string) => string;
}) {
  const view = tokenDisplay(tokens, coverage, locale, t);
  const baseText = view.state === "partial"
    ? (formatPartial?.(view.text) ?? view.text)
    : view.state === "unknown"
      ? view.partialMarker
        ? (formatPartial?.(view.text) ?? view.text)
        : (formatUnknown?.(view.text) ?? view.text)
      : (formatKnown?.(view.text) ?? view.text);
  return (
    <span className={cn("token-value", className)} data-coverage={view.state} title={view.coverageLabel}>
      <span>{baseText}</span>
      {view.partialMarker && <> <span className="token-partial-marker">{view.partialMarker}</span></>}
      {view.coverageLabel && view.state !== "known" && <> <span className="sr-only">{view.coverageLabel}</span></>}
    </span>
  );
}
