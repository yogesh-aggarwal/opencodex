import type { OcxUsage } from "../types";
import { usageDisplayTotalTokens } from "../usage/totals";

/**
 * Usage captured from one successful standalone Images response.
 *
 * A wire may report only `total_tokens`; that is kept on the log row as a measured total
 * without inventing input/output splits. A wire reporting both `input_tokens` and
 * `output_tokens` produces an `OcxUsage` with only the supported fields preserved.
 */
export interface CapturedImageUsage {
  usage?: OcxUsage;
  totalTokens?: number;
}

/** Bound for the small top-level usage object decoded after the byte scan. */
const MAX_USAGE_OBJECT_BYTES = 64 * 1024;
const MAX_NESTING_DEPTH = 256;
const MAX_JSON_KEY_BYTES = 1024;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const COLON = 0x3a;
const COMMA = 0x2c;

interface ByteRange {
  start: number;
  end: number;
}

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function skipWhitespace(bytes: Uint8Array, position: number): number {
  let cursor = position;
  while (cursor < bytes.length && isWhitespace(bytes[cursor]!)) cursor += 1;
  return cursor;
}

/** Validate one JSON string and return its end offset (exclusive), or -1 when malformed. */
function skipString(bytes: Uint8Array, start: number): number {
  if (bytes[start] !== QUOTE) return -1;
  let cursor = start + 1;
  while (cursor < bytes.length) {
    // Jump across ordinary string bytes natively; image payloads are megabytes of base64.
    const quote = bytes.indexOf(QUOTE, cursor);
    if (quote === -1) return -1;
    for (let index = cursor; index < quote; index += 1) {
      const byte = bytes[index]!;
      if (byte < 0x20) return -1;
      // Any backslash may escape the quote (or another byte); validate the complete string.
      if (byte === BACKSLASH) return validateEscapedString(bytes, start);
    }
    return quote + 1;
  }
  return -1;
}

function validateEscapedString(bytes: Uint8Array, start: number): number {
  let cursor = start + 1;
  while (cursor < bytes.length) {
    const byte = bytes[cursor]!;
    if (byte === QUOTE) return cursor + 1;
    if (byte < 0x20) return -1;
    if (byte !== BACKSLASH) { cursor += 1; continue; }
    const escape = bytes[cursor + 1];
    if (escape === undefined) return -1;
    if (escape === 0x22 || escape === BACKSLASH || escape === 0x2f || escape === 0x62
      || escape === 0x66 || escape === 0x6e || escape === 0x72 || escape === 0x74) {
      cursor += 2;
      continue;
    }
    if (escape !== 0x75) return -1;
    for (let digit = 0; digit < 4; digit += 1) {
      const hex = bytes[cursor + 2 + digit];
      if (hex === undefined || !((hex >= 0x30 && hex <= 0x39) || (hex >= 0x41 && hex <= 0x46) || (hex >= 0x61 && hex <= 0x66))) return -1;
    }
    cursor += 6;
  }
  return -1;
}

function skipNumber(bytes: Uint8Array, start: number): number {
  let cursor = start;
  if (bytes[cursor] === 0x2d) cursor += 1;
  if (bytes[cursor] === 0x30) {
    cursor += 1;
  } else {
    const firstDigit = bytes[cursor];
    if (firstDigit === undefined || firstDigit < 0x31 || firstDigit > 0x39) return -1;
    cursor += 1;
    while (cursor < bytes.length) {
      const byte = bytes[cursor]!;
      if (byte < 0x30 || byte > 0x39) break;
      cursor += 1;
    }
  }
  if (bytes[cursor] === 0x2e) {
    cursor += 1;
    const digit = bytes[cursor];
    if (digit === undefined || digit < 0x30 || digit > 0x39) return -1;
    cursor += 1;
    while (cursor < bytes.length && bytes[cursor]! >= 0x30 && bytes[cursor]! <= 0x39) cursor += 1;
  }
  if (bytes[cursor] === 0x65 || bytes[cursor] === 0x45) {
    cursor += 1;
    if (bytes[cursor] === 0x2b || bytes[cursor] === 0x2d) cursor += 1;
    const digit = bytes[cursor];
    if (digit === undefined || digit < 0x30 || digit > 0x39) return -1;
    cursor += 1;
    while (cursor < bytes.length && bytes[cursor]! >= 0x30 && bytes[cursor]! <= 0x39) cursor += 1;
  }
  return cursor;
}

function skipLiteral(bytes: Uint8Array, start: number, literal: string): number {
  if (start + literal.length > bytes.length) return -1;
  for (let index = 0; index < literal.length; index += 1) {
    if (bytes[start + index] !== literal.charCodeAt(index)) return -1;
  }
  return start + literal.length;
}

