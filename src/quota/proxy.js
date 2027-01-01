import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

// 只有境外几家（Grok / ChatGPT / Antigravity）的额度接口需要代理，境内 GLM / WorkBuddy 直连。
// 代理只在这里按请求注入，不动宿主进程的全局 HTTPS_PROXY。
const TIMEOUT_MS = 8_000;
const IDLE_TTL_MS = 60_000;
const MAX_SOCKETS = 4;
const MAX_FREE_SOCKETS = 2;
const MAX_AGENTS = 16;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const ENV_KEYS = ["DSH_QUOTA_PROXY", "HTTPS_PROXY", "https_proxy"];
const idleBoundSockets = new WeakSet();
const noop = () => {};

export function resolveProxyUrl(env = process.env) {
  for (const key of ENV_KEYS) {
    const raw = env[key];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    try {
      const parsed = new URL(raw.trim());
      // socks5 之类不在这里实现：本地 HTTP 代理（7890）已经够用，别静默走错协议。
      if (parsed.protocol === "http:") return parsed;
    } catch {
      // 值不合法就当没配，别让额度芯片因为一个手滑的变量整片变红。
    }
  }
  return undefined;
}

function encodeBody(body) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("unsupported proxy request body type");
}

function stripBrackets(hostname) {
  const name = String(hostname || "");
  return name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
}

function decodeAuthPart(value) {
  const raw = value || "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function proxyAuthHeader(proxy) {
  if (!proxy.username && !proxy.password) return undefined;
  const user = decodeAuthPart(proxy.username);
  const pass = decodeAuthPart(proxy.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function abortError(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  const error = new Error(signal && signal.reason ? String(signal.reason) : "quota proxy request aborted");
  error.name = "AbortError";
  return error;
}

function bindSignal(signal, onAbort) {
  if (!signal) return () => {};
  if (signal.aborted) {
    onAbort(abortError(signal));
    return () => {};
  }
  const listener = () => onAbort(abortError(signal));
  signal.addEventListener("abort", listener, { once: true });
  return () => signal.removeEventListener("abort", listener);
}

function authorityOf(host, port) {
  const name = String(host || "");
  return `${name.includes(":") && !name.startsWith("[") ? `[${name}]` : name}:${port}`;
}

function connectTunnel(proxy, authority, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const headers = { host: authority };
    const auth = proxyAuthHeader(proxy);
    if (auth !== undefined) headers["proxy-authorization"] = auth;

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      unbind();
      fn(value);
    };

    const req = http.request({
      host: stripBrackets(proxy.hostname),
      port: Number(proxy.port) || 80,
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
      timeout: TIMEOUT_MS,
    });
    const unbind = bindSignal(signal, (error) => {
      req.destroy(error);
      finish(reject, error);
    });
    req.on("connect", (res, socket, head) => {
      // Immediately attach error/close listeners before resolving so a proxy TCP RST
      // during async handoff cannot become an unhandled 'error' event and crash the host.
      let handoffError = null;
      let handoffClosed = false;
      const onHandoffError = (error) => {
        if (handoffError === null) handoffError = error;
      };
      const onHandoffClose = () => {
        handoffClosed = true;
      };
      socket.on("error", onHandoffError);
      socket.once("close", onHandoffClose);

      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(reject, new Error(`quota proxy CONNECT ${res.statusCode}`));
        return;
      }
      // 代理可能把 200 响应和后续隧道字节（如 TLS ServerHello）粘在同一个包里返回，
      // 必须先 pause 再立刻 unshift，防止在切入 exchange 之前丢字节或被提前到来的 FIN 截断。
      socket.setTimeout(0);
      socket.pause();
      if (head && head.length > 0) socket.unshift(head);
      socket.__dshHandoff = {
        get error() { return handoffError; },
        get closed() { return handoffClosed; },
        detach() {
          socket.removeListener("error", onHandoffError);
          socket.removeListener("close", onHandoffClose);
          delete socket.__dshHandoff;
        },
      };
      finish(resolve, socket);
    });
    req.on("timeout", () => req.destroy(new Error("quota proxy CONNECT timed out")));
    req.on("error", (error) => finish(reject, error));
    req.end();
  });
}

