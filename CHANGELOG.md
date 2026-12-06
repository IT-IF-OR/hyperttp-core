# Changelog

## [3.1.5] - 2026-12-06

### Fixed

- Check transport protocol capabilities with the `server` role when resolving listener transports, instead of relying on the default `client` role.
- Route fixed listener transports through the shared transport resolver, ensuring consistent validation of server-side protocol support, listener capability, and required HTTP/2 support.

## [3.1.4] - 2026-12-06

### Fixed

- Restore distribution preparation during the build so publishing from `dist` includes `package.json` with corrected entry points, README, and LICENSE.

## [3.1.3] - 2026-12-02

### Performance

- Build separate client request, response, and error hook plans during plugin registration, avoiding scans of unrelated hooks on every request.
- Run synchronous client request and response hooks without an async continuation until a hook returns a thenable.
- Replace request-transformation tracking maps with lazily allocated, indexed hook-request arrays.
- Reduce request-context allocations by avoiding eagerly initialized optional fields and storing the first settlement callback without an array.
- Run synchronous settlement callbacks without unnecessary Promise continuations while preserving callback order and error reporting.
- Add synchronous server pipeline fast paths for receiver stages and server hooks, entering async continuations only when needed.
- Move server pipeline continuation helpers out of the per-request path and simplify single-protocol routing and server-context initialization.

### Changed

- Update the `@hyperttp/types` dependency requirement to `^0.5.8`.
- Select transports by role-aware `supports(capability, role)` declarations for application protocols and HTTP versions. Explicit HTTP/2 requests, including custom transports, require declared HTTP/2 support; legacy custom transports remain usable without an HTTP version requirement.
- Prefer runtime-specific HTTP/2 REST clients (BunTransport on Bun, Undici on Node.js and native Deno), with Http2Transport as the fallback. BunTransport implements its HTTP/2 client inside the existing transport using Bun's node:http2 compatibility backend; Bun REST listeners also prefer BunTransport. Native gRPC and shared REST/gRPC prefer common runtime transports only when they declare every requested protocol and HTTP/2 for the requested role, otherwise falling back to Http2Transport.
- Require declared HTTP/2 support for native gRPC, including custom transports, even without `http2: true`; enable adapter `network.http2` for automatic native gRPC selection without mutating caller options. HTTP/2 alone does not establish the gRPC binary/trailers contract. Browser gRPC clients auto-select `BrowserGrpcTransport` from `@hyperttp/transport-grpc` without a native HTTP/2 requirement; this candidate is not used for listeners.
- Forward top-level `http2: true` to adapter `network.http2` without mutating caller options, overriding a conflicting nested value. Do not silently select generic HTTP/1-only client fallbacks when HTTP/2 adapters are unavailable; browser negotiation is unchanged. Native adapters may still negotiate HTTP/1.1 with the peer; Undici HTTP/2 requires HTTPS ALPN rather than h2c.
- Snapshot client hook callbacks after plugin setup during registration. Each in-flight request retains its original hook plan; plugins registered during execution affect subsequent requests only. Mutating client hook methods after registration does not update the captured callbacks.
- Keep server hook discovery dynamic so changes to existing server plugin methods remain visible after listening starts.

### Fixed

- Isolate multi-protocol transport caches and pending resolutions by client/server role so cached client capabilities cannot bypass listener validation.
- Preserve request replacement and context signal synchronization when resuming asynchronous client and server hooks.
- Keep response-only hooks from being replayed after error recovery and preserve the original hook plan throughout an in-flight request.
- Start queued background response hooks before request settlement, allowing synchronous cleanup registration without awaiting their asynchronous work.
- Recognize missing optional-package diagnostics from Deno and the Vite runner so protocol and transport resolution can handle unavailable packages correctly.

### Internal

- Complete bilingual Russian/English JSDoc throughout the core source, keeping parameter, return, and error tags in English.
- Add regression coverage for mixed synchronous/asynchronous hooks, request replacement, settlement callbacks, background hook ordering, server error recovery, and plugin registration during execution.
- Expand microbenchmarks with client allocation sampling, server hook overhead scenarios, a real-plugin chain, and runtime comparison reports. Allocation results are profiler estimates, not exact byte counts or a guaranteed per-request budget.

### Tooling

- Run plugin integration benchmarks and built-package settlement smoke tests against published plugin dependencies instead of sibling source/build imports.
- Create a missing `v<version>` tag after quality, runtime, browser-bundle, and package-consumer CI jobs succeed on a push to `main`; preserve existing tags.

