/**
 * Streaming Markdown normalizer that rewrites `[label](file://...)` links into
 * DSH-native local file paths across arbitrary chunk boundaries.
 */

const FILE_SCHEME = "file://";
const MAX_LINK_BUFFER = 4096;

function fileUriToLocalTarget(uri) {
  if (typeof uri !== "string") return undefined;
  const trimmed = uri.trim();
  if (!/^file:\/\//i.test(trimmed)) return undefined;
  let parsed;
  try { parsed = new URL(trimmed); } catch { return undefined; }
  if (parsed.protocol !== "file:" || parsed.search !== "") return undefined;
  if (parsed.hostname !== "" && parsed.hostname.toLowerCase() !== "localhost") return undefined;

  const rest = trimmed.slice(FILE_SCHEME.length);
  const hashIdx = rest.indexOf("#");
  const beforeHash = hashIdx < 0 ? rest : rest.slice(0, hashIdx);
  const rawHash = hashIdx < 0 ? "" : rest.slice(hashIdx + 1);
  if (beforeHash.includes("?")) return undefined;

  let rawPath;
  if (beforeHash.startsWith("/")) {
    rawPath = beforeHash;
  } else {
    const slash = beforeHash.indexOf("/");
    if (slash < 0) return undefined;
    const host = beforeHash.slice(0, slash);
    if (host.toLowerCase() !== "localhost") return undefined;
    rawPath = beforeHash.slice(slash);
  }
  if (rawPath.startsWith("//") || rawPath.includes("\\") || parsed.pathname.startsWith("//")) return undefined;

  if (/^\/[A-Za-z](?::|%3[Aa])(?:\/|$)/.test(rawPath)) {
    rawPath = rawPath.slice(1).replace(/^([A-Za-z])%3[Aa]/, "$1:");
  }

  let decoded;
  try { decoded = decodeURIComponent(rawPath); } catch { return undefined; }
  if (decoded === "" || decoded.startsWith("//") || /[\u0000-\u001f\u007f\\]/.test(decoded)) return undefined;
  if (rawHash === "") return rawPath;
  if (/[\u0000-\u001f\u007f]/.test(rawHash)) return undefined;
  let decodedHash;
  try { decodedHash = decodeURIComponent(rawHash); } catch { return undefined; }
  if (/[\u0000-\u001f\u007f]/.test(decodedHash)) return undefined;

  const m = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(rawHash);
  if (m) {
    const start = Number(m[1]);
    const end = m[2] === undefined ? start : Number(m[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
      return `${rawPath}${m[2] === undefined ? `#L${start}` : `#L${start}-L${end}`}`;
    }
  }
  return `${rawPath}#${rawHash}`;
}

export function createFileLinkNormalizer() {
  let atLineStart = true;
  let lineIndent = 0;
  let lineEmpty = true;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceInfoLine = false;
  let fenceProbeChar = "";
  let fenceProbeLen = 0;
  let fenceClosing = false;
  let inlineTicks = 0;
  let tickRun = 0;

  let linkStage = 0;
  let linkBuf = "";
  let linkAngle = false;
  let linkSchemeMatched = 0;
  let linkUriStart = 0;
  let linkParenDepth = 0;

  function resetLink() {
    linkStage = 0;
    linkBuf = "";
    linkAngle = false;
    linkSchemeMatched = 0;
    linkUriStart = 0;
    linkParenDepth = 0;
  }

  function flushTicks() {
    if (tickRun === 0) return "";
    const ticks = "`".repeat(tickRun);
    if (inlineTicks === 0) inlineTicks = tickRun;
    else if (tickRun === inlineTicks) inlineTicks = 0;
    tickRun = 0;
    return ticks;
  }

  function finalizeFenceProbe(ch) {
    const probe = fenceProbeChar.repeat(fenceProbeLen);
    const probeChar = fenceProbeChar;
    const probeLen = fenceProbeLen;
    fenceProbeChar = "";
    fenceProbeLen = 0;
    if (fenceChar === "") {
      if (probeLen >= 3 && (probeChar === "~" || ch !== "`")) {
        fenceChar = probeChar;
        fenceLen = probeLen;
        fenceInfoLine = probeChar === "`";
        atLineStart = false;
        lineEmpty = false;
        return probe;
      }
      atLineStart = false;
      lineEmpty = false;
      if (probeChar === "`") {
        if (inlineTicks === 0) inlineTicks = probeLen;
        else if (probeLen === inlineTicks) inlineTicks = 0;
      }
      return probe;
    }
    if (probeChar === fenceChar && probeLen >= fenceLen) {
      if (ch === "\n" || ch === "\r") {
        fenceChar = "";
        fenceLen = 0;
        fenceClosing = false;
        return probe;
      }
      if (ch === " " || ch === "\t") {
        fenceClosing = true;
        atLineStart = false;
        return probe;
      }
    }
    atLineStart = false;
    return probe;
  }

  function stepLinkChar(ch) {
    if (linkStage === 1) {
      if (ch === "(") {
        linkBuf += "(";
        linkStage = 2;
        linkAngle = false;
        linkSchemeMatched = 0;
        return { text: "", replay: false };
      }
      const out = linkBuf;
      resetLink();
      return { text: out, replay: true };
    }
    if (linkStage === 2) {
      if (linkSchemeMatched === 0 && !linkAngle && (ch === " " || ch === "\t")) {
        if (linkBuf.length < MAX_LINK_BUFFER) { linkBuf += ch; return { text: "", replay: false }; }
        const out = linkBuf; resetLink(); return { text: out, replay: true };
      }
      if (linkSchemeMatched === 0 && !linkAngle && ch === "<") {
        linkBuf += "<"; linkAngle = true; return { text: "", replay: false };
      }
      if (ch.toLowerCase() === FILE_SCHEME[linkSchemeMatched]) {
        if (linkSchemeMatched === 0) linkUriStart = linkBuf.length;
        linkBuf += ch;
        linkSchemeMatched += 1;
        if (linkSchemeMatched === FILE_SCHEME.length) { linkStage = 3; linkParenDepth = 0; }
        return { text: "", replay: false };
      }
      const out = linkBuf; resetLink(); return { text: out, replay: true };
    }
    if (linkStage === 3) {
      const done = linkAngle
        ? (ch === ">" || ch === "\n" || ch === "\r")
        : ((ch === ")" && linkParenDepth === 0) || ch === " " || ch === "\t" || ch === "\n" || ch === "\r");
      if (done) {
        const prefix = linkBuf.slice(0, linkUriStart);
        const rawUri = linkBuf.slice(linkUriStart);
        const validEnd = linkAngle ? ch === ">" : (ch === ")" || ch === " " || ch === "\t");
        const converted = validEnd ? fileUriToLocalTarget(rawUri) : undefined;
        const out = converted !== undefined ? `${prefix}${converted}` : linkBuf;
        resetLink();
        if (ch === "\n" || ch === "\r") return { text: out, replay: true };
        return { text: `${out}${ch}`, replay: false };
      }
      if (!linkAngle) {
        if (ch === "(") linkParenDepth += 1;
        else if (ch === ")" && linkParenDepth > 0) linkParenDepth -= 1;
      }
      linkBuf += ch;
      if (linkBuf.length > MAX_LINK_BUFFER) { const out = linkBuf; resetLink(); return { text: out, replay: false }; }
      return { text: "", replay: false };
    }
    return { text: ch, replay: false };
  }

  return {
    push(chunk) {
      if (typeof chunk !== "string" || chunk === "") return "";
      if (
        linkStage === 0
        && fenceProbeLen === 0
        && tickRun === 0
        && !atLineStart
        && fenceChar === ""
        && inlineTicks === 0
        && !/[\]`~\r\n]/.test(chunk)
      ) {
        if (lineEmpty && /[^ \t]/.test(chunk)) lineEmpty = false;
        return chunk;
      }
      let out = "";
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (tickRun > 0 && ch !== "`") out += flushTicks();
        if (linkStage > 0) {
          const step = stepLinkChar(ch);
          out += step.text;
          if (step.replay) i -= 1;
          else if (ch !== " " && ch !== "\t") { atLineStart = false; lineEmpty = false; }
          continue;
        }
        if (atLineStart && inlineTicks === 0) {
          if (fenceProbeLen === 0 && ch === " " && lineIndent < 3) { lineIndent += 1; out += ch; continue; }
          if (fenceProbeLen === 0 && (ch === "`" || ch === "~")) { fenceProbeChar = ch; fenceProbeLen = 1; continue; }
          if (fenceProbeLen > 0) {
            if (ch === fenceProbeChar) { fenceProbeLen += 1; continue; }
            out += finalizeFenceProbe(ch);
          }
        }
        if (ch === "\n") {
          out += ch;
          fenceInfoLine = false;
          if (fenceClosing) { fenceChar = ""; fenceLen = 0; fenceClosing = false; }
          if (lineEmpty && fenceChar === "" && inlineTicks > 0) inlineTicks = 0;
          atLineStart = true; lineIndent = 0; lineEmpty = true;
          continue;
        }
        if (ch === "\r") { out += ch; continue; }
        if (fenceChar !== "") {
          if (fenceInfoLine && ch === "`") {
            inlineTicks = fenceLen;
            fenceChar = "";
            fenceLen = 0;
            fenceInfoLine = false;
            atLineStart = false;
            lineEmpty = false;
            tickRun = 1;
            continue;
          }
          if (fenceClosing && ch !== " " && ch !== "\t") fenceClosing = false;
          atLineStart = false; lineEmpty = false; out += ch; continue;
        }
        atLineStart = false;
        if (ch !== " " && ch !== "\t") lineEmpty = false;
        if (ch === "`") { tickRun += 1; continue; }
        if (inlineTicks > 0) { out += ch; continue; }
        if (ch === "]") { linkStage = 1; linkBuf = "]"; continue; }
        out += ch;
      }
      return out;
    },
    flush() {
      let out = "";
      if (fenceProbeLen > 0) { out += fenceProbeChar.repeat(fenceProbeLen); fenceProbeChar = ""; fenceProbeLen = 0; }
      if (tickRun > 0) out += flushTicks();
      if (linkStage > 0) { out += linkBuf; resetLink(); }
      return out;
    }
  };
}