// 空闲连接 60 秒后主动关闭，避免代理端已经把隧道回收后还留着死连接。
function attachIdleExpiry(agent) {
  const keepSocketAlive = agent.keepSocketAlive.bind(agent);
  const reuseSocket = agent.reuseSocket.bind(agent);
  agent.keepSocketAlive = (socket) => {
    const kept = keepSocketAlive(socket);
    if (kept === false) return kept;
    clearTimeout(socket.__dshQuotaIdle);
    socket.__dshQuotaIdle = setTimeout(() => socket.destroy(), IDLE_TTL_MS);
    socket.__dshQuotaIdle.unref?.();
    if (!idleBoundSockets.has(socket)) {
      idleBoundSockets.add(socket);
      socket.once("close", () => clearTimeout(socket.__dshQuotaIdle));
    }
    return kept;
  };
  agent.reuseSocket = (socket, req) => {
    clearTimeout(socket.__dshQuotaIdle);
    return reuseSocket(socket, req);
  };
}

function agentOptions() {
  return {
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: MAX_SOCKETS,
    maxFreeSockets: MAX_FREE_SOCKETS,
  };
}

function initTunnelTracking(agent) {
  agent._destroyed = false;
  agent._pendingControllers = new Set();
  agent._activeConnects = 0;
  agent._connectQueue = [];
}

function destroyTrackedTunnels(agent) {
  agent._destroyed = true;
  const error = new Error("quota proxy agent destroyed");
  for (const controller of agent._pendingControllers) {
    try { controller.abort(error); } catch {}
  }
  agent._pendingControllers.clear();
  while (agent._connectQueue.length > 0) {
    const waiter = agent._connectQueue.shift();
    waiter.cancel(error);
  }
}

function runTrackedTunnel(agent, callerSignal, onError, start) {
  if (agent._destroyed) {
    onError(new Error("quota proxy agent destroyed"));
    return;
  }
  if (callerSignal?.aborted) {
    onError(abortError(callerSignal));
    return;
  }

  const controller = new AbortController();
  agent._pendingControllers.add(controller);
  const unbindCaller = bindSignal(callerSignal, (error) => controller.abort(error));
  const maxPending = typeof agent.maxSockets === "number" && agent.maxSockets > 0 ? agent.maxSockets : MAX_SOCKETS;

  let released = false;
  let acquired = false;
  const release = () => {
    if (released) return;
    released = true;
    unbindCaller();
    agent._pendingControllers.delete(controller);
    if (acquired) {
      acquired = false;
      agent._activeConnects = Math.max(0, agent._activeConnects - 1);
      while (agent._connectQueue.length > 0 && agent._activeConnects < maxPending) {
        const next = agent._connectQueue.shift();
        if (next.run()) break;
      }
    }
  };

  const launch = () => {
    if (agent._destroyed) {
      release();
      onError(new Error("quota proxy agent destroyed"));
      return false;
    }
    if (controller.signal.aborted) {
      release();
      onError(abortError(controller.signal));
      return false;
    }
    acquired = true;
    agent._activeConnects += 1;
    start(controller.signal, release);
    return true;
  };

  if (agent._activeConnects < maxPending) {
    launch();
    return;
  }

  let queued = true;
  const waiter = {
    run() {
      if (!queued) return false;
      queued = false;
      unbindWaitAbort();
      return launch();
    },
    cancel(error) {
      if (!queued) return;
      queued = false;
      unbindWaitAbort();
      release();
      onError(error);
    },
  };
  const unbindWaitAbort = bindSignal(controller.signal, (error) => {
    if (!queued) return;
    queued = false;
    const idx = agent._connectQueue.indexOf(waiter);
    if (idx !== -1) agent._connectQueue.splice(idx, 1);
    release();
    onError(error);
  });
  agent._connectQueue.push(waiter);
}

class ProxiedHttpsAgent extends https.Agent {
  constructor(proxy, options) {
    super(options);
    this.proxy = proxy;
    initTunnelTracking(this);
  }

  destroy() {
    destroyTrackedTunnels(this);
    super.destroy();
  }

