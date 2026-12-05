# Benchmarks

Run commands from the `hyperttp-core` package directory.

## Core pipeline

```sh
bun run build
node benchmarks/core.bench.mjs
bun benchmarks/core.bench.mjs
deno run -A benchmarks/core.bench.mjs
```

`core.bench.mjs` measures synthetic client/server pipelines and concurrency without
network I/O. Node and Deno use `dist/` by default; Bun uses `src/`.
Set `BENCH_CORE_SOURCE=dist` to benchmark the built package in Bun as well.
V8 allocation sampling is available only on Node. Set `BENCH_CLIENT_ALLOCATIONS=1`
to include client allocation scenarios, or `BENCH_SKIP_ALLOCATIONS=1` to skip sampling.
`BENCH_JSON_PATH` optionally saves the core report.

## Plugin integration

```sh
BENCH_FILTER='^(baseline|single/)' node --import tsx benchmarks/plugins.bench.mjs
BENCH_FILTER='^form/' node --import tsx benchmarks/plugins.bench.mjs
```

`plugins.bench.mjs` uses local core TypeScript source via Node with `tsx` and
published plugin packages installed from this package's devDependencies. No sibling
Hyperttp checkout or linked plugin builds are required. It measures individual
plugins, plugin chains, form workloads,
and active cache/inflight paths. The sender and transport are synthetic; there are
no network requests. Crypto performs real digest work. A deduplicated-pair operation
contains two sends. Every selected case and round runs in a fresh child process.

To save profiles, run a single scenario:

```sh
BENCH_CPU_PROFILE=benchmarks/metrics.cpuprofile \
BENCH_HEAP_PROFILE=benchmarks/metrics.heapprofile \
node --import tsx benchmarks/plugins.bench.mjs --case single/metrics
```

CPU profiling covers warmed throughput and is disabled by default. Do not compare
profiled throughput directly with unprofiled runs. Heap sampling runs separately.

## Server allocation breakdown

```sh
bun run build
node benchmarks/server-allocations.bench.mjs
```

This Node-only benchmark compares actual server dispatch with control operations
for promises and request contexts. It loads the built core and runs each scenario
in fresh child processes. Controls are not equivalent request implementations,
and their allocation costs must not be subtracted as exact stage costs.

## Measurement notes

- `BENCH_WARMUP_MS` and `BENCH_ALLOCATION_ITERATIONS` configure warmup and allocation
  sampling across the benchmark entry points.
- `BENCH_DURATION_MS` configures core/plugin throughput runs. Core also accepts
  `BENCH_CONCURRENCY_MS` and `BENCH_LATENCY_SAMPLES`.
- `BENCH_ROUNDS` configures plugin and server-allocation repetitions;
  `BENCH_FILTER` selects plugin scenarios by regular expression.
- Plugin latency reports p50/p95 single-operation times, including timer and await
  overhead. Throughput is measured separately from latency and allocation sampling.
- `allocations.mjs` is the shared Node V8 HeapProfiler helper. Sampled B/op estimates
  average allocated V8 heap bytes per operation, not exact allocations, retained
  memory, or a per-request percentile. Native memory outside the V8 heap is excluded.
- Compare runtimes separately, repeat runs without competing workloads, and do not
  interpret synthetic throughput as network RPS. Stage costs are not additive.

Generated `*.results.json`, `*.results.txt`, `*.cpuprofile`, and `*.heapprofile`
files in this directory are ignored by Git. Temporary clock/ID/hook experiments
and the former parameter-backend A/B harness are no longer maintained here.