## [3.1.2] - 2026-11-26

### Performance

- Optimized client request execution by inlining the sender pipeline and removing the redundant `runSender()` async wrapper.
- Added a client hook fast path for plugins that do not define `onRequest`, `onResponse`, or `onError`.
- Made `hookRequests` allocation lazy. The map is now created only when an `onRequest` hook replaces the request.
- Optimized request tracking for plugin hooks with linear-time backfilling, preserving the request context observed by each hook.
- Replaced the active request `Set<Promise<void>>` with a lightweight counter and a shared drain promise.
- Made request ID generation lazy, generating an ID only when `requestId` is first accessed.
- Made settlement callback storage lazy, avoiding unnecessary array and Promise allocations when no callbacks are registered.
- Optimized sender resolution by using synchronous registry lookups for already registered protocols.

### Internal

- Added guards for optional server plugin hooks to avoid unnecessary property calls and async execution.
- Preserved request transformation, response hook, error recovery, and settlement ordering while optimizing the execution pipeline.

## [3.1.1] - 2026-11-26

### Added

- Added debug logging for each successfully auto-selected transport when a resolver logger or verbose mode is configured.
- Added synchronous multi-protocol transport cache lookup through `getCachedTransport(["rest", "grpc"], config)`.
- Added real REST transport-manager and shared HTTP/2 REST + gRPC end-to-end coverage.

### Fixed

- Only treat an import failure as an absent optional package when it identifies the requested package, preserving errors from missing dependencies inside an installed transport or protocol package.
- Made transport and protocol absence tests use realistic Node module-not-found errors rather than depend on which optional packages happen to be installed.
- Made browser transport tests isolate runtime detection safely and skip simulations that cannot override Bun's immutable global.

### Changed

- Prefer `Http2Transport` from `@hyperttp/transport-node` when `http2: true` is explicitly requested for REST, gRPC, or a shared REST + gRPC listener.
- Made REST transport-install hints and their tests runtime-aware.

## [3.1.0] - 2026-11-24

### Added

- Added runtime-aware REST transport candidates: Bun and Deno fall back to `@hyperttp/transport-node`, while browser and edge builds use its browser-safe `/fetch` subpath.
- Added browser-bundle coverage for the browser-safe REST transport subpath.

### Changed

- Reworked transport documentation around optional transport packages and their runtime-specific selection order.
- Node REST transport selection now tries `@hyperttp/transport-undici` before `@hyperttp/transport-node`.

## [3.0.9] - 2026-11-24

### Fixed

- Fall back to a native dynamic import when Vite SSR rejects a dynamically resolved bare transport package.

## [3.0.8] - 2026-11-24

### Added

- Declared dynamically resolved Bun, Deno, Node, Undici and WebRTC transports as optional peer dependencies, so isolated installations can supply only the transports they use.
- Added published-artifact coverage for the Vite dynamic-import directive and a packed-tarball consumer test using pnpm's isolated linker.

### Changed

- Preserved `/* @vite-ignore */` while minifying the published Core artifact.
- Removed stale WebSocket and MQTT transport resolver entries; no corresponding published transport packages exist.
- Updated transport documentation to list the supported specialized WebRTC transport.

## [3.0.7] - 2026-11-24

### Added

- The core can start one server transport with multiple registered protocols.
- Incoming requests are dispatched by the protocol selected by the transport.
- Move REST sender, receiver and types into `@hyperttp/protocol-rest`.
- Require explicit `RestProtocol` registration for direct `HyperCore` use.
- Remove REST exports and the `@hyperttp/core/rest` entry point.
- `http2: true` prefers Bun, Undici and Deno native REST transports; gRPC and shared REST + gRPC use `Http2Transport` from `@hyperttp/transport-node`.
- Core no longer bundles a Node transport; direct `@hyperttp/core` users must install a transport package or pass `customTransport`.

### Changed

- Moved the Node.js server transport implementation to `@hyperttp/transport-node`.

## [3.0.1] — 2026-11-03

### Added

- Added a GitHub Release publication workflow using npm Trusted Publishing (OIDC) and provenance, without a long-lived npm token. Publication requires the full CI workflow to pass and uses its validated `dist` artifact.
- Added release tag/version and prerelease checks: stable releases use the npm `latest` tag; prereleases use `next`. Publication targets the GitHub `npm` environment.
- Added a standalone built-Core smoke test for parsing, recovery, exactly-once settlement and shutdown, without requiring sibling repositories.
- Added a `check` script combining formatting, lint, source/test typechecking and unit tests.

