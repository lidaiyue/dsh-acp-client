import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";

import { destroyProxyAgents, proxiedFetch, resolveProxyUrl } from "../src/quota/proxy.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  destroyProxyAgents();
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

function connectProxy(onRequest) {
  const server = http.createServer((req, res) => {
    res.writeHead(405).end();
  });
  server.connectCount = 0;
  server.on("connect", (req, clientSocket, head) => {
    server.connectCount++;
    if (onRequest !== undefined) {
      onRequest(req, clientSocket, head);
      return;
    }
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  return server;
}

test("resolveProxyUrl prefers DSH_QUOTA_PROXY and ignores non-http schemes", () => {
  assert.equal(resolveProxyUrl({}), undefined);
  assert.equal(resolveProxyUrl({ DSH_QUOTA_PROXY: "http://127.0.0.1:7890" }).href, "http://127.0.0.1:7890/");
  assert.equal(resolveProxyUrl({ HTTPS_PROXY: "http://127.0.0.1:7890" }).port, "7890");
  assert.equal(resolveProxyUrl({ DSH_QUOTA_PROXY: "http://127.0.0.1:7897", HTTPS_PROXY: "http://127.0.0.1:7890" }).port, "7897");
  assert.equal(resolveProxyUrl({ DSH_QUOTA_PROXY: "socks5://127.0.0.1:7890" }), undefined);
  assert.equal(resolveProxyUrl({ DSH_QUOTA_PROXY: "not a url" }), undefined);
});

test("proxiedFetch tunnels through an HTTP proxy", async () => {
  const seen = [];
  const target = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hello: "world" }));
    });
  });
  const proxy = connectProxy();
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  try {
    const response = await proxiedFetch(
      `http://127.0.0.1:${targetPort}/quota?x=1`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant: "refresh" }),
      },
      new URL(`http://127.0.0.1:${proxyPort}`),
    );
    assert.equal(response.ok, true);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { hello: "world" });
    assert.deepEqual(seen, [{ method: "POST", url: "/quota?x=1", body: "grant=refresh" }]);
  } finally {
    await close(proxy);
    await close(target);
  }
});

test("proxiedFetch sends Proxy-Authorization when proxy URL includes credentials", async () => {
  let receivedAuth;
  const target = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const proxy = connectProxy((req, clientSocket) => {
    receivedAuth = req.headers["proxy-authorization"];
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  try {
    const response = await proxiedFetch(
      `http://127.0.0.1:${targetPort}/auth`,
      {},
      new URL(`http://alice:s%40cret@127.0.0.1:${proxyPort}`),
    );
    assert.equal(response.ok, true);
    assert.equal(receivedAuth, "Basic " + Buffer.from("alice:s@cret").toString("base64"));
  } finally {
    await close(proxy);
    await close(target);
  }
});

test("proxiedFetch preserves piggybacked head bytes sent with CONNECT 200", async () => {
  const proxy = connectProxy((req, clientSocket) => {
    const payload = JSON.stringify({ piggybacked: true });
    const httpReply =
      "HTTP/1.1 200 OK\r\n" +
      "Content-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      "Connection: close\r\n\r\n" +
      payload;
    // 把 CONNECT 200 与紧随其后的上游响应字节合并写入同一 TCP 包（隧道本身保持打开，等对端关闭时结束）。
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n" + httpReply);
    clientSocket.on("end", () => clientSocket.end());
    clientSocket.resume();
  });
  const proxyPort = await listen(proxy);
  try {
    const response = await proxiedFetch(
      "http://127.0.0.1:9/piggyback",
      {},
      new URL(`http://127.0.0.1:${proxyPort}`),
    );
    assert.equal(response.ok, true);
    assert.deepEqual(await response.json(), { piggybacked: true });
  } finally {
    await close(proxy);
  }
});

test("proxiedFetch honors AbortSignal", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled by test"));
  await assert.rejects(
    proxiedFetch("http://127.0.0.1:9/never", { signal: controller.signal }, new URL("http://127.0.0.1:9")),
    /cancelled by test/,
  );
});

test("proxiedFetch reports a refused CONNECT instead of falling back to direct", async () => {
  const proxy = connectProxy((req, socket) => {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  const proxyPort = await listen(proxy);
  try {
    await assert.rejects(
      proxiedFetch("http://127.0.0.1:9/never", {}, new URL(`http://127.0.0.1:${proxyPort}`)),
      /CONNECT 403/,
    );
  } finally {
    await close(proxy);
  }
});


test("proxiedFetch rejoins an idle tunnel for the same origin", async () => {
  let targetHits = 0;
  const target = http.createServer((req, res) => {
    targetHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ hit: targetHits }));
  });
  const proxy = connectProxy();
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  try {
    const first = await proxiedFetch(`http://127.0.0.1:${targetPort}/one`, {}, new URL(`http://127.0.0.1:${proxyPort}`));
    const second = await proxiedFetch(`http://127.0.0.1:${targetPort}/two`, {}, new URL(`http://127.0.0.1:${proxyPort}`));
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.deepEqual(await second.json(), { hit: 2 });
    assert.equal(proxy.connectCount, 1);
  } finally {
    await close(proxy);
    await close(target);
  }
});

