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
 * Read official ACP Usage (or vendor `_meta.usage` aliases such as Grok's
 * `cacheCreationTokens` / `reasoningTokens`) into official DSH TokenUsage.
 * Requires inputTokens and outputTokens; optional fields are copied only when
 * present. Cache/thought splits are never invented.
 *
 * When `subtractFoldedCache` is true (vendor payloads whose `inputTokens`
 * includes cached tokens so `inputTokens + outputTokens === totalTokens`),
 * subtract cached read/write out of `inputTokens` to match DSH's disjoint
 * `TokenUsage` contract.
 *
 * @param {unknown} raw
 * @param {{ subtractFoldedCache?: boolean }} [opts]
 * @returns {import("@deepseek-ai/dsh-llm").TokenUsage | null}
 */
export function readAcpUsage(raw, opts = {}) {
  if (raw === undefined || raw === null || typeof raw !== "object") return null;
  const rawInput = raw.inputTokens ?? raw.input_tokens;
  const rawOutput = raw.outputTokens ?? raw.output_tokens;
  if (!isFiniteNumber(rawInput) || !isFiniteNumber(rawOutput)) return null;
  const usage = {
    inputTokens: toTokens(rawInput),
    outputTokens: toTokens(rawOutput)
  };
  const rawTotal = raw.totalTokens ?? raw.total_tokens;
  if (isFiniteNumber(rawTotal)) usage.totalTokens = toTokens(rawTotal);
  const rawCacheRead = raw.cachedReadTokens ?? raw.cachedInputTokens ?? raw.cache_read_input_tokens;
  if (isFiniteNumber(rawCacheRead)) usage.cacheReadTokens = toTokens(rawCacheRead);
  const rawCacheWrite = raw.cachedWriteTokens ?? raw.cacheCreationTokens ?? raw.cacheWriteInputTokens ?? raw.cache_creation_input_tokens;
  if (isFiniteNumber(rawCacheWrite)) usage.cacheWriteTokens = toTokens(rawCacheWrite);
  const rawReasoning = raw.thoughtTokens ?? raw.reasoningTokens ?? raw.reasoningOutputTokens ?? raw.reasoning_tokens;
  if (isFiniteNumber(rawReasoning)) usage.reasoningTokens = toTokens(rawReasoning);
  if (opts && opts.subtractFoldedCache === true) {
    const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    if (
      cached > 0
      && usage.inputTokens >= cached
      && usage.totalTokens !== undefined
      && usage.inputTokens + usage.outputTokens === usage.totalTokens
    ) {
      usage.inputTokens -= cached;
    }
  }
  return usage;
}

/**
 * Extract usage from a `session/prompt` result:
 * - Standard ACP `result.usage`: cumulative for CodeBuddy/default, per-turn for `agy`.
 * - Vendor `result._meta.usage` (e.g. Grok Build): per-turn with folded cache.
 */
export function extractPromptUsage(result, agentId = "") {
  if (result === undefined || result === null || typeof result !== "object") return null;
  if (result.usage && typeof result.usage === "object") {
    return {
      raw: result.usage,
      perTurn: agentId === "agy",
      subtractFoldedCache: false
    };
  }
  const meta = result._meta && typeof result._meta === "object" ? result._meta : null;
  if (meta && meta.usage && typeof meta.usage === "object") {
    return { raw: meta.usage, perTurn: true, subtractFoldedCache: true };
  }
  return null;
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
 * When `perTurn` is true (ACP v2 `state_update.usage` from Codex/Claude, or
 * Grok's per-turn `_meta.usage`), emit the turn sample directly without
 * cumulative diffing.
 *
 * @param {object | null} previousCumulative - last accepted official totals
 * @param {unknown} incoming - PromptResponse.usage or state_update.usage
 * @param {{ perTurn?: boolean, subtractFoldedCache?: boolean }} [opts]
 * @returns {{ baseline: object | null, sample: object | null, reason: string }}
 */
export function settleUsage(previousCumulative, incoming, opts = {}) {
  const current = readAcpUsage(incoming, opts);
  if (current === null) {
    return { baseline: previousCumulative ?? null, sample: null, reason: "missing" };
  }
  if (opts && opts.perTurn === true) {
    return { baseline: previousCumulative ?? null, sample: current, reason: "per-turn" };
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

/**
 * Build a DSH TokenUsage whose prompt-side pressure equals ACP
 * `usage_update.used` (tokens currently in context).
 *
 * Official DSH contextPressure treats the last sample's
 * `inputTokens + cacheReadTokens + cacheWriteTokens` as one request's
 * prompt size. ACP billing usage is often the sum of every model call
 * in the turn (each re-reading nearly the same cached context), so that
 * sum exceeds the window and the occupancy meter sticks at 100%.
 * Output and reasoning from the billing sample are preserved when present.
 *
 * @param {number} used
 * @param {import("@deepseek-ai/dsh-llm").TokenUsage | null | undefined} billing
 * @returns {import("@deepseek-ai/dsh-llm").TokenUsage}
 */
export function occupancyUsage(used, billing) {
  const inputTokens = toTokens(used);
  const outputTokens = billing && isFiniteNumber(billing.outputTokens)
    ? toTokens(billing.outputTokens)
    : 0;
  const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
  if (billing && isFiniteNumber(billing.reasoningTokens)) {
    usage.reasoningTokens = toTokens(billing.reasoningTokens);
  }
  return usage;
}

/**
 * Prefer official context occupancy when the agent reported `usage_update.used`.
 * If occupancy is unknown, keep the billing sample as-is (or null).
 *
 * @param {import("@deepseek-ai/dsh-llm").TokenUsage | null | undefined} billing
 * @param {{ used?: number, size?: number } | null | undefined} context
 * @returns {import("@deepseek-ai/dsh-llm").TokenUsage | null}
 */
export function usageWithOccupancy(billing, context) {
  const used = context && isFiniteNumber(context.used) ? toTokens(context.used) : undefined;
  if (used === undefined) return billing ?? null;
  return occupancyUsage(used, billing);
}

/**
 * Zero usage for a DSH step that ends before the ACP prompt reports usage.
 *
 * DSH tok/s is provider output tokens divided by the decode window of only
 * the steps that carry a usage sample. ACP reports that sample once, when
 * the whole prompt finishes, so it used to land on the last step. A 4s
 * closing message then carried every earlier step's output and the speed
 * read thousands of tok/s. A zero sample makes this step's decode window
 * count without billing tokens. Prompt tokens stay on the provider sample
 * so the session total is not multiplied.
 *
 * @returns {import("@deepseek-ai/dsh-llm").TokenUsage}
 */
export function placeholderStepUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0
  };
}