### Fixed

- Cleaned `dist` before each build to prevent deleted source files from leaving stale artifacts in published packages.
- Moved CI quality checks to Node.js 24 and unit tests to Node.js 22/24/26, matching Vitest 5 requirements. Installed-package runtime and declaration checks still cover Node.js 20/22/24/26.
- Changed Bun, Deno and browser CI checks to use the validated build artifact instead of only checking source files. Added headless Chrome execution and removed `skipLibCheck` from the installed-package declaration check.
- Made Deno smoke checks independent of automatic dependency installation and the repository's outdated Deno lockfile.

### Changed

- Updated GitHub Actions checkout, Node setup and artifact actions to Node.js 24-based releases, pinned to verified commit SHAs. Pinned the Bun setup action and fixed CI runners to Ubuntu 24.04.
- Aligned the declared and CI Bun versions at 1.4.4; removed the duplicate unit-test run before coverage measurement.
- Made root publication commands run checks and a clean build before publishing. Direct publication of `dist` remains a separate path; the release workflow explicitly validates it through CI.
- Updated English and Russian documentation for `@hyperttp/types@^0.5.0`, plugin isolation, settlement, server hooks, transport selection, shutdown and release setup. REST routing and service injection remain outside Core, in the high-level `hyperttp` package.

## [3.0.0] — 2026-11-03

### Added

- Centralized lifecycle/plugin type contracts in `@hyperttp/types`, removing duplicate Core module augmentations while preserving type-only re-exports.

- Added separate blocking server request/response/error/settled plugin hooks to the listen lifecycle, without implicitly applying client plugins.

- Added built-package smoke checks for Node, Bun and Deno, a strict built declaration consumer and a Chromium runner.

- Added optional request settlement callbacks and finalized-response reuse for exactly-once resource cleanup and final inflight outcomes.
- Added per-core `pluginFactories` and explicit `shared: true` stateless plugins (without setup).

### Fixed

- Kept Node server imports behind the dynamic-loader module boundary so minified dist remains browser-bundleable without Node externals or polyfills. Added a per-file-minification regression and Chromium runner.

- Preserved explicit protocol registration when an earlier lazy import completes, and rejected late resolution after shutdown.
- Routed failures in recovered-response hooks through error cleanup without repeating recovery or response processing.

- Continued error-hook cleanup after recovery or hook failures and preserved each plugin's request identity across request replacements.
- Rejected new work after shutdown starts; shutdown now waits for pending server startup and server handles share an idempotent close promise.
- Isolated automatic transport caches by configuration and role; custom transports no longer leak into default clients.
- Deduplicated lazy protocol loads and prevented stale resolutions from repopulating reset caches.
- Removed obsolete flat methods when replacing senders and aligned `HyperCore.send()` overloads with `IHyperCore`.
- Made REST request encoding browser-safe; fixed timeout cleanup, streaming cancellation, binary request preservation and server streaming with backpressure.
- Hardened query dictionaries, incoming body-limit configuration and diagnostic callbacks.

### Changed

- Core initialization rejects network operations from setup; graceful destroy waits for accepted client calls including settlement.
- Protocol replacement preserves user overrides of previously generated flat methods.
- Duplicate registration of the same plugin instance on one core is idempotent; duplicate names and implicit cross-core instance reuse are rejected before setup. Prefer `pluginFactories` for independent stateful instances, or supply fresh `plugins` when using `extend()` or `create()`. Stateless instances may opt into sharing with `shared: true` and no `setup()`.
- Streaming bodies with timeout/abort handling may be returned through lifecycle wrappers rather than preserving their original stream identity.

## [2.0.5] — 2026-10-26

### Added

- Added protocol-specific transport resolution for WebRTC, WebSocket and MQTT: their optional transport packages are selected before generic runtime transports.

### Fixed

- Fixed protocol-module caching and dynamic loading to retain concrete sender and receiver input types (such as REST inputs) instead of incorrectly requiring `HyperProtocol<unknown, ...>`.
- Explicitly registered external protocol modules expose their sender namespace immediately, including protocols registered after core creation (for example, `core.webrtc.connect(...)`), without requiring an entry in `KNOWN_PROTOCOLS`.

## [2.0.4] — 2026-10-20

### Fixed

- `HyperCore.listen()` now falls back to the built-in `FetchTransport` when the selected client transport has no server `listen()` capability, while preserving that transport for client requests.

## [2.0.3] — 2026-10-14

### Fixed

