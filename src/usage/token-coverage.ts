/** Optional token display coverage carried with a numeric total in the same attribution unit. */
export interface UsageTokenCoverage {
  /** Requests/attempts with a defined measured display total, including measured zero. */
  measured: number;
  /** Denominator in that same attribution unit. */
  total: number;
}
