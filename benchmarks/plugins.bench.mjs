import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Session } from "node:inspector";
import { writeFile } from "node:fs/promises";

import { fileURLToPath } from "node:url";
import { HyperCore } from "../src/index.ts";
import { withSerializer } from "@hyperttp/serializer";
import { createRetryPlugin } from "@hyperttp/retry";
import { withRateLimit } from "@hyperttp/ratelimit";
import { withQueue } from "@hyperttp/queue";
import { withParser } from "@hyperttp/parser";
import { withMetrics } from "@hyperttp/metrics";
import { withInterceptors } from "@hyperttp/interceptors";
import { withInflight } from "@hyperttp/inflight";
import { withCrypto } from "@hyperttp/crypto";
import { withCache } from "@hyperttp/cache";
import { withAuth } from "@hyperttp/auth";
import { measureAllocations } from "./allocations.mjs";

function positiveInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
const digestAlgorithm = "SHA-384";
const iterations = positiveInt("BENCH_ALLOCATION_ITERATIONS", 5000);
const rounds = positiveInt("BENCH_ROUNDS", 3);
const warmupMs = positiveInt("BENCH_WARMUP_MS", 300);
const durationMs = positiveInt("BENCH_DURATION_MS", 500);
// Matches HyperClient.useDefaultPlugins registration order. Core phase sorting
// determines hook execution order, which is reported separately for each case.
const factories = {
  retry: () => createRetryPlugin(),
  interceptors: () => withInterceptors({ request: (req) => req, response: (res) => res }),
  auth: () =>
    withAuth({
      allowedOrigins: ["https://bench.test"],
      bearer: { getToken: () => "benchmark-only-token" },
    }),
  serializer: () => withSerializer(),
  metrics: () => withMetrics({ maxHistory: 100, ttl: 3600000 }),
  inflight: () => withInflight(),
  cache: () => withCache(),
  ratelimit: () =>
    withRateLimit({ enabled: true, maxRequests: Number.MAX_SAFE_INTEGER, windowMs: 1 }),
  queue: () => withQueue({ enabled: true, maxConcurrent: 1000 }),
  crypto: () => withCrypto(),
  parser: () => withParser(),
};
const order = Object.keys(factories);
const formBody = {
  grant_type: "client_credentials",
  scope: "read write",
  tags: ["a", "b"],
  message: "Привет 🔐",
  timestamp: "1700000000",
};
const formQuery = "?tag=a&tag=b&q=hello+world&unicode=%F0%9F%94%90";
const cases = [
  ...[
    ["form/baseline", []],
    ["form/serializer", ["serializer"]],
    ["form/auth-query", ["auth"]],
    ["form/serializer-auth", ["auth", "serializer"]],
    ["form/all", order],
    ["form/without-crypto", order.filter((name) => name !== "crypto")],
  ].map(([name, plugins]) => ({ name, plugins, form: true })),
  { name: "baseline", plugins: [] },
  { name: "control/webcrypto-digest", plugins: [], workload: "digest-control" },
  ...order.map((name) => ({ name: `single/${name}`, plugins: [name] })),
  ...order.slice(1).map((_, i) => ({ name: `prefix/${i + 2}`, plugins: order.slice(0, i + 2) })),
  ...order.map((name) => ({
    name: `without/${name}`,
    plugins: order.filter((key) => key !== name),
  })),
  { name: "cache/baseline-get", plugins: [], workload: "get" },
  { name: "cache/baseline-store", plugins: [], workload: "cache-store" },
  { name: "cache/baseline-json-store", plugins: [], workload: "cache-store", objectData: true },
  { name: "cache/hit", plugins: ["cache"], workload: "cache-hit" },
  { name: "cache/miss", plugins: ["cache"], workload: "cache-miss" },
  { name: "cache/store-evict", plugins: ["cache"], workload: "cache-store" },
  { name: "cache/json-hit", plugins: ["cache"], workload: "cache-hit", objectData: true },
  { name: "cache/json-store-evict", plugins: ["cache"], workload: "cache-store", objectData: true },
  { name: "cache/inflight-pair", plugins: ["cache"], workload: "cache-pair", objectData: true },
  { name: "inflight/primary", plugins: ["inflight"], workload: "get" },
  { name: "inflight/pair", plugins: ["inflight"], workload: "pair" },
];