- Transport shutdown failures no longer interrupt core destruction or unused transport cleanup; `HyperCore.destroy()` logs a close failure and continues releasing the remaining transports.
- Custom transports are now cached per protocol, so later requests reuse the configured transport instead of resolving a new one.

### Changed

- REST sender request bodies that are JSON-serializable objects, arrays or strings are now encoded as `Buffer` instances before transport execution.
- Updated development tooling, including Node.js types, Vitest, Oxlint, Oxfmt and tsx.

## [2.0.2] — 2026-09-09

### Added

- Added REST module augmentation for `ProtocolServerRequestMap` and
  `ProtocolServerResponseMap`, enabling typed `core.listen()` handlers.
- Added asynchronous `HyperCore.create()` factory for loading plugins from module paths.
- Added `logger` integration for transport fallback messages, background plugin errors
  and Node.js server errors.
- Added `FetchTransportOptions.onError` for observing incoming server request failures.
- Added coverage measurement through `npm run test:coverage`.

### Fixed

- Fixed `RestProtocol` generic typing for compatibility with
  `@hyperttp/types@0.4.2` contracts.
- Fixed REST header input typing to support `Headers`, header records and tuple arrays.
- Fixed transport diagnostics to use the configured logger when available.
- Pinned GitHub Actions dependencies to immutable commit SHAs.

### Changed

- REST transport requests now use the universal `stream`, `followRedirects` and
  `maxRedirects` fields from `@hyperttp/types`.
- Plugin module paths are resolved through the asynchronous `HyperCore.create()` factory;
  the synchronous constructor remains synchronous and rejects unresolved module paths.

## [2.0.1] — 2026-08-30

### Fixed

- Failed lazy transport resolution no longer leaves a rejected promise cached per protocol, so a later request can retry after a transient transport capability or initialization failure.
- Plugin registration now uses copy-on-write ordering and each request captures one plugin snapshot, preventing a concurrently registered plugin from being skipped, repeated, or applied mid-flight.
- Protocol method registration now ignores inherited enumerable properties and exposes only methods owned by the sender method surface.

### Security

- Pinned every GitHub Actions dependency in CI to a verified full commit SHA, preventing mutable-tag supply-chain substitution.

### Changed

- Clarified that graceful shutdown delegates in-flight server request draining to the transport server's `close()` implementation.
- Expanded public API documentation with bilingual `@ru`/`@en` JSDoc, parameter descriptions, return contracts and usage examples.

## [2.0.0] — 2026-08-21

**Major rewrite and product boundary reset.** The v1 HTTP-specific pipeline is replaced by a small,
protocol-agnostic client/server execution core. The client lifecycle
**prepare → send → parse** is complemented by the server lifecycle
**receive → handle → respond**. Protocols own communication semantics, transports own physical I/O,
and client request plugins own policy and cross-cutting behavior.

### Positioning

- Repositioned `@hyperttp/core` from a high-performance HTTP client to a protocol-agnostic
  client/server orchestration core.
- Defined the stable core boundary as protocol dispatch, transport lifecycle, plugin execution,
  universal errors and the baseline REST protocol.
- Retry execution, caching, authentication, observability, concurrency policies and other
  client request behavior belong in plugins.
- Additional wire semantics belong in `@hyperttp/protocol-*` packages; additional I/O backends
  belong in `@hyperttp/transport-*` packages.
- A protocol may provide a Sender, a Receiver or both. The current `HyperTransport` contract always
  provides client execution and may additionally provide server listening.

### Breaking

- Removed the v1 request/response pipeline: `RequestBuilder`, `NodeTransport`/`BrowserTransport`,
  `Semaphore`, normalization helpers, `HyperHttpResponse` and retry execution/pipeline utilities.
  Retry-shaped configuration remains available for plugin compatibility, but core does not perform
  retries.
- Requests now use `core.send({ protocol, input })` or a typed protocol namespace such as
  `core.rest.get()`. The v1 chainable client API is gone.
- The built-in HTTP protocol identifier is now `rest` (`core.rest.*`, `protocol: "rest"`).
- Raised the supported Node.js version to 20.
- Packaged protocol naming now follows `@hyperttp/protocol-*` instead of separate sender packages.

### Added

- Universal `HyperCore` dispatcher with protocol registration, lazy external protocol loading and
  typed namespaces.
- Unified `HyperProtocol` modules that can contain a client `sender`, a server `receiver`, or both.
- Client lifecycle: `prepare` performs protocol formatting, `send` delegates physical I/O and
  `parse` creates a universal response.
