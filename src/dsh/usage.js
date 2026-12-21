/**
 * Map ACP token usage & context updates onto official DSH TokenUsage.
 */

function isFiniteNonNeg(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function toTokens(v) {
  return Math.round(v);
}

const REQUIRED_BUCKETS = [
  "inputTokens",
  "outputTokens",
  "totalTokens"
];
const OPTIONAL_BUCKETS = [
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
  const rawCacheRead = raw.cachedReadTokens ?? raw.cachedInputTokens ?? raw.cacheReadInputTokens
    ?? raw.cacheReadTokens ?? raw.cache_read_input_tokens ?? raw.cache_read_tokens ?? raw.cached_prompt_tokens;
  if (isFiniteNonNeg(rawCacheRead)) usage.cacheReadTokens = toTokens(rawCacheRead);
  const rawCacheWrite = raw.cachedWriteTokens ?? raw.cacheCreationTokens ?? raw.cacheCreationInputTokens
    ?? raw.cacheWriteInputTokens ?? raw.cacheWriteTokens
    ?? raw.cache_creation_input_tokens ?? raw.cache_creation_tokens;
  if (isFiniteNonNeg(rawCacheWrite)) usage.cacheWriteTokens = toTokens(rawCacheWrite);
  const rawReasoning = raw.thoughtTokens ?? raw.reasoningTokens ?? raw.reasoningOutputTokens ?? raw.reasoning_tokens;
  if (isFiniteNonNeg(rawReasoning)) {
    const reasoning = toTokens(rawReasoning);
    if (reasoning <= usage.outputTokens) usage.reasoningTokens = reasoning;
  }
  if (opts && opts.forceSubtractFoldedCache === true) {
    if (usage.cacheReadTokens !== undefined && usage.cacheWriteTokens === undefined) {
      usage.cacheWriteTokens = 0;
    }
    const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    if (cached > 0 && usage.inputTokens >= cached) {
      usage.inputTokens -= cached;
    }
    usage.totalTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens;
  } else if (!opts || opts.subtractFoldedCache !== false) {
    // Folded providers (Grok turn totals) put cache inside input and set total = input + output.
    // Disjoint providers (CodeBuddy, Codex) fail that identity, so they are left alone.
    // subtractFoldedCache: false opts out; the default follows the identity.
    const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    if (cached > 0 && usage.inputTokens >= cached && usage.totalTokens !== undefined && usage.inputTokens + usage.outputTokens === usage.totalTokens) {
      usage.inputTokens -= cached;
      usage.totalTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens;
    }
  }
  return usage;
}

export function extractPromptUsage(result, agentId = "") {
  if (!result || typeof result !== "object") return null;
  if (result.usage && typeof result.usage === "object") {
    return { raw: result.usage, perTurn: agentId === "agy", singleRequest: false };
  }
  const meta = result._meta && typeof result._meta === "object" ? result._meta : null;
  if (!meta) return null;
  const rawInput = meta.inputTokens ?? meta.input_tokens;
  const rawOutput = meta.outputTokens ?? meta.output_tokens;
  const occupancy = isFiniteNonNeg(rawInput) && toTokens(rawInput) > 0 ? toTokens(rawInput) : undefined;
  // Grok's prompt response _meta carries the final single request at top level
  // alongside the whole-turn (including subagent) rollup in _meta.usage.
  // Prefer the single-request fields so context occupancy and decode tok/s stay exact.
  if (isFiniteNonNeg(rawInput) && isFiniteNonNeg(rawOutput) && (toTokens(rawInput) > 0 || toTokens(rawOutput) > 0)) {
    const rawTotal = meta.totalTokens ?? meta.total_tokens;
    const foldedIdentity = isFiniteNonNeg(rawTotal)
      && toTokens(rawInput) + toTokens(rawOutput) === toTokens(rawTotal);
    const shouldForceSubtract = agentId === "grok" || foldedIdentity;
    return {
      raw: meta,
      perTurn: true,
      ...(shouldForceSubtract ? { forceSubtractFoldedCache: true } : {}),
      singleRequest: true,
      ...(occupancy === undefined ? {} : { occupancy })
    };
  }
  if (meta.usage && typeof meta.usage === "object") {
    return {
      raw: meta.usage,
      perTurn: true,
      subtractFoldedCache: true,
      singleRequest: false,
      ...(occupancy === undefined ? {} : { occupancy })
    };
  }
  return null;
}

export function readRequestUsage(raw, opts = {}) {
  if (!raw || typeof raw !== "object") return null;
  if (!isFiniteNonNeg(raw.prompt_tokens) || !isFiniteNonNeg(raw.completion_tokens)) return null;
  const usage = { inputTokens: toTokens(raw.prompt_tokens), outputTokens: toTokens(raw.completion_tokens) };
  if (isFiniteNonNeg(raw.total_tokens)) usage.totalTokens = toTokens(raw.total_tokens);
  const details = raw.prompt_tokens_details && typeof raw.prompt_tokens_details === "object" ? raw.prompt_tokens_details : null;
  const rawCached = raw.prompt_cache_hit_tokens ?? raw.cached_tokens ?? (details ? details.cached_tokens : undefined) ?? raw.cache_read_input_tokens;
  if (isFiniteNonNeg(rawCached)) usage.cacheReadTokens = toTokens(rawCached);
  const rawCacheWrite = raw.cache_creation_input_tokens ?? raw.cache_creation_tokens ?? (details ? details.cache_creation_input_tokens : undefined);
  if (isFiniteNonNeg(rawCacheWrite)) usage.cacheWriteTokens = toTokens(rawCacheWrite);
  const compDetails = raw.completion_tokens_details && typeof raw.completion_tokens_details === "object" ? raw.completion_tokens_details : null;
  const rawReasoning = raw.reasoning_tokens ?? (compDetails ? compDetails.reasoning_tokens : undefined);
  if (isFiniteNonNeg(rawReasoning)) {
    const reasoning = toTokens(rawReasoning);
    if (reasoning <= usage.outputTokens) usage.reasoningTokens = reasoning;
  }
  const folded = opts && opts.folded !== undefined
    ? opts.folded === true
    : usage.totalTokens === undefined;
  const foldedIdentity = usage.totalTokens !== undefined && usage.inputTokens + usage.outputTokens === usage.totalTokens;
  const subtractable = foldedIdentity
    ? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    : (usage.cacheReadTokens ?? 0);
  if (subtractable > 0 && usage.inputTokens >= subtractable && (foldedIdentity || folded)) {
    usage.inputTokens -= subtractable;
  }
  return usage;
}

export function combineUsage(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const list = samples.filter((s) => s && isFiniteNonNeg(s.inputTokens) && isFiniteNonNeg(s.outputTokens));
  if (list.length === 0) return null;
  if (list.length === 1) {
    const only = list[0];
    const out = { inputTokens: toTokens(only.inputTokens), outputTokens: toTokens(only.outputTokens) };
    if (isFiniteNonNeg(only.totalTokens)) out.totalTokens = toTokens(only.totalTokens);
    if (isFiniteNonNeg(only.cacheReadTokens)) out.cacheReadTokens = toTokens(only.cacheReadTokens);
    if (isFiniteNonNeg(only.cacheWriteTokens)) out.cacheWriteTokens = toTokens(only.cacheWriteTokens);
    if (isFiniteNonNeg(only.reasoningTokens)) out.reasoningTokens = toTokens(only.reasoningTokens);
    return out;
  }
  const sum = (key) => list.reduce((acc, s) => acc + (isFiniteNonNeg(s[key]) ? toTokens(s[key]) : 0), 0);
  const inputTokens = sum("inputTokens");
  const outputTokens = sum("outputTokens");
  const cacheReadTokens = sum("cacheReadTokens");
  const cacheWriteTokens = sum("cacheWriteTokens");
  const out = {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  };
  if (list.some((s) => isFiniteNonNeg(s.cacheReadTokens))) out.cacheReadTokens = cacheReadTokens;
  if (list.some((s) => isFiniteNonNeg(s.cacheWriteTokens))) out.cacheWriteTokens = cacheWriteTokens;
  if (list.every((s) => isFiniteNonNeg(s.reasoningTokens))) {
    const reasoningTokens = sum("reasoningTokens");
    if (reasoningTokens <= outputTokens) out.reasoningTokens = reasoningTokens;
  }
  return out;
}

function isMonotonic(prev, cur) {
  for (const k of REQUIRED_BUCKETS) {
    if (prev[k] !== undefined && cur[k] === undefined) return false;
    if (prev[k] !== undefined && cur[k] !== undefined && cur[k] < prev[k]) return false;
  }
  for (const k of OPTIONAL_BUCKETS) {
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
  const nextBaseline = { ...current };
  for (const k of OPTIONAL_BUCKETS) {
    if (previousCumulative[k] !== undefined && current[k] === undefined) {
      nextBaseline[k] = previousCumulative[k];
    }
  }
  return { baseline: nextBaseline, sample: diffUsage(previousCumulative, current), reason: "diff" };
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

export function usageWithOccupancy(billing, context, opts = {}) {
  const used = context && isFiniteNonNeg(context.used) ? toTokens(context.used) : undefined;
  if (!billing || !isFiniteNonNeg(billing.inputTokens) || !isFiniteNonNeg(billing.outputTokens)) {
    if (used === undefined) return billing ?? null;
    const inputTokens = toTokens(used);
    const outputTokens = billing && isFiniteNonNeg(billing.outputTokens) ? toTokens(billing.outputTokens) : 0;
    const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    if (billing && isFiniteNonNeg(billing.reasoningTokens) && toTokens(billing.reasoningTokens) <= outputTokens) {
      usage.reasoningTokens = toTokens(billing.reasoningTokens);
    }
    return usage;
  }
  if (opts && opts.singleRequest === true) return billing;

  const billingCacheRead = isFiniteNonNeg(billing.cacheReadTokens) ? toTokens(billing.cacheReadTokens) : undefined;
  const billingCacheWrite = isFiniteNonNeg(billing.cacheWriteTokens) ? toTokens(billing.cacheWriteTokens) : undefined;
  const billingPrompt = toTokens(billing.inputTokens) + (billingCacheRead ?? 0) + (billingCacheWrite ?? 0);

  let inputTokens = toTokens(billing.inputTokens);
  let cacheReadTokens = billingCacheRead;
  let cacheWriteTokens = billingCacheWrite;
  let scaled = false;

  // DSH's context ring reads the last emitted usage's prompt buckets as current
  // occupancy. When a turn-rollup bill exceeds the reported single-request
  // occupancy, scale the prompt buckets down to occupancy while preserving
  // the cache-hit ratio.
  if (used !== undefined && used > 0 && billingPrompt > used) {
    const ratio = used / billingPrompt;
    if (cacheReadTokens !== undefined) {
      cacheReadTokens = Math.min(used, Math.round(cacheReadTokens * ratio));
    }
    const remAfterRead = used - (cacheReadTokens ?? 0);
    if (cacheWriteTokens !== undefined) {
      cacheWriteTokens = Math.min(remAfterRead, Math.round(cacheWriteTokens * ratio));
    }
    inputTokens = Math.max(0, used - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0));
    scaled = true;
  } else if (used !== undefined && used > 0 && billingPrompt === 0) {
    inputTokens = used;
    scaled = true;
  }

  let outputTokens = toTokens(billing.outputTokens);
  let reasoningTokens = isFiniteNonNeg(billing.reasoningTokens) ? toTokens(billing.reasoningTokens) : undefined;
  const decodeShare = opts && typeof opts.decodeShare === "number" && Number.isFinite(opts.decodeShare)
    && opts.decodeShare > 0 && opts.decodeShare < 1
    ? opts.decodeShare
    : undefined;
  if (decodeShare !== undefined) {
    outputTokens = Math.max(0, Math.round(outputTokens * decodeShare));
    if (reasoningTokens !== undefined) {
      reasoningTokens = Math.min(outputTokens, Math.max(0, Math.round(reasoningTokens * decodeShare)));
    }
    scaled = true;
  } else if (reasoningTokens !== undefined && reasoningTokens > outputTokens) {
    reasoningTokens = undefined;
    scaled = true;
  }

  if (!scaled) return billing;

  const promptTotal = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const out = { inputTokens, outputTokens, totalTokens: promptTotal + outputTokens };
  if (cacheReadTokens !== undefined) out.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) out.cacheWriteTokens = cacheWriteTokens;
  if (reasoningTokens !== undefined) out.reasoningTokens = reasoningTokens;
  return out;
}

export function scaleUsageOutput(usage, decodeShare) {
  if (!usage || !isFiniteNonNeg(usage.outputTokens)) return usage;
  if (typeof decodeShare !== "number" || !Number.isFinite(decodeShare) || decodeShare <= 0 || decodeShare >= 1) {
    return usage;
  }
  const outputTokens = Math.max(0, Math.round(toTokens(usage.outputTokens) * decodeShare));
  const out = { ...usage, outputTokens };
  if (isFiniteNonNeg(usage.reasoningTokens)) {
    out.reasoningTokens = Math.min(outputTokens, Math.max(0, Math.round(toTokens(usage.reasoningTokens) * decodeShare)));
  }
  if (isFiniteNonNeg(usage.totalTokens) && isFiniteNonNeg(usage.inputTokens)) {
    const promptTotal = toTokens(usage.inputTokens)
      + (isFiniteNonNeg(usage.cacheReadTokens) ? toTokens(usage.cacheReadTokens) : 0)
      + (isFiniteNonNeg(usage.cacheWriteTokens) ? toTokens(usage.cacheWriteTokens) : 0);
    out.totalTokens = promptTotal + outputTokens;
  }
  return out;
}

/**
 * Single-pass lightweight token estimator for live pre-settlement streaming telemetry.
 * CJK ideographs/kana/hangul count ~0.65 tok/char; other characters ~0.25 tok/char.
 */
export function estimateOutputTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isCjk = (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xff00 && code <= 0xffef);
    total += isCjk ? 0.65 : 0.25;
  }
  return total;
}
