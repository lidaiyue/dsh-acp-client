/**
 * Map ACP token usage & context updates onto official DSH TokenUsage.
 */

function isFiniteNonNeg(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function toTokens(v) {
  return Math.round(v);
}

const BUCKETS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens"
];

export function readAcpUsage(raw, opts = {}) {
  if (!raw || typeof raw !== "object") return null;
  const rawInput = raw.inputTokens ?? raw.input_tokens;
  const rawOutput = raw.outputTokens ?? raw.output_tokens;
  if (!isFiniteNonNeg(rawInput) || !isFiniteNonNeg(rawOutput)) return null;
  const usage = { inputTokens: toTokens(rawInput), outputTokens: toTokens(rawOutput) };
  const rawTotal = raw.totalTokens ?? raw.total_tokens;
  if (isFiniteNonNeg(rawTotal)) usage.totalTokens = toTokens(rawTotal);
  const rawCacheRead = raw.cachedReadTokens ?? raw.cachedInputTokens ?? raw.cache_read_input_tokens;
  if (isFiniteNonNeg(rawCacheRead)) usage.cacheReadTokens = toTokens(rawCacheRead);
  const rawCacheWrite = raw.cachedWriteTokens ?? raw.cacheCreationTokens ?? raw.cacheWriteInputTokens ?? raw.cache_creation_input_tokens;
  if (isFiniteNonNeg(rawCacheWrite)) usage.cacheWriteTokens = toTokens(rawCacheWrite);
  const rawReasoning = raw.thoughtTokens ?? raw.reasoningTokens ?? raw.reasoningOutputTokens ?? raw.reasoning_tokens;
  if (isFiniteNonNeg(rawReasoning)) usage.reasoningTokens = toTokens(rawReasoning);
  if (opts && opts.subtractFoldedCache === true) {
    const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    if (cached > 0 && usage.inputTokens >= cached && usage.totalTokens !== undefined && usage.inputTokens + usage.outputTokens === usage.totalTokens) {
      usage.inputTokens -= cached;
    }
  }
  return usage;
}

export function extractPromptUsage(result, agentId = "") {
  if (!result || typeof result !== "object") return null;
  if (result.usage && typeof result.usage === "object") {
    return { raw: result.usage, perTurn: agentId === "agy", subtractFoldedCache: false };
  }
  const meta = result._meta && typeof result._meta === "object" ? result._meta : null;
  if (meta && meta.usage && typeof meta.usage === "object") {
    const val = meta.inputTokens ?? meta.input_tokens;
    const occupancy = isFiniteNonNeg(val) && toTokens(val) > 0 ? toTokens(val) : undefined;
    return {
      raw: meta.usage,
      perTurn: true,
      subtractFoldedCache: true,
      ...(occupancy === undefined ? {} : { occupancy })
    };
  }
  return null;
}

export function readRequestUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!isFiniteNonNeg(raw.prompt_tokens) || !isFiniteNonNeg(raw.completion_tokens)) return null;
  const usage = { inputTokens: toTokens(raw.prompt_tokens), outputTokens: toTokens(raw.completion_tokens) };
  if (isFiniteNonNeg(raw.total_tokens)) usage.totalTokens = toTokens(raw.total_tokens);
  const details = raw.prompt_tokens_details && typeof raw.prompt_tokens_details === "object" ? raw.prompt_tokens_details : null;
  const rawCached = raw.prompt_cache_hit_tokens ?? raw.cached_tokens ?? (details ? details.cached_tokens : undefined) ?? raw.cache_read_input_tokens;
  if (isFiniteNonNeg(rawCached)) usage.cacheReadTokens = toTokens(rawCached);
  const compDetails = raw.completion_tokens_details && typeof raw.completion_tokens_details === "object" ? raw.completion_tokens_details : null;
  const rawReasoning = raw.reasoning_tokens ?? (compDetails ? compDetails.reasoning_tokens : undefined);
  if (isFiniteNonNeg(rawReasoning)) usage.reasoningTokens = toTokens(rawReasoning);
  const cached = usage.cacheReadTokens ?? 0;
  if (cached > 0 && usage.inputTokens >= cached && (usage.totalTokens === undefined || usage.inputTokens + usage.outputTokens === usage.totalTokens)) {
    usage.inputTokens -= cached;
  }
  return usage;
}

export function combineUsage(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const last = samples[samples.length - 1];
  const merged = { inputTokens: last.inputTokens, outputTokens: 0 };
  if (last.cacheReadTokens !== undefined) merged.cacheReadTokens = last.cacheReadTokens;
  if (last.cacheWriteTokens !== undefined) merged.cacheWriteTokens = last.cacheWriteTokens;
  let reasoning = 0;
  let hasReasoning = false;
  for (const s of samples) {
    merged.outputTokens += s.outputTokens;
    if (s.reasoningTokens !== undefined) { reasoning += s.reasoningTokens; hasReasoning = true; }
  }
  if (hasReasoning) merged.reasoningTokens = reasoning;
  return merged;
}

function isMonotonic(prev, cur) {
  for (const k of BUCKETS) {
    if (prev[k] !== undefined && cur[k] === undefined) return false;
    if (prev[k] !== undefined && cur[k] !== undefined && cur[k] < prev[k]) return false;
  }
  return true;
}

function diffUsage(prev, cur) {
  const sample = {
    inputTokens: cur.inputTokens - (prev && prev.inputTokens !== undefined ? prev.inputTokens : 0),
    outputTokens: cur.outputTokens - (prev && prev.outputTokens !== undefined ? prev.outputTokens : 0)
  };
  for (const k of ["totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]) {
    if (cur[k] !== undefined) sample[k] = cur[k] - (prev && prev[k] !== undefined ? prev[k] : 0);
  }
  return sample;
}

export function settleUsage(previousCumulative, incoming, opts = {}) {
  const current = readAcpUsage(incoming, opts);
  if (!current) return { baseline: previousCumulative ?? null, sample: null, reason: "missing" };
  if (opts && opts.perTurn === true) return { baseline: previousCumulative ?? null, sample: current, reason: "per-turn" };
  if (!previousCumulative) return { baseline: current, sample: current, reason: "first" };
  if (!isMonotonic(previousCumulative, current)) return { baseline: previousCumulative, sample: null, reason: "not-monotonic" };
  return { baseline: current, sample: diffUsage(previousCumulative, current), reason: "diff" };
}

export function readUsageUpdate(update) {
  if (!update || typeof update !== "object") return null;
  const used = isFiniteNonNeg(update.used) ? toTokens(update.used) : undefined;
  const size = isFiniteNonNeg(update.size) && update.size > 0 ? toTokens(update.size) : undefined;
  if (used === undefined && size === undefined) return null;
  const out = {};
  if (used !== undefined) out.used = used;
  if (size !== undefined) out.size = size;
  return out;
}

export function usageWithOccupancy(billing, context) {
  const used = context && isFiniteNonNeg(context.used) ? toTokens(context.used) : undefined;
  if (used === undefined) return billing ?? null;
  const inputTokens = toTokens(used);
  const outputTokens = billing && isFiniteNonNeg(billing.outputTokens) ? toTokens(billing.outputTokens) : 0;
  const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
  if (billing && isFiniteNonNeg(billing.reasoningTokens)) usage.reasoningTokens = toTokens(billing.reasoningTokens);
  return usage;
}