- Server lifecycle: `receive` decodes a transport request, `handle` executes application behavior
  and `respond` serializes the transport response.
- Built-in `RestProtocol`, `RestSender` and `RestReceiver` with client and server roles.
- REST helpers: `get`, `post`, `put`, `patch`, `delete`, `head`, `options`, `request` and `stream`.
- REST query serialization, normalized headers, JSON request bodies, content-aware response
  parsing, timeout propagation and unbuffered stream mode.
- Universal response contract:
  `{ protocol, ok, status, headers, data, statusText?, url?, metadata?, raw? }`.
- `HyperCore.listen()` for connecting a transport server to a protocol receiver and application
  handler.
- Per-request `RequestContext` and `ServerRequestContext` with request ID, timing, signal, metadata
  and shared state.
- Protocol-aware transport resolution for Node.js, Bun and Deno with a browser-safe built-in
  `FetchTransport` fallback.
- Per-protocol transport leases with shared ownership across related cores.
- Client request plugin phases and `onRequest`, `onResponse`, `onError`, `enabled` and `setup` hooks.
- Blocking and background client response hook execution.
- `registerProtocol`, `registerSender`, `registerReceiver` and matching lookup helpers.
- `resolveProtocol`, `resolveSender`, `resolveReceiver` and protocol cache reset helpers.
- `getTransportName`, `getProtocolName`, `getSenderName` and `getReceiverName` introspection.
- `extend()` for related cores, `create()` for isolated cores and idempotent `destroy()`.
- Public REST type entry point at `@hyperttp/core/rest`.
- CI checks for formatting, linting, source and test types, unit tests, build output, browser
  bundling, Node/Bun/Deno smoke tests and installation of the generated package tarball.

### Fixed

- Transport selection now uses the final request protocol instead of always resolving for REST.
- Closed transports are evicted from the global cache before reuse.
- Concurrent transport resolutions are deduplicated and shared transports are closed only after
  the final owner releases them.
- `extend()` shares both resolved and pending transport leases.
- `listen()` no longer leaks a server that resolves while core shutdown is in progress.
- Concurrent `destroy()` calls now share one shutdown promise; forced shutdown falls back to
  `close()` when `destroy()` is unavailable.
- Sender and transport resolution now happen after `onRequest`, so plugins can safely replace the
  request protocol.
- Errors thrown by request hooks now pass through `onError`; early responses also pass through
  response hooks.
- Synchronous failures in background response hooks no longer block the request.
- REST convenience methods preserve `options.signal` when no positional signal is passed.
- REST timeout aborts now use the exported `TimeoutError` contract.
- Non-stream REST responses normalize `ArrayBuffer`, typed views, Blob-like bodies and readable
  streams before parsing.
- `stream()` preserves the live response stream instead of forcing full buffering.
- REST header lookup is fully case-insensitive.
- The Node server adapter passes a relative request target, propagates client disconnects and
  handles already-aborted listen signals.
- Absolute and relative REST URLs now produce a consistent pathname and query representation.

### Changed

- `HyperCore` now resolves, retains and releases transports per protocol rather than owning one
  REST-selected instance.
- Plugin execution follows declared phases while preserving registration order within a phase.
- `config.plugins` accepts plugin instances; module path strings fail explicitly in the synchronous
  constructor.
- Compatibility retry defaults are cloned and merged instead of being shared between core
  instances; retry execution itself is no longer part of core.
- The no-plugin request path, context allocation, transport lookup and REST parsing hot paths were
  optimized for steady-state execution.
- `FetchTransport` loads `node:http` only when `listen()` is called, keeping client imports safe for
  browser bundlers.
- The package description, keywords and documentation now reflect the protocol/transport/plugin
  architecture instead of positioning the package as an HTTP client.
- Tests are included in linting, formatting and TypeScript validation.

### Security

- The built-in Node server fallback limits request bodies by default to reduce memory exhaustion
  risk; custom transports remain responsible for their own limits.
- Dynamic protocol names are validated against core members and prototype-sensitive keys.
- Safe merge protection continues to reject `__proto__`, `constructor` and `prototype` keys.

### Removed

- Deprecated `@hyperttp/sender-rest`; REST is now the baseline protocol in the core.
- The unused `hcacher` peer dependency.
- Separate `src/senders`, `src/receivers`, Node/browser transport implementations and v1 response,
  normalization, retry and pipeline modules.
- The custom npm lifecycle script named `publish`; explicit package publication now uses
  `release:npm`.

