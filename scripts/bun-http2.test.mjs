import { test, expect } from "bun:test";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import { once } from "node:events";
import { HyperCore } from "../dist/index.js";
import { RestProtocol } from "@hyperttp/protocol-rest";
import { BunTransport } from "@hyperttp/transport-bun";

/**
 * @ru Проверяет автовыбор на реальном сервере; ядро импортируется из сборки.
 * @en Checks automatic selection against a real server using the built core.
 * @param http2 - Whether the loopback server speaks HTTP/2 prior knowledge.
 * @param options - Client configuration forwarded to HyperCore.
 * @param verify - Assertions to run with the client and observed requests/sessions.
 */
async function withServer(http2, options, verify) {
  const requests = [];
  const sessions = new Set();
  const logs = [];
  const server = http2 ? createHttp2Server() : createHttpServer();
  server.on("session", (session) => {
    sessions.add(session);
    // Keep closed sessions in the set so reuse and shutdown can be checked.
    session.on("error", () => {});
  });
  server.on("request", async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const observed = {
      version: request.httpVersion,
      method: request.method,
      path: request.url,
      body: Buffer.concat(chunks).toString(),
    };
    requests.push(observed);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(observed));
  });

  const core = new HyperCore({
    protocols: [RestProtocol],
    ...options,
    logger: (_level, message) => logs.push(message),
  });
  try {
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");
    const origin = `http://127.0.0.1:${address.port}`;
    await verify({ core, origin, requests, sessions });
    expect(await core.getTransportName()).toBe(BunTransport.name);
    expect(
      logs.some((message) => message.includes(`Selected transport "${BunTransport.name}"`)),
    ).toBe(true);
    const closedSessions = [...sessions].map((session) =>
      session.closed || session.destroyed
        ? Promise.resolve()
        : once(session, "close", { signal: AbortSignal.timeout(2_000) }),
    );
    await core.destroy();
    await Promise.all(closedSessions);
    expect([...sessions].every((session) => session.closed || session.destroyed)).toBe(true);
  } finally {
    await core.destroy();
    for (const session of sessions) session.destroy();
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections?.();
      await closed;
    }
  }
}

for (const network of [undefined, { http2: false }]) {
  test(`Bun automatically selects HTTP/2${network ? " over conflicting network.http2" : ""}`, async () => {
    const options = network ? { http2: true, network } : { http2: true };
    await withServer(true, options, async ({ core, origin, requests, sessions }) => {
      const first = await core.rest.get(`${origin}/first`);
      expect(first.status).toBe(200);
      expect(first.data).toEqual({ version: "2.0", method: "GET", path: "/first", body: "" });

      const payload = { message: "through-core" };
      const responses = await Promise.all([
        core.rest.post(`${origin}/echo`, payload),
        core.rest.get(`${origin}/parallel`),
      ]);
      expect(responses[0].data).toEqual({
        version: "2.0",
        method: "POST",
        path: "/echo",
        body: JSON.stringify(payload),
      });
      expect(responses[1].data).toEqual({
        version: "2.0",
        method: "GET",
        path: "/parallel",
        body: "",
      });
      expect(requests).toHaveLength(3);
      expect(requests.every((request) => request.version === "2.0")).toBe(true);
      expect(sessions.size).toBe(1);
    });
    if (network) expect(network.http2).toBe(false);
  }, 10_000);
}

test("Bun keeps HTTP/1.1 without the HTTP/2 option", async () => {
  await withServer(false, {}, async ({ core, origin, requests }) => {
    const response = await core.rest.get(`${origin}/default`);
    expect(response.status).toBe(200);
    expect(response.data).toEqual({ version: "1.1", method: "GET", path: "/default", body: "" });
    expect(requests).toHaveLength(1);
  });
}, 10_000);
