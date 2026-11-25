/**
 * Map official ACP usage onto official DSH TokenUsage / context window.
 *
 * Evidence for cumulative vs per-turn (see tests for the mapping contract):
 * - Official ACP `Usage` field comments say input/output/total are totals
 *   "across all turns" / "across session".
 * - Official `PromptResponse.usage` is documented as "Token usage for this
 *   turn", which contradicts those field comments.
 * - CodeBuddy's internal `session.usage` is a monotonically accumulating
 *   session-level adder; turn metrics are computed by subtracting a start
 *   snapshot. Official ACP `usage_update.{used,size}` is current context
 *   occupancy and window, not a billing split.
 * - Official DSH token-meter ADDS each assistant settlement into session
 *   totals (replacing only the same turn/step). Passing cumulative session
 *   totals as a per-step sample would double-count.
 *
 * Decision: treat official `Usage` as cumulative session totals, and emit the
 * non-negative delta against the previous report from the same ACP session.
 * The first sample of a session is safe as-is (first turn equals cumulative).
 * If a later sample is not monotonic, skip the usage chunk rather than guess
 * that it was per-turn.
 */

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function toTokens(value) {
  return Math.round(value);
}

const BUCKETS = [
  ["inputTokens", "inputTokens"],
  ["outputTokens", "outputTokens"],
  ["totalTokens", "totalTokens"],
  ["cachedReadTokens", "cacheReadTokens"],
  ["cachedWriteTokens", "cacheWriteTokens"],
  ["thoughtTokens", "reasoningTokens"]
];

/**
 * Read official ACP Usage into official DSH TokenUsage field names.
 * Requires inputTokens and outputTokens; optional fields are copied only when
 * present. Cache/thought splits are never invented.
 * @param {unknown} raw
 * @returns {import("@deepseek-ai/dsh-llm").TokenUsage | null}
 */
export function readAcpUsage(raw) {
  if (raw === undefined || raw === null || typeof raw !== "object") return null;
  if (!isFiniteNumber(raw.inputTokens) || !isFiniteNumber(raw.outputTokens)) return null;
  const usage = {
    inputTokens: toTokens(raw.inputTokens),
    outputTokens: toTokens(raw.outputTokens)
  };
  if (isFiniteNumber(raw.totalTokens)) usage.totalTokens = toTokens(raw.totalTokens);
  if (isFiniteNumber(raw.cachedReadTokens)) usage.cacheReadTokens = toTokens(raw.cachedReadTokens);
  if (isFiniteNumber(raw.cachedWriteTokens)) usage.cacheWriteTokens = toTokens(raw.cachedWriteTokens);
  if (isFiniteNumber(raw.thoughtTokens)) usage.reasoningTokens = toTokens(raw.thoughtTokens);
  return usage;
}

function isMonotonic(previous, current) {
  for (const [, key] of BUCKETS) {
    if (previous[key] !== undefined && current[key] === undefined) return false;
    if (previous[key] !== undefined && current[key] !== undefined && current[key] < previous[key]) return false;
  }
  return true;
}

function diffUsage(previous, current) {
  const sample = {
    inputTokens: current.inputTokens - (previous && previous.inputTokens !== undefined ? previous.inputTokens : 0),
    outputTokens: current.outputTokens - (previous && previous.outputTokens !== undefined ? previous.outputTokens : 0)
  };
  if (current.totalTokens !== undefined) {
    sample.totalTokens = current.totalTokens - (previous && previous.totalTokens !== undefined ? previous.totalTokens : 0);
  }
  if (current.cacheReadTokens !== undefined) {
    sample.cacheReadTokens = current.cacheReadTokens - (previous && previous.cacheReadTokens !== undefined ? previous.cacheReadTokens : 0);
  }
  if (current.cacheWriteTokens !== undefined) {
    sample.cacheWriteTokens = current.cacheWriteTokens - (previous && previous.cacheWriteTokens !== undefined ? previous.cacheWriteTokens : 0);
  }
  if (current.reasoningTokens !== undefined) {
    sample.reasoningTokens = current.reasoningTokens - (previous && previous.reasoningTokens !== undefined ? previous.reasoningTokens : 0);
  }
  return sample;
}

/**
 * Convert a newly reported official ACP Usage into a per-step DSH sample.
 * @param {object | null} previousCumulative - last accepted official totals
 * @param {unknown} incoming - PromptResponse.usage
 * @returns {{ baseline: object | null, sample: object | null, reason: string }}
 */
export function settleUsage(previousCumulative, incoming) {
  const current = readAcpUsage(incoming);
  if (current === null) {
    return { baseline: previousCumulative ?? null, sample: null, reason: "missing" };
  }
  if (previousCumulative === undefined || previousCumulative === null) {
    return { baseline: current, sample: current, reason: "first" };
  }
  if (!isMonotonic(previousCumulative, current)) {
    return { baseline: previousCumulative, sample: null, reason: "not-monotonic" };
  }
  return { baseline: current, sample: diffUsage(previousCumulative, current), reason: "diff" };
}

export function readUsageUpdate(update) {
  if (update === undefined || update === null || typeof update !== "object") return null;
  const used = isFiniteNumber(update.used) ? toTokens(update.used) : undefined;
  const size = isFiniteNumber(update.size) && update.size > 0 ? toTokens(update.size) : undefined;
  if (used === undefined && size === undefined) return null;
  const out = {};
  if (used !== undefined) out.used = used;
  if (size !== undefined) out.size = size;
  return out;
}

export function isPositiveTokenCount(value) {
  return isFiniteNumber(value) && toTokens(value) > 0;
}