function skipValue(bytes: Uint8Array, start: number, depth: number): { end: number } | null {
  if (depth > MAX_NESTING_DEPTH || start >= bytes.length) return null;
  const first = bytes[start]!;
  if (first === QUOTE) {
    const end = skipString(bytes, start);
    return end === -1 ? null : { end };
  }
  if (first === OPEN_OBJECT) return skipObject(bytes, start + 1, depth + 1);
  if (first === OPEN_ARRAY) return skipArray(bytes, start + 1, depth + 1);
  if (first === 0x74) {
    const end = skipLiteral(bytes, start, "true");
    return end === -1 ? null : { end };
  }
  if (first === 0x66) {
    const end = skipLiteral(bytes, start, "false");
    return end === -1 ? null : { end };
  }
  if (first === 0x6e) {
    const end = skipLiteral(bytes, start, "null");
    return end === -1 ? null : { end };
  }
  if (first === 0x2d || (first >= 0x30 && first <= 0x39)) {
    const end = skipNumber(bytes, start);
    return end === -1 ? null : { end };
  }
  return null;
}

function skipObject(bytes: Uint8Array, start: number, depth: number): { end: number } | null {
  if (depth > MAX_NESTING_DEPTH) return null;
  let cursor = skipWhitespace(bytes, start);
  if (bytes[cursor] === CLOSE_OBJECT) return { end: cursor + 1 };
  while (cursor < bytes.length) {
    if (bytes[cursor] !== QUOTE) return null;
    const keyEnd = skipString(bytes, cursor);
    if (keyEnd === -1) return null;
    cursor = skipWhitespace(bytes, keyEnd);
    if (bytes[cursor] !== COLON) return null;
    cursor = skipWhitespace(bytes, cursor + 1);
    const value = skipValue(bytes, cursor, depth);
    if (!value) return null;
    cursor = skipWhitespace(bytes, value.end);
    if (bytes[cursor] === COMMA) {
      cursor = skipWhitespace(bytes, cursor + 1);
      continue;
    }
    if (bytes[cursor] === CLOSE_OBJECT) return { end: cursor + 1 };
    return null;
  }
  return null;
}

function skipArray(bytes: Uint8Array, start: number, depth: number): { end: number } | null {
  if (depth > MAX_NESTING_DEPTH) return null;
  let cursor = skipWhitespace(bytes, start);
  if (bytes[cursor] === CLOSE_ARRAY) return { end: cursor + 1 };
  while (cursor < bytes.length) {
    const value = skipValue(bytes, cursor, depth);
    if (!value) return null;
    cursor = skipWhitespace(bytes, value.end);
    if (bytes[cursor] === COMMA) {
      cursor = skipWhitespace(bytes, cursor + 1);
      continue;
    }
    if (bytes[cursor] === CLOSE_ARRAY) return { end: cursor + 1 };
    return null;
  }
  return null;
}

