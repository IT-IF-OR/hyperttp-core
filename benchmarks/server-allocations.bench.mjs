import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HyperCore } from "../dist/index.js";
import { measureAllocations } from "./allocations.mjs";

function positiveInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const iterations = positiveInt("BENCH_ALLOCATION_ITERATIONS", 50_000);
const rounds = positiveInt("BENCH_ROUNDS", 3);
const warmupMs = positiveInt("BENCH_WARMUP_MS", 700);
const response = Object.freeze({ status: 200, headers: Object.freeze({}), body: null });
const request = Object.freeze({
  protocol: "bench",
  method: "GET",
  url: "/",
  headers: response.headers,
});
const ready = Promise.resolve(response);
const protocol = "bench";
let sink;

async function serverCase(plugins = [], observe = () => {}) {
  let dispatch;
  const core = new HyperCore(
    { plugins },
    {
      execute: () => Promise.resolve(response),
      listen(options) {
        dispatch = options.onRequest;
        return { close() {} };
      },
    },
  );
  core.registerReceiver({
    protocol,
    receive(raw, ctx) {
      observe(ctx);
      return raw;
    },
    handle: (value) => value,
    respond: () => response,
  });
  await core.listen({ protocol });
  return { run: () => dispatch(request), dispose: () => core.destroy() };
}

const names = [
  "sync value / awaited",
  "cached Promise / awaited",
  "new Promise / awaited",
  "new context / awaited",
  "new context + Promise / awaited",
  "sync value / sync loop",
  "new context / sync loop",
  "server / no plugins",
  "server / retained context",
  "server / context meta + state + id",
  "server / request + response",
  "server / request + response + settled",
];

async function createCase(name) {
  // Discover the actual internal context constructor without exporting internals or
  // duplicating its implementation. Each measured call still creates a fresh context.
  let example;
  const probe = await serverCase([], (ctx) => {
    example = ctx;
  });
  await probe.run();
  await probe.dispose();
  const Context = example.constructor;
  function createContext() {
    const ctx = new Context(undefined);
    ctx.protocol = protocol;
    return ctx;
  }
  const synchronous = name.endsWith("/ sync loop");
  if (name.startsWith("sync value"))
    return {
      run: () => {
        sink = response;
      },
      synchronous,
    };
  if (name.startsWith("cached Promise")) return { run: () => ready };
  if (name.startsWith("new Promise")) return { run: () => Promise.resolve(response) };
  if (name.startsWith("new context + Promise")) {
    return {
      run: () => {
        sink = createContext();
        return Promise.resolve(response);
      },
    };
  }
  if (name.startsWith("new context")) {
    return {
      run: () => {
        sink = createContext();
      },
      synchronous,
    };
  }
  if (name === "server / retained context")
    return serverCase([], (ctx) => {
      sink = ctx;
    });
  if (name === "server / context meta + state + id") {
    return serverCase([], (ctx) => {
      ctx.meta.value = 42;
      ctx.state.value = 42;
      sink = ctx.requestId;
    });
  }
  if (name === "server / no plugins") return serverCase();
  const plugin = {
    name: "hooks",
    onServerRequest: () => undefined,
    onServerResponse: () => undefined,
  };
  if (name.endsWith("+ settled")) plugin.onServerSettled = () => undefined;
  return serverCase([plugin]);
}

async function runChild(name) {
  const testCase = await createCase(name);
  try {
    const deadline = performance.now() + warmupMs;
    do {
      if (testCase.synchronous) {
        for (let i = 0; i < 128; i++) testCase.run();
      } else {
        for (let i = 0; i < 128; i++) await testCase.run();
      }
    } while (performance.now() < deadline);
    const result = await measureAllocations(testCase.run, iterations, {
      synchronous: testCase.synchronous,
    });
    console.log(JSON.stringify({ name, ...result }));
    // Keep the latest observed context reachable through the sampled interval.
    if (sink === null) throw new Error("Unexpected benchmark sink");
  } finally {
    await testCase.dispose?.();
  }
}

if (process.argv[2] === "--case") {
  const name = process.argv[3];
  if (!names.includes(name)) throw new Error(`Unknown case: ${name}`);
  await runChild(name);
} else {
  console.log(`Node ${process.version}; ${iterations} iterations; ${rounds} fresh-process rounds`);
  console.log(
    "Sampling includes harness/await overhead. Rows are NOT additive; no baseline subtraction.",
  );
  const results = new Map(names.map((name) => [name, []]));
  for (let round = 0; round < rounds; round++) {
    const ordered = names.slice(round).concat(names.slice(0, round));
    for (const name of ordered) {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--case", name], {
        env: process.env,
        encoding: "utf8",
        timeout: 60_000,
      });
      if (child.error || child.status !== 0) {
        throw new Error(`Case failed: ${name}\n${child.error ?? child.stderr}`);
      }
      const result = JSON.parse(child.stdout.trim());
      results.get(name).push(result);
      console.log(JSON.stringify({ round: round + 1, ...result }));
    }
  }
  console.table(
    names.map((name) => {
      const values = results
        .get(name)
        .map((result) => result.bytesPerOperation)
        .sort((a, b) => a - b);
      const middle = Math.floor(values.length / 2);
      const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
      return {
        scenario: name,
        "min sampled B/op": values[0].toFixed(2),
        "median sampled B/op": median.toFixed(2),
        "max sampled B/op": values.at(-1).toFixed(2),
      };
    }),
  );
}