async function fixture(spec) {
  if (spec.workload === "digest-control") {
    const bytes = new TextEncoder().encode('{"id":1}');
    return {
      run: () => crypto.subtle.digest(digestAlgorithm, bytes),
      calls: () => 0,
      dispose: () => {},
      phases: [],
    };
  }
  const plugins = spec.plugins.map((name) =>
    name === "cache" && spec.workload === "cache-miss"
      ? withCache({ shouldStoreResponse: () => false })
      : name === "cache" && spec.workload === "cache-pair"
        ? withCache({ shouldStoreResponse: () => false })
        : name === "auth" && spec.form
          ? withAuth({
              allowedOrigins: ["https://bench.test"],
              credentials: {
                type: "api-key",
                location: "query",
                name: "api-key",
                getValue: () => "test + 🔐",
              },
            })
          : factories[name](),
  );
  let calls = 0;
  let lastPrepared;
  const raw = Object.freeze({
    status: 200,
    statusText: "OK",
    headers: Object.freeze({ "content-type": "application/json" }),
    body: '{"value":42}',
  });
  const transport = {
    execute(prepared) {
      calls++;
      lastPrepared = prepared;
      return Promise.resolve(raw);
    },
    close() {},
  };
  const core = new HyperCore({ plugins, retry: { maxRetries: 0 } }, transport);
  core.registerSender({
    protocol: "rest",
    prepare: (req) => req.input,
    send: (prepared, transport) => transport.execute(prepared),
    parse: (raw) => ({
      protocol: "rest",
      ok: true,
      status: raw.status,
      headers: raw.headers,
      data: spec.objectData ? JSON.parse(raw.body) : raw.body,
      raw,
    }),
  });
  const request = {
    protocol: "rest",
    input: {
      method: spec.workload ? "GET" : "POST",
      url: `https://bench.test/items${spec.form ? formQuery : ""}`,
      headers: spec.form ? { "content-type": "application/x-www-form-urlencoded" } : {},
      ...(!spec.workload ? { body: spec.form ? formBody : { id: 1 } } : {}),
    },
  };
  let sequence = 0;
  const send = () => {
    if (spec.workload === "cache-store") {
      // Every send misses and stores. Bound memory via the default 1000-entry LRU.
      // Key cardinality and URL allocation are identical in the matching control.
      return core.send({
        ...request,
        input: { ...request.input, url: `https://bench.test/items/${sequence++}` },
      });
    }
    return core.send(request);
  };
  const run =
    spec.workload === "pair" || spec.workload === "cache-pair"
      ? () => Promise.all([send(), send()])
      : send;
  try {
    const first = await run();
    const result = Array.isArray(first) ? first[0] : first;
    assert.equal(result.status, 200);
    assert.deepEqual(
      result.data,
      spec.objectData || spec.plugins.includes("parser") ? { value: 42 } : raw.body,
    );
    if (spec.plugins.includes("serializer") && !spec.workload)
      assert.equal(
        lastPrepared.body,
        spec.form ? new URLSearchParams(formBody).toString() : '{"id":1}',
      );
    if (spec.plugins.includes("auth") && spec.form) {
      const expected = new URL(request.input.url);
      expected.searchParams.set("api-key", "test + 🔐");
      assert.equal(lastPrepared.url, expected.href);
    }
    if (spec.plugins.includes("auth") && !spec.form)
      assert.equal(
        new Headers(lastPrepared.headers).get("authorization"),
        "Bearer benchmark-only-token",
      );
    if (spec.plugins.includes("crypto") && !spec.workload) {
      const body =
        typeof lastPrepared.body === "string"
          ? lastPrepared.body
          : JSON.stringify(lastPrepared.body);
      const digest = await crypto.subtle.digest(digestAlgorithm, new TextEncoder().encode(body));
      const expected = `sha-384=:${Buffer.from(digest).toString("base64")}:`;
      assert.equal(new Headers(lastPrepared.headers).get("content-digest"), expected);
    }
    if (spec.plugins.includes("metrics")) assert.equal(core.getAllMetrics().length, 1);
    const previous = calls;
    await run();
    assert.equal(calls - previous, spec.workload === "cache-hit" ? 0 : 1);
    return {
      run,
      calls: () => calls,
      dispose: () => core.destroy(),
      phases: plugins.map((plugin) => ({ name: plugin.name, phase: plugin.phase ?? "START" })),
    };
  } catch (error) {
    await core.destroy();
    throw error;
  }
}