function keyEqualsUsage(bytes: Uint8Array, keyStart: number, keyEnd: number): boolean {
  const length = keyEnd - keyStart;
  if (length === 7 && bytes[keyStart] === QUOTE && bytes[keyStart + 6] === QUOTE) {
    const raw = "usage";
    let literal = true;
    for (let index = 0; index < raw.length; index += 1) {
      if (bytes[keyStart + 1 + index] !== raw.charCodeAt(index)) {
        literal = false;
        break;
      }
    }
    if (literal) return true;
  }
  if (length > MAX_JSON_KEY_BYTES) return false;
  // Escaped keys are rare; decode only the bounded key span so escaped "usage" matches too.
  for (let index = keyStart + 1; index < keyEnd - 1; index += 1) {
    if (bytes[index] === BACKSLASH) {
      try {
        return JSON.parse(new TextDecoder().decode(bytes.subarray(keyStart, keyEnd))) === "usage";
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** Find the last top-level `usage` member of a complete JSON object. */
function findTopLevelUsageRange(bytes: Uint8Array): ByteRange | null {
  let cursor = skipWhitespace(bytes, 0);
  if (bytes[cursor] !== OPEN_OBJECT) return null;
  cursor = skipWhitespace(bytes, cursor + 1);
  let usageRange: ByteRange | null = null;
  if (bytes[cursor] === CLOSE_OBJECT) {
    cursor = skipWhitespace(bytes, cursor + 1);
    return cursor === bytes.length ? null : null;
  }
  while (cursor < bytes.length) {
    if (bytes[cursor] !== QUOTE) return null;
    const keyStart = cursor;
    const keyEnd = skipString(bytes, cursor);
    if (keyEnd === -1) return null;
    cursor = skipWhitespace(bytes, keyEnd);
    if (bytes[cursor] !== COLON) return null;
    cursor = skipWhitespace(bytes, cursor + 1);
    const valueStart = cursor;
    const value = skipValue(bytes, cursor, 0);
    if (!value) return null;
    const isUsage = keyEqualsUsage(bytes, keyStart, keyEnd);
    if (isUsage) usageRange = { start: valueStart, end: value.end };
    cursor = skipWhitespace(bytes, value.end);
    if (bytes[cursor] === COMMA) {
      cursor = skipWhitespace(bytes, cursor + 1);
      continue;
    }
    if (bytes[cursor] === CLOSE_OBJECT) {
      cursor = skipWhitespace(bytes, cursor + 1);
      return cursor === bytes.length ? usageRange : null;
    }
    return null;
  }
  return null;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

interface UsagePairSpec {
  inputKey: string;
  outputKey: string;
  inputDetailsKey: string;
  outputDetailsKey: string;
  includeCacheWrite1h: boolean;
}

const USAGE_PAIR_SPECS: readonly UsagePairSpec[] = [
  {
    inputKey: "input_tokens",
    outputKey: "output_tokens",
    inputDetailsKey: "input_tokens_details",
    outputDetailsKey: "output_tokens_details",
    includeCacheWrite1h: true,
  },
  {
    inputKey: "prompt_tokens",
    outputKey: "completion_tokens",
    inputDetailsKey: "prompt_tokens_details",
    outputDetailsKey: "completion_tokens_details",
    includeCacheWrite1h: false,
  },
];

/** Optional sub-counts never contribute to the display total; only valid values are kept. */
function detailCount(details: unknown, key: string): number | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const value = (details as Record<string, unknown>)[key];
  return isNonNegativeSafeInteger(value) ? value : undefined;
}

function pairUsage(
  spec: UsagePairSpec,
  inputTokens: number,
  outputTokens: number,
  wireTotal: number | undefined,
  usage: Record<string, unknown>,
): OcxUsage {
  const inputDetails = usage[spec.inputDetailsKey];
  const outputDetails = usage[spec.outputDetailsKey];
  const cached = detailCount(inputDetails, "cached_tokens");
  const cacheWrite = detailCount(inputDetails, "cache_write_tokens");
  const cacheWrite1h = spec.includeCacheWrite1h ? detailCount(inputDetails, "cache_write_1h_tokens") : undefined;
  const reasoning = detailCount(outputDetails, "reasoning_tokens");
  return {
    inputTokens,
    outputTokens,
    ...(wireTotal !== undefined ? { totalTokens: wireTotal } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached, cacheReadInputTokens: cached } : {}),
    ...(cacheWrite !== undefined ? { cacheCreationInputTokens: cacheWrite } : {}),
    ...(cacheWrite1h !== undefined ? { cacheCreation1hInputTokens: cacheWrite1h } : {}),
    ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
  };
}

function normalizeCapturedUsage(value: unknown): CapturedImageUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const usage = value as Record<string, unknown>;
  const hasTotal = Object.hasOwn(usage, "total_tokens");
  if (hasTotal && !isNonNegativeSafeInteger(usage.total_tokens)) return undefined;
  const wireTotal = hasTotal ? usage.total_tokens as number : undefined;
  let sawInvalidSplit = false;
  for (const spec of USAGE_PAIR_SPECS) {
    const hasInput = Object.hasOwn(usage, spec.inputKey);
    const hasOutput = Object.hasOwn(usage, spec.outputKey);
    if (!hasInput && !hasOutput) continue;
    const input = usage[spec.inputKey];
    const output = usage[spec.outputKey];
    if ((hasInput && !isNonNegativeSafeInteger(input))
      || (hasOutput && !isNonNegativeSafeInteger(output))) {
      sawInvalidSplit = true;
      continue;
    }
    if (!hasInput || !hasOutput) continue;
    const inputTokens = input as number;
    const outputTokens = output as number;
    if (!Number.isSafeInteger(inputTokens + outputTokens)) {
      sawInvalidSplit = true;
      continue;
    }
    const normalized = pairUsage(spec, inputTokens, outputTokens, wireTotal, usage);
    // usageDisplayTotalTokens preserves explicit zero and max(total, input+output); cache and
    // reasoning details are sub-counts and are never added again.
    const displayTotal = usageDisplayTotalTokens(normalized);
    return {
      usage: normalized,
      ...(displayTotal !== undefined ? { totalTokens: displayTotal } : {}),
    };
  }
  if (wireTotal !== undefined && !sawInvalidSplit) return { totalTokens: wireTotal };
  return undefined;
}

/**
 * Best-effort, allocation-bounded extraction of token usage from a successful Images response.
 * The scanner validates the complete JSON document without decoding image payloads; only the
 * small top-level usage object is decoded and parsed. Any malformed, incomplete, oversized, or
 * invalid usage is ignored so capture can never fail image generation.
 */
export function extractImageResponseUsage(bytes: Uint8Array): CapturedImageUsage | undefined {
  try {
    const range = findTopLevelUsageRange(bytes);
    if (!range) return undefined;
    if (range.end - range.start > MAX_USAGE_OBJECT_BYTES) return undefined;
    const text = new TextDecoder().decode(bytes.subarray(range.start, range.end));
    return normalizeCapturedUsage(JSON.parse(text));
  } catch {
    return undefined;
  }
}
