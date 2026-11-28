/**
 * Normalize `file://` Markdown link destinations produced by ACP agents into
 * DSH-native local file paths so DSH renders them as clickable file links
 * (with file icons, context menu, and right-sidebar preview + line jump)
 * instead of raw `<a href="file://...">` tags that browsers block with
 * `Not allowed to load local resource`.
 */

const FILE_SCHEME = "file://";
const MAX_LINK_BUFFER = 4096;

/**
 * Convert a `file://` URI into a local file destination accepted by DSH's
 * Markdown file-link parser (`Fp`: `/abs/path`, `C:/abs/path`, `//server/share`,
 * with optional `#L123`, `#L123-L456`, or `:123` line suffix).
 *
 * Percent-encoding in the path is preserved so spaces or parentheses do not
 * break Markdown link syntax; DSH decodes it via `decodeURIComponent`.
 */
export function fileUriToLocalTarget(uri) {
  if (typeof uri !== "string") return undefined;
  const trimmed = uri.trim();
  if (!/^file:\/\//i.test(trimmed)) return undefined;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "file:" || parsed.search !== "") return undefined;

  const rest = trimmed.slice(FILE_SCHEME.length);
  const hashIndex = rest.indexOf("#");
  const beforeHash = hashIndex < 0 ? rest : rest.slice(0, hashIndex);
  const rawHash = hashIndex < 0 ? "" : rest.slice(hashIndex + 1);
  if (beforeHash.includes("?")) return undefined;

  let rawPath;
  if (beforeHash.startsWith("/")) {
    rawPath = beforeHash;
  } else {
    const slash = beforeHash.indexOf("/");
    if (slash < 0) return undefined;
    const host = beforeHash.slice(0, slash);
    const afterHost = beforeHash.slice(slash);
    if (host.toLowerCase() === "localhost") {
      rawPath = afterHost;
    } else {
      rawPath = `//${host}${afterHost}`;
    }
  }

  // Windows drive URI: `file:///C:/a/b` or `file:///C%3A/a/b` -> `C:/a/b`
  if (/^\/[A-Za-z](?::|%3[Aa])(?:\/|$)/.test(rawPath)) {
    rawPath = rawPath.slice(1).replace(/^([A-Za-z])%3[Aa]/, "$1:");
  }

  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  if (decoded === "" || /[\u0000-\u001f\u007f]/.test(decoded)) return undefined;

  if (rawHash === "") return rawPath;

  // Normalize `#L125C3-L128C10` / `#125` -> `#L125-L128` / `#L125` so DSH parses line numbers.
  const lineMatch = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(rawHash);
  if (lineMatch !== null) {
    const start = Number(lineMatch[1]);
    const end = lineMatch[2] === undefined ? start : Number(lineMatch[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
      const normalizedHash = lineMatch[2] === undefined ? `#L${start}` : `#L${start}-L${end}`;
      return `${rawPath}${normalizedHash}`;
    }
  }

  return `${rawPath}#${rawHash}`;
}

/**
 * Streaming Markdown normalizer that rewrites `[label](file://...)` and
 * `[label](<file://...>)` destinations into DSH-native local paths across
 * arbitrary chunk boundaries while leaving fenced and inline code untouched.
 */
export function createFileLinkNormalizer() {
  let atLineStart = true;
  let lineIndent = 0;
  let lineEmpty = true;

  // Fenced code block state (``` or ~~~)
  let fenceChar = "";
  let fenceLen = 0;
  let fenceProbeChar = "";
  let fenceProbeLen = 0;
  let fenceClosing = false;

  // Inline code span state (`...`)
  let inlineTicks = 0;
  let tickRun = 0;

  // Link destination state:
  // 0 = idle
  // 1 = saw `]`
  // 2 = saw `](`, scanning optional spaces, optional `<`, and `file://` prefix
  // 3 = inside `file://...` URI until `)` / `>` / whitespace / newline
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
    if (inlineTicks === 0) {
      inlineTicks = tickRun;
    } else if (tickRun === inlineTicks) {
      inlineTicks = 0;
    }
    tickRun = 0;
    return ticks;
  }

  function finalizeFenceProbe(ch) {
    // Only called while atLineStart && fenceProbeLen > 0 and ch !== fenceProbeChar
    const probe = fenceProbeChar.repeat(fenceProbeLen);
    const probeChar = fenceProbeChar;
    const probeLen = fenceProbeLen;
    fenceProbeChar = "";
    fenceProbeLen = 0;

    if (fenceChar === "") {
      if (probeLen >= 3 && (probeChar === "~" || ch !== "`")) {
        // Note: backtick info strings cannot contain backticks, but entering
        // fence here is accurate for standard Markdown; if backtick appears
        // later on info line, that's extremely rare in agent output.
        fenceChar = probeChar;
        fenceLen = probeLen;
        atLineStart = false;
        lineEmpty = false;
        return probe;
      }
      // Not a fence opening; if backticks, treat them as inline code ticks.
      atLineStart = false;
      lineEmpty = false;
      if (probeChar === "`") {
        if (inlineTicks === 0) inlineTicks = probeLen;
        else if (probeLen === inlineTicks) inlineTicks = 0;
      }
      return probe;
    }

    // Inside a fenced block: a closing fence must match char, length >= fenceLen,
    // and have only optional spaces/tabs before newline/EOF.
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

  // Result of stepping one character while inside link state machine:
  // `{ text, replay }`: when `replay` is true, `ch` was not consumed and must
  // be re-processed by the main loop (so backticks, newlines, or a new `]`
  // follow normal state transitions).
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
        if (linkBuf.length < MAX_LINK_BUFFER) {
          linkBuf += ch;
          return { text: "", replay: false };
        }
        const out = linkBuf;
        resetLink();
        return { text: out, replay: true };
      }
      if (linkSchemeMatched === 0 && !linkAngle && ch === "<") {
        linkBuf += "<";
        linkAngle = true;
        return { text: "", replay: false };
      }
      if (ch.toLowerCase() === FILE_SCHEME[linkSchemeMatched]) {
        if (linkSchemeMatched === 0) linkUriStart = linkBuf.length;
        linkBuf += ch;
        linkSchemeMatched += 1;
        if (linkSchemeMatched === FILE_SCHEME.length) {
          linkStage = 3;
          linkParenDepth = 0;
        }
        return { text: "", replay: false };
      }
      const out = linkBuf;
      resetLink();
      return { text: out, replay: true };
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
        if (ch === "\n" || ch === "\r") {
          return { text: out, replay: true };
        }
        return { text: `${out}${ch}`, replay: false };
      }
      if (!linkAngle) {
        if (ch === "(") linkParenDepth += 1;
        else if (ch === ")" && linkParenDepth > 0) linkParenDepth -= 1;
      }
      linkBuf += ch;
      if (linkBuf.length > MAX_LINK_BUFFER) {
        const out = linkBuf;
        resetLink();
        return { text: out, replay: false };
      }
      return { text: "", replay: false };
    }

    return { text: ch, replay: false };
  }

  function push(chunk) {
    if (typeof chunk !== "string" || chunk === "") return "";
    let out = "";

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];

      // Complete pending backtick run if current char is not a backtick.
      if (tickRun > 0 && ch !== "`") {
        out += flushTicks();
      }

      // If mid-link, feed the link state machine first; on bail-out, replay `ch`
      // so backticks / newlines / fresh `]` are handled normally.
      if (linkStage > 0) {
        const step = stepLinkChar(ch);
        out += step.text;
        if (step.replay) {
          i -= 1;
        } else if (ch !== " " && ch !== "\t") {
          atLineStart = false;
          lineEmpty = false;
        }
        continue;
      }

      // Line-start fence detection (applies when not inside inline code).
      if (atLineStart && inlineTicks === 0) {
        if (fenceProbeLen === 0 && ch === " " && lineIndent < 3) {
          lineIndent += 1;
          out += ch;
          continue;
        }
        if (fenceProbeLen === 0 && (ch === "`" || ch === "~")) {
          fenceProbeChar = ch;
          fenceProbeLen = 1;
          continue;
        }
        if (fenceProbeLen > 0) {
          if (ch === fenceProbeChar) {
            fenceProbeLen += 1;
            continue;
          }
          out += finalizeFenceProbe(ch);
          // Fall through to process `ch` normally on the same iteration.
        }
      }

      if (ch === "\n") {
        out += ch;
        if (fenceClosing) {
          fenceChar = "";
          fenceLen = 0;
          fenceClosing = false;
        }
        // Blank line closes any stray unclosed inline code span (CommonMark paragraph break).
        if (lineEmpty && fenceChar === "" && inlineTicks > 0) {
          inlineTicks = 0;
        }
        atLineStart = true;
        lineIndent = 0;
        lineEmpty = true;
        continue;
      }

      if (ch === "\r") {
        out += ch;
        continue;
      }

      if (fenceChar !== "") {
        if (fenceClosing && ch !== " " && ch !== "\t") {
          fenceClosing = false;
        }
        atLineStart = false;
        lineEmpty = false;
        out += ch;
        continue;
      }

      atLineStart = false;
      if (ch !== " " && ch !== "\t") lineEmpty = false;

      if (ch === "`") {
        tickRun += 1;
        continue;
      }

      if (inlineTicks > 0) {
        out += ch;
        continue;
      }

      if (ch === "]") {
        linkStage = 1;
        linkBuf = "]";
        continue;
      }

      out += ch;
    }

    return out;
  }

  function flush() {
    let out = "";
    if (fenceProbeLen > 0) {
      out += fenceProbeChar.repeat(fenceProbeLen);
      fenceProbeChar = "";
      fenceProbeLen = 0;
    }
    if (tickRun > 0) {
      out += flushTicks();
    }
    if (linkStage > 0) {
      out += linkBuf;
      resetLink();
    }
    return out;
  }

  return { push, flush };
}

/** One-shot helper for normalizing all `file://` Markdown links in a string. */
export function normalizeFileLinks(text) {
  if (typeof text !== "string" || text === "") return text;
  const normalizer = createFileLinkNormalizer();
  return normalizer.push(text) + normalizer.flush();
}