async function child(spec) {
  const testCase = await fixture(spec);
  try {
    const deadline = performance.now() + warmupMs;
    do {
      for (let i = 0; i < 16; i++) await testCase.run();
    } while (performance.now() < deadline);
    // Profile only warmed throughput, never startup or allocation sampling.
    const cpuSession = process.env.BENCH_CPU_PROFILE ? new Session() : undefined;
    const cpuPost = (method, params = {}) =>
      new Promise((resolve, reject) => {
        cpuSession.post(method, params, (error, result) =>
          error ? reject(error) : resolve(result),
        );
      });
    if (cpuSession) {
      cpuSession.connect();
      await cpuPost("Profiler.enable");
      await cpuPost("Profiler.setSamplingInterval", { interval: 100 });
      await cpuPost("Profiler.start");
    }
    // Throughput and allocation sampling never overlap.
    const start = performance.now();
    let count = 0;
    do {
      for (let i = 0; i < 16; i++) {
        await testCase.run();
        count++;
      }
    } while (performance.now() - start < durationMs);
    const opsPerSecond = (count * 1000) / (performance.now() - start);
    if (cpuSession) {
      try {
        const { profile } = await cpuPost("Profiler.stop");
        await writeFile(process.env.BENCH_CPU_PROFILE, JSON.stringify(profile));
      } finally {
        cpuSession.disconnect();
      }
    }
    const samples = [];
    for (let i = 0; i < positiveInt("BENCH_LATENCY_SAMPLES", 2000); i++) {
      const before = performance.now();
      await testCase.run();
      samples.push((performance.now() - before) * 1000);
    }
    samples.sort((a, b) => a - b);
    const p50 = samples[Math.ceil(samples.length * 0.5) - 1];
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
    const before = testCase.calls();
    const allocations = await measureAllocations(testCase.run, iterations, {
      profilePath: process.env.BENCH_HEAP_PROFILE,
    });
    assert.equal(
      testCase.calls() - before,
      spec.workload === "cache-hit" || spec.workload === "digest-control" ? 0 : iterations,
    );
    console.log(
      JSON.stringify({ ...spec, opsPerSecond, p50, p95, ...allocations, phases: testCase.phases }),
    );
  } finally {
    await testCase.dispose();
  }
}

if (process.argv[2] === "--case") {
  const spec = cases.find((item) => item.name === process.argv[3]);
  assert.ok(spec, "Unknown scenario");
  await child(spec);
} else {
  const filter = process.env.BENCH_FILTER;
  const selected = filter ? cases.filter((spec) => new RegExp(filter).test(spec.name)) : cases;
  assert.ok(selected.length, "No matching scenarios");
  assert.ok(
    !process.env.BENCH_CPU_PROFILE && !process.env.BENCH_HEAP_PROFILE,
    "Use --case <scenario> for profile output to avoid overwriting profiles across child processes",
  );
  console.log(
    `Node ${process.version}; local core TypeScript source via tsx; published plugin packages; ${digestAlgorithm}; ${iterations} allocation operations; ${rounds} rounds`,
  );
  console.log(
    "Synthetic REST sender, no network. POST: JSON body, digest-only crypto, retry maxRetries=0, unrestricted queue/limiter. Cache/inflight active GET paths measured separately. Cache: hit/miss use a stable GET key; miss disables storage; store-evict uses unique GET URLs and the default bounded LRU; json cases parse object data; inflight-pair disables storage. Pair = two sends per operation.",
  );
  const results = new Map(selected.map((spec) => [spec.name, []]));
  for (let round = 0; round < rounds; round++) {
    const offset = round % selected.length;
    for (const spec of selected.slice(offset).concat(selected.slice(0, offset))) {
      const result = spawnSync(
        process.execPath,
        [...process.execArgv, fileURLToPath(import.meta.url), "--case", spec.name],
        {
          encoding: "utf8",
          env: process.env,
          timeout: 60000,
        },
      );
      if (result.error || result.status !== 0)
        throw new Error(`${spec.name}: ${result.error ?? result.stderr}`);
      const row = JSON.parse(result.stdout.trim());
      results.get(spec.name).push(row);
      console.log(JSON.stringify({ round: round + 1, ...row }));
    }
  }
  function median(values) {
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  }
  console.table(
    [...results].map(([name, rows]) => ({
      scenario: name,
      "median ops/s": Math.round(median(rows.map((row) => row.opsPerSecond))),
      "median p50 µs": median(rows.map((row) => row.p50)).toFixed(3),
      "median p95 µs": median(rows.map((row) => row.p95)).toFixed(3),
      "median sampled B/op": median(rows.map((row) => row.bytesPerOperation)).toFixed(2),
      "min sampled B/op": Math.min(...rows.map((row) => row.bytesPerOperation)).toFixed(2),
      "max sampled B/op": Math.max(...rows.map((row) => row.bytesPerOperation)).toFixed(2),
    })),
  );
}