## [1.5.6] — 2026-07-23

### Fixed

- **Critical:** fixed global `defaultHeaders` mutation when creating requests with a body or custom headers. Headers are now cloned on demand, preventing `Content-Type: application/json` from leaking into subsequent requests.
- **Critical:** fixed potential raw memory exposure in `HyperHttpResponse.arrayBuffer()` when reading subarray/view buffers (e.g., from Node.js/Bun buffer pools). Safely slices the underlying buffer when `byteOffset` or `byteLength` does not match the parent buffer.
- Fixed repeated `res.json()` calls throwing `Response body is not available as JSON` by properly populating and returning the cached result from `JSON_CACHE`.
- Fixed race condition where requests queued in `Semaphore` would still trigger transport execution even if their `AbortSignal` was aborted while waiting for a slot.
- Fixed user-initiated `AbortSignal` cancellations being incorrectly overridden and re-thrown as `TimeoutError`. Added explicit `isTimeout` tracking on signal controllers.
- Fixed unhandled promise rejection in `drainBody()` when cancelling `ReadableStream` readers during body cleanup.
- Fixed prototype chain breakdown during bundling/transpilation for `HttpClientError` and `TimeoutError` using `Object.setPrototypeOf`.

### Changed

- Replaced `new URL()` and `searchParams` with fast manual query string serialization (`appendQueryString`) in `RequestBuilder`, bypassing C++ binding overhead on hot paths while correctly handling existing `?`/`&` delimiters.
- Replaced `CacheManager` in `normalize.ts` (`fastLowercaseKey`) with a lightweight, flat `Object.create(null)` dictionary map, eliminating TTL/LRU tracking overhead for finite HTTP header keys.
- Streamlined transport loading in `loadCtor` by eliminating redundant `import.meta.resolve` checks before dynamic `import()`.
- Optimized `TransportManager` lifecycle methods (`destroy`, `setConfig`) with direct type-safe method checks.
- Optimized `calcDelay()` in `retryUtils.ts` by replacing floating-point `Math.pow()` with bitwise shift operations (`1 << attempt`).
- Optimized `deepMerge()` by replacing `Object.prototype.toString.call()` with fast direct object checks and removing `Object.keys()` array allocations in favor of `for...in` loops.

### Security

- Added Prototype Pollution protection in `deepMerge()` by filtering out `__proto__`, `constructor`, and `prototype` keys during recursive merging.

### Added

- Added static type guards `HttpClientError.isHttpClientError()` and `TimeoutError.isTimeoutError()` for safe error validation across worker thread and bundle boundaries.

## [1.5.5] — 2026-07-18

### Fixed

- **Critical:** `Semaphore.release()` monotonically incremented `current` when passing a slot to a queued waiter, never decrementing for the finishing request. Under load `current` grew unbounded past `max`, disabling the fast-path in `tryAcquire()`/`acquire()` and forcing every request through `new Promise()` + queue push — a cascade of allocations that overwhelmed GC and bloated heap to ~600 MB.

### Changed

- `Semaphore` rewritten with a ring buffer (pre-allocated array + `head`/`tail` indices). Eliminates `Array.push()`/`.slice()` allocations in steady state; `queue[head] = undefined` releases resolve references immediately for young-generation GC. Buffer only grows (`grow()`) on rare load spikes.

## [1.5.4] — 2026-07-18

### Fixed

- **Critical:** removed `AbortController` pool — at high concurrency (1000+) the 64-entry pool was instantly exhausted and recycled aborted controllers caused cascade `TimeoutError` failures. Each timeout now creates a fresh controller that is simply GC'd after use.

## [1.5.3] — 2026-07-18

### Changed

- Replaced hand-rolled caches (`LRUMap`, ring buffer, `Record`-based `HEADER_KEY_CACHE`) with `CacheManager` from `hcacher` in `RequestBuilder`, `normalize`, and `NodeTransport`.

## [1.5.1] — 2026-07-18

### Added

- Full JSDoc (`@ru`/`@en` + `@param`/`@returns`) for every exported symbol across all `src/` files:
  - `defaultConfig`, `RequestBuilder`, `HyperCore`, `Semaphore`
  - `normalizeUrl`, `normalizeHeaders`, `normalizeBody`, `normalizeBodyForTransport`
  - `cloneBodyFast`, `HyperHttpResponse`, `mapResponseFast`, `recycleResponse`, `mapStreamFast`, `mergeHeadersFast`
- `CHANGELOG.md` file.