test("proxiedFetch aborts a pending CONNECT", async () => {
  const sockets = [];
  const proxy = http.createServer((req, res) => res.writeHead(405).end());
  proxy.on("connect", (req, socket) => { sockets.push(socket); });
  const proxyPort = await listen(proxy);
  const controller = new AbortController();
  try {
    const pending = proxiedFetch(
      "http://127.0.0.1:9/never",
      { signal: controller.signal },
      new URL(`http://127.0.0.1:${proxyPort}`),
    );
    setTimeout(() => controller.abort(new Error("cancelled in tunnel")), 30);
    await assert.rejects(pending, /cancelled in tunnel/);
  } finally {
    for (const socket of sockets) socket.destroy();
    await close(proxy);
  }
});


test("proxiedFetch tolerates a literal percent in proxy credentials", async () => {
  let receivedAuth;
  const target = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const proxy = connectProxy((req, clientSocket) => {
    receivedAuth = req.headers["proxy-authorization"];
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  try {
    const response = await proxiedFetch(
      `http://127.0.0.1:${targetPort}/auth`,
      {},
      new URL(`http://alice:p%w@127.0.0.1:${proxyPort}`),
    );
    assert.equal(response.ok, true);
    assert.equal(receivedAuth, "Basic " + Buffer.from("alice:p%w").toString("base64"));
  } finally {
    await close(proxy);
    await close(target);
  }
});

test("proxiedFetch handles immediate proxy TCP RST after CONNECT 200 without crashing", async () => {
  const proxy = connectProxy((req, clientSocket) => {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => {
      if (typeof clientSocket.resetAndDestroy === "function") clientSocket.resetAndDestroy();
      else clientSocket.destroy();
    });
  });
  const proxyPort = await listen(proxy);
  let uncaught = null;
  const onUncaught = (err) => { uncaught = err; };
  process.on("uncaughtException", onUncaught);
  try {
    const t0 = Date.now();
    await assert.rejects(
      proxiedFetch("https://127.0.0.1:443/rst", {}, new URL(`http://127.0.0.1:${proxyPort}`)),
    );
    assert.ok(Date.now() - t0 < 2000, "RST must fail promptly");
    await assert.rejects(
      proxiedFetch("http://127.0.0.1:80/rst", {}, new URL(`http://127.0.0.1:${proxyPort}`)),
    );
    assert.equal(uncaught, null, "socket RST during handoff must not throw uncaughtException");
  } finally {
    process.removeListener("uncaughtException", onUncaught);
    await close(proxy);
  }
});

test("proxiedFetch fails promptly on clean EOF before TLS handshake completes", async () => {
  const sockets = [];
  const proxy = connectProxy((req, clientSocket) => {
    sockets.push(clientSocket);
    clientSocket.resume();
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    clientSocket.end();
  });
  const proxyPort = await listen(proxy);
  try {
    const t0 = Date.now();
    await assert.rejects(
      proxiedFetch("https://127.0.0.1:443/eof", {}, new URL(`http://127.0.0.1:${proxyPort}`)),
    );
    assert.ok(Date.now() - t0 < 2000, "clean EOF during TLS handshake must not hang until TIMEOUT_MS");

    const t1 = Date.now();
    await assert.rejects(
      proxiedFetch("http://127.0.0.1:80/eof", {}, new URL(`http://127.0.0.1:${proxyPort}`)),
    );
    assert.ok(Date.now() - t1 < 2000, "clean EOF on HTTP tunnel must fail promptly");
  } finally {
    for (const s of sockets) s.destroy();
    await close(proxy);
  }
});