  createConnection(options, callback) {
    const callerSignal = options.__dshQuotaSignal;
    const authority = authorityOf(options.host, options.port || 443);
    let settled = false;
    let rawSocket;
    let tlsSocket;
    let handshakeTimer;
    let cleanupEarlyListeners = () => {};
    let cleanupErrorListeners = () => {};
    let unbindAbort = () => {};
    let releaseSlot = () => {};

    const settle = (error, socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      cleanupEarlyListeners();
      unbindAbort();
      releaseSlot();
      if (error) {
        // Keep a noop error listener on dying sockets so deferred TLS errors
        // (e.g. TLSSocket.onConnectEnd in nextTick) can never become uncaught exceptions.
        rawSocket?.on("error", noop);
        tlsSocket?.on("error", noop);
        cleanupErrorListeners();
        callback(error);
      } else {
        callback(null, socket);
        cleanupErrorListeners();
      }
    };

    runTrackedTunnel(this, callerSignal, (error) => settle(error), (signal, release) => {
      releaseSlot = release;
      unbindAbort = bindSignal(signal, (error) => {
        cleanupEarlyListeners();
        rawSocket?.on("error", noop);
        tlsSocket?.on("error", noop);
        tlsSocket?.destroy();
        rawSocket?.destroy();
        settle(error);
      });

      connectTunnel(this.proxy, authority, signal).then((raw) => {
        rawSocket = raw;
        const handoff = raw.__dshHandoff;
        if (settled) {
          raw.on("error", noop);
          handoff?.detach();
          raw.destroy();
          return;
        }
        if (handoff?.error || handoff?.closed || raw.destroyed || raw.readableEnded) {
          const earlyError = handoff?.error || Object.assign(
            new Error("quota proxy tunnel closed before TLS handshake"),
            { code: "ECONNRESET" },
          );
          raw.on("error", noop);
          handoff?.detach();
          raw.destroy();
          settle(earlyError);
          return;
        }
        const servername = stripBrackets(options.servername || options.host || "");
        const tlsOptions = {
          socket: raw,
          ALPNProtocols: ["http/1.1"],
        };
        if (servername !== "" && net.isIP(servername) === 0) {
          tlsOptions.servername = servername;
        }
        let socket;
        try {
          socket = tls.connect(tlsOptions);
        } catch (error) {
          raw.on("error", noop);
          handoff?.detach();
          raw.destroy();
          settle(error);
          return;
        }
        tlsSocket = socket;
        const onEarlyClose = () => {
          const error = new Error("quota proxy TLS handshake closed prematurely");
          error.code = "ECONNRESET";
          raw.on("error", noop);
          socket.on("error", noop);
          socket.destroy();
          raw.destroy();
          settle(error);
        };
        const onSocketError = (error) => {
          raw.on("error", noop);
          socket.on("error", noop);
          socket.destroy();
          raw.destroy();
          settle(error);
        };
        cleanupEarlyListeners = () => {
          raw.removeListener("close", onEarlyClose);
          raw.removeListener("end", onEarlyClose);
          socket.removeListener("close", onEarlyClose);
          socket.removeListener("end", onEarlyClose);
        };
        cleanupErrorListeners = () => {
          raw.removeListener("error", onSocketError);
          socket.removeListener("error", onSocketError);
        };
        raw.on("error", onSocketError);
        handoff?.detach();
        socket.on("error", onSocketError);
        raw.once("close", onEarlyClose);
        raw.once("end", onEarlyClose);
        socket.once("close", onEarlyClose);
        socket.once("end", onEarlyClose);

        handshakeTimer = setTimeout(() => {
          const error = new Error("quota proxy TLS handshake timed out");
          error.code = "ETIMEDOUT";
          raw.on("error", noop);
          socket.on("error", noop);
          socket.destroy();
          raw.destroy();
          settle(error);
        }, TIMEOUT_MS);
        handshakeTimer.unref?.();
        socket.once("secureConnect", () => settle(null, socket));
        raw.resume();
      }, (error) => settle(error));
    });
  }
}

class ProxiedHttpAgent extends http.Agent {
  constructor(proxy, options) {
    super(options);
    this.proxy = proxy;
    initTunnelTracking(this);
  }

  destroy() {
    destroyTrackedTunnels(this);
    super.destroy();
  }

  createConnection(options, callback) {
    const callerSignal = options.__dshQuotaSignal;
    const authority = authorityOf(options.host, options.port || 80);
    let settled = false;
    let rawSocket;
    let unbindAbort = () => {};
    let releaseSlot = () => {};

    const settle = (error, socket) => {
      if (settled) return;
      settled = true;
      unbindAbort();
      releaseSlot();
      if (error) callback(error);
      else callback(null, socket);
    };

    runTrackedTunnel(this, callerSignal, (error) => settle(error), (signal, release) => {
      releaseSlot = release;
      unbindAbort = bindSignal(signal, (error) => {
        rawSocket?.on("error", noop);
        rawSocket?.destroy();
        settle(error);
      });

      connectTunnel(this.proxy, authority, signal).then((raw) => {
        rawSocket = raw;
        const handoff = raw.__dshHandoff;
        if (settled) {
          raw.on("error", noop);
          handoff?.detach();
          raw.destroy();
          return;
        }
        if (handoff?.error || handoff?.closed || raw.destroyed || raw.readableEnded) {
          const earlyError = handoff?.error || Object.assign(
            new Error("quota proxy tunnel closed prematurely"),
            { code: "ECONNRESET" },
          );
          raw.on("error", noop);
          handoff?.detach();
          raw.destroy();
          settle(earlyError);
          return;
        }
        settle(null, raw);
        handoff?.detach();
        // CONNECT 200 可能和上游响应粘在同一个包里；等客户端把解析器挂上后再恢复读取。
        setImmediate(() => {
          if (!raw.destroyed) raw.resume();
        });
      }, (error) => settle(error));
    });
  }
}

const agents = new Map();

function agentFor(proxy, secure) {
  const key = `${secure ? "https" : "http"}|${proxy.href}`;
  let agent = agents.get(key);
  if (agent !== undefined) {
    agents.delete(key);
    agents.set(key, agent);
    return agent;
  }
  while (agents.size >= MAX_AGENTS) {
    const oldestKey = agents.keys().next().value;
    const oldest = agents.get(oldestKey);
    agents.delete(oldestKey);
    oldest?.destroy();
  }
  agent = secure
    ? new ProxiedHttpsAgent(proxy, agentOptions())
    : new ProxiedHttpAgent(proxy, agentOptions());
  attachIdleExpiry(agent);
  agents.set(key, agent);
  return agent;
}

export function destroyProxyAgents() {
  for (const agent of agents.values()) agent.destroy();
  agents.clear();
}

// 形状对齐 fetch 的那几个字段（ok / status / json），调用方无需分支。
export async function proxiedFetch(target, init = {}, proxy) {
  if (init.signal?.aborted) throw abortError(init.signal);
  const url = new URL(String(target));
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError(`unsupported protocol: ${url.protocol}`);
  }
  const secure = url.protocol === "https:";
  const transport = secure ? https : http;
  const agent = agentFor(proxy, secure);
  const body = encodeBody(init.body);
  const normalized = new Headers(init.headers ?? undefined);
  const headers = Object.fromEntries(normalized.entries());
  if (body !== undefined) headers["content-length"] = Buffer.byteLength(body);
  else delete headers["content-length"];
  headers.host = url.host;

  return new Promise((resolve, reject) => {
    let settled = false;
    let unbind = () => {};
    let deadlineTimer;
    const deadlineController = init.signal ? undefined : new AbortController();
    const effectiveSignal = init.signal ?? deadlineController.signal;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      unbind();
      fn(value);
    };

    if (deadlineController) {
      deadlineTimer = setTimeout(() => {
        const error = new Error("quota proxy request timed out");
        error.code = "ETIMEDOUT";
        deadlineController.abort(error);
      }, TIMEOUT_MS * 2);
      deadlineTimer.unref?.();
    }

    const req = transport.request({
      method: init.method ?? "GET",
      host: stripBrackets(url.hostname),
      port: url.port || (secure ? 443 : 80),
      path: url.pathname + url.search,
      headers,
      agent,
      // Agent.createConnection 拿不到请求的 signal，借自定义字段把中止信号传进去。
      __dshQuotaSignal: effectiveSignal,
    }, (res) => {
      const chunks = [];
      let totalBytes = 0;
      res.on("data", (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          const error = new Error("quota proxy response exceeded size limit");
          req.destroy(error);
          res.destroy(error);
          finish(reject, error);
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", (error) => finish(reject, error));
      res.on("aborted", () => finish(reject, new Error("quota proxy response aborted")));
      res.on("close", () => {
        if (!res.complete) finish(reject, new Error("quota proxy response closed prematurely"));
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const responseHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (Array.isArray(v)) {
            for (const item of v) responseHeaders.append(k, String(item));
          } else if (v !== undefined) {
            responseHeaders.set(k, String(v));
          }
        }
        finish(resolve, {
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: responseHeaders,
          json: async () => JSON.parse(text),
          text: async () => text,
        });
      });
    });
    unbind = bindSignal(effectiveSignal, (error) => {
      req.destroy(error);
      finish(reject, error);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("quota proxy request timed out")));
    req.on("error", (error) => finish(reject, error));
    if (body !== undefined) req.write(body);
    req.end();
  });
}
