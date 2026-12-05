import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { createServer } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HyperCore } from "../src/index.js";
import {
  CURRENT_RUNTIME,
  evictCachedTransport,
  getCachedTransport,
  resolveTransport,
  resolveTransportForProtocols,
  resetCachedTransport,
} from "../src/transports/manager.js";
import { isModuleNotFoundError } from "../src/utils/modules.js";
import * as modules from "../src/utils/modules.js";
import { FetchTransport, Http2Transport } from "@hyperttp/transport-node";
import type { HyperSender, HyperTransport, TransportRequest, TransportRole } from "@hyperttp/types";

afterEach(() => {
  resetCachedTransport();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * @ru Создаёт тестовую ошибку Node об отсутствии указанного пакета.
 * @en Creates a Node-style missing-package error for tests.
 * @param specifier - The missing package specifier.
 * @returns An error carrying the ERR_MODULE_NOT_FOUND code.
 */
function createModuleNotFoundError(specifier: string): Error {
  return Object.assign(
    new Error(`Cannot find package '${specifier}' imported from '/test/importer.js'`),
    { code: "ERR_MODULE_NOT_FOUND" },
  );
}

/**
 * @ru Имитирует отсутствие REST-транспортов Bun, Deno и Undici,
 * сохраняя реальную загрузку transport-node для проверки FetchTransport fallback.
 * @en Simulates missing Bun, Deno and Undici REST transports while retaining
 * real transport-node loading to test the FetchTransport fallback.
 */
function mockMissingNativeRestTransport(): void {
  const actualDynamicImport = modules.dynamicImport;
  vi.spyOn(modules, "dynamicImport").mockImplementation(async (specifier) => {
    if (
      specifier === "@hyperttp/transport-undici" ||
      specifier === "@hyperttp/transport-bun" ||
      specifier === "@hyperttp/transport-deno"
    ) {
      throw createModuleNotFoundError(specifier);
    }
    return actualDynamicImport(specifier);
  });
}

/**
 * @ru Создаёт REST-запрос с возможностью переопределения тестовых полей.
 * @en Creates a REST request with optional test-specific field overrides.
 * @param overrides - Fields to replace in the default GET request.
 * @returns A transport request for the test.
 */
function makeRequest(overrides: Partial<TransportRequest> = {}): TransportRequest {
  return {
    method: "GET",
    url: "https://example.com/",
    headers: {},
    protocol: "rest",
    ...overrides,
  };
}

describe("isModuleNotFoundError", () => {
  it("recognizes the requested missing package", () => {
    expect(
      isModuleNotFoundError(
        createModuleNotFoundError("@hyperttp/transport-bun"),
        "@hyperttp/transport-bun",
      ),
    ).toBe(true);
  });

  it("does not swallow missing internal dependencies", () => {
    expect(
      isModuleNotFoundError(
        createModuleNotFoundError("some-internal-dependency"),
        "@hyperttp/transport-bun",
      ),
    ).toBe(false);
  });

  it("recognizes an undeclared Deno package", () => {
    const error = Object.assign(
      new TypeError(
        'Import "@hyperttp/transport-webrtc" not a dependency\n    at file:///test.ts:1:1',
      ),
      { code: "ERR_MODULE_NOT_FOUND" },
    );
    expect(isModuleNotFoundError(error, "@hyperttp/transport-webrtc")).toBe(true);
    expect(isModuleNotFoundError(error, "@hyperttp/transport-bun")).toBe(false);
  });

  it("recognizes a missing package loaded through Deno's Vite runner", () => {
    const error = new TypeError(
      "Unable to load /test/node_modules/vitest/dist/@hyperttp/transport-webrtc\n" +
        "  Caused by:\n    No such file or directory (os error 2)",
    );
    expect(isModuleNotFoundError(error, "@hyperttp/transport-webrtc")).toBe(true);
    expect(isModuleNotFoundError(error, "@hyperttp/transport-bun")).toBe(false);
  });

  it("does not swallow missing internal files or other Deno load failures", () => {
    const specifier = "@hyperttp/transport-webrtc";
    for (const message of [
      `Unable to load /test/${specifier}/internal.js\n  Caused by:\n    No such file or directory (os error 2)`,
      `Unable to load /test/${specifier}\n  Caused by:\n    Permission denied (os error 13)`,
      `Import "${specifier}/internal.js" not a dependency`,
    ]) {
      expect(isModuleNotFoundError(new TypeError(message), specifier)).toBe(false);
    }
  });

  it("does not recognize generic errors", () => {
    expect(isModuleNotFoundError(new Error("missing"), "@hyperttp/transport-bun")).toBe(false);
  });
});

describe("resolveTransport automatic selection", () => {
  it("uses transport-node FetchTransport as the Bun REST fallback", async () => {
    const dynamicImport = vi.spyOn(modules, "dynamicImport").mockImplementation(async (pkg) => {
      if (pkg === "@hyperttp/transport-node") return { FetchTransport };
      throw Object.assign(new Error(`Cannot find module "${pkg}"`), {
        code: "ERR_MODULE_NOT_FOUND",
      });
    });
    const fetchMock = vi.fn(
      async () => new Response("fallback", { status: 200, headers: { "x-source": "native" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const transport = await resolveTransport("rest");
    const response = await transport.execute(makeRequest());

    expect(transport).toBeInstanceOf(FetchTransport);
    expect(dynamicImport).toHaveBeenCalledWith("@hyperttp/transport-node");
    if (CURRENT_RUNTIME === "bun") {
      expect(dynamicImport).toHaveBeenNthCalledWith(1, "@hyperttp/transport-bun");
    }
    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(response.body as Uint8Array)).toBe("fallback");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.com/",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("still requires a packaged transport for REST listeners", async () => {
    const dynamicImport = vi.spyOn(modules, "dynamicImport");
    vi.mocked(dynamicImport).mockImplementation(async (specifier) => {
      throw createModuleNotFoundError(specifier);
    });

    const transportPackage =
      CURRENT_RUNTIME === "bun"
        ? "@hyperttp/transport-bun"
        : CURRENT_RUNTIME === "deno"
          ? "@hyperttp/transport-deno"
          : CURRENT_RUNTIME === "browser"
            ? "@hyperttp/transport-node/fetch"
            : "@hyperttp/transport-undici";

    await expect(resolveTransport("rest", { requireListen: true })).rejects.toThrow(
      `Install "${transportPackage}" or "@hyperttp/transport-node"`,
    );
  });

  it("keeps a native bare-package import fallback in Vite SSR", async () => {
    const vite = await createServer({
      appType: "custom",
      configFile: false,
      root: fileURLToPath(new URL("..", import.meta.url)),
      server: { middlewareMode: true },
    });

    try {
      const transformed = await vite.environments.ssr.transformRequest("/src/utils/modules.ts");

      expect(transformed?.code).toContain("__vite_ssr_dynamic_import__");
      expect(transformed?.code).toContain('eval("import(/* @vite-ignore */ pkg)")');

      const { dynamicImport } = await vite.ssrLoadModule("/src/utils/modules.ts");

      await expect(dynamicImport("@hyperttp/transport-node")).resolves.toMatchObject({
        FetchTransport: expect.any(Function),
      });
    } finally {
      await vite.close();
    }
  });

  it("prefers runtime HTTP/2 REST clients and role-compatible listeners", async () => {
    const received: unknown[] = [];
    class MockNativeTransport {
      readonly protocols = ["rest"] as const;
      execute = vi.fn();
      supports(capability: string, role: TransportRole = "client") {
        return role === "client" && (capability === "rest" || capability === "http/2");
      }
      constructor(options: unknown) {
        received.push(options);
      }
    }
    class MockBunTransport extends MockNativeTransport {
      listen = vi.fn();
      override supports(capability: string, _role: TransportRole = "client") {
        return capability === "rest" || capability === "http/2";
      }
    }
    class MockHttp2Transport {
      readonly protocols = ["rest", "grpc"] as const;
      supports(capability: string) {
        return capability === "rest" || capability === "grpc" || capability === "http/2";
      }
      execute = vi.fn();
      listen = vi.fn();
      constructor(options: unknown) {
        received.push(options);
      }
    }
    vi.spyOn(modules, "dynamicImport").mockImplementation(async (pkg) => {
      if (pkg === "@hyperttp/transport-undici") return { UndiciTransport: MockNativeTransport };
      if (pkg === "@hyperttp/transport-deno") return { DenoTransport: MockNativeTransport };
      if (pkg === "@hyperttp/transport-bun") return { BunTransport: MockBunTransport };
      if (pkg === "@hyperttp/transport-node") return { Http2Transport: MockHttp2Transport };
      throw createModuleNotFoundError(pkg);
    });

    const network = { timeout: 123, http2: false };
    const options = { http2: true, network };
    const client = await resolveTransport("rest", options);
    expect(client).toBeInstanceOf(
      CURRENT_RUNTIME === "bun" ? MockBunTransport : MockNativeTransport,
    );
    expect(received[0]).toMatchObject({ http2: true, network: { timeout: 123, http2: true } });
    expect(options.network).toBe(network);
    expect(network.http2).toBe(false);
    expect(await resolveTransport("rest", { http2: true, requireListen: true })).toBeInstanceOf(
      CURRENT_RUNTIME === "bun" ? MockBunTransport : MockHttp2Transport,
    );
    expect(await resolveTransport("grpc", { http2: true })).toBeInstanceOf(MockHttp2Transport);
    expect(await resolveTransportForProtocols(["rest", "grpc"], { http2: true })).toBeInstanceOf(
      MockHttp2Transport,
    );
  });

  it("falls back to Http2Transport when the runtime HTTP/2 package is missing", async () => {
    class MockHttp2Transport {
      readonly protocols = ["rest", "grpc"] as const;
      supports(capability: string) {
        return capability === "rest" || capability === "grpc" || capability === "http/2";
      }
      execute = vi.fn();
    }
    vi.spyOn(modules, "dynamicImport").mockImplementation(async (pkg) => {
      if (pkg === "@hyperttp/transport-node") return { Http2Transport: MockHttp2Transport };
      throw createModuleNotFoundError(pkg);
    });
    expect(await resolveTransport("rest", { http2: true })).toBeInstanceOf(MockHttp2Transport);
  });

  it("does not silently select an HTTP/1-only client when HTTP/2 candidates are unavailable", async () => {
    const imports = vi.spyOn(modules, "dynamicImport").mockImplementation(async (pkg) => {
      if (pkg === "@hyperttp/transport-node") return { FetchTransport };
      throw createModuleNotFoundError(pkg);
    });
    await expect(resolveTransport("rest", { http2: true })).rejects.toThrow(
      "No transport available",
    );
    if (CURRENT_RUNTIME === "bun") {
      expect(imports).toHaveBeenCalledWith("@hyperttp/transport-bun");
    }
  });

  it("rejects a runtime adapter that declares only HTTP/1.1 and disposes it before fallback", async () => {
    const destroy = vi.fn();
    class Http1Only {
      execute = vi.fn();
      destroy = destroy;
      supports(capability: string) {
        return capability === "rest" || capability === "http/1.1";
      }
    }
    const imports = vi.spyOn(modules, "dynamicImport").mockImplementation(async (pkg) => {
      if (pkg === "@hyperttp/transport-node") return { Http2Transport };
      return { BunTransport: Http1Only, UndiciTransport: Http1Only, DenoTransport: Http1Only };
    });
    const transport = await resolveTransport("rest", { http2: true });
    try {
      expect(transport).toBeInstanceOf(Http2Transport);
      expect(destroy).toHaveBeenCalledOnce();
      expect(imports).toHaveBeenCalledWith("@hyperttp/transport-node");
    } finally {
      await transport.destroy?.();
    }
  });

  it("checks the requested role rather than the constructor name", async () => {
    const supports = vi.fn(
      (capability: string, role: TransportRole = "client") =>
        capability === "rest" || (capability === "http/2" && role === "server"),
    );
    const customTransport = { execute: vi.fn(), listen: vi.fn(), supports };
    await expect(resolveTransport("rest", { http2: true, customTransport })).rejects.toThrow(
      "does not declare HTTP/2 support",
    );
    expect(
      await resolveTransport("rest", {
        http2: true,
        requireListen: true,
        customTransport,
      }),
    ).toBe(customTransport);
    expect(supports).toHaveBeenCalledWith("http/2", "server");
  });

  it("keeps legacy custom transports usable without an explicit HTTP version requirement", async () => {
    const customTransport = { execute: vi.fn(), protocols: ["rest"] };
    expect(await resolveTransport("rest", { customTransport })).toBe(customTransport);
    await expect(resolveTransport("rest", { http2: true, customTransport })).rejects.toThrow(
      "does not declare HTTP/2 support",
    );
  });

  it("caches the resolved transport per protocol", async () => {
    const first = await resolveTransport("rest");
    const second = await resolveTransport("rest");
    expect(second).toBe(first);
  });

  it("returns a fresh FetchTransport after resetCachedTransport when native REST transports are unavailable", async () => {
    mockMissingNativeRestTransport();
    const first = await resolveTransport("rest");
    resetCachedTransport();
    const second = await resolveTransport("rest");
    expect(second).toBeInstanceOf(FetchTransport);
    expect(second).not.toBe(first);
  });

  it("resolves the Node HTTP/2 transport for gRPC", async () => {
    const transport = await resolveTransport("grpc");
    expect(transport.protocols).toEqual(expect.arrayContaining(["grpc", "rest"]));
  });

  it.runIf(CURRENT_RUNTIME === "bun")(
    "selects Node HTTP/2 for a shared REST and gRPC listener",
    async () => {
      const transport = await resolveTransportForProtocols(["rest", "grpc"], {
        http2: true,
        requireListen: true,
      });

      try {
        expect(transport).toBeInstanceOf(Http2Transport);

        expect(transport.protocols).toEqual(expect.arrayContaining(["rest", "grpc"]));

        expect(transport.execute).toBeTypeOf("function");
        expect(transport.listen).toBeTypeOf("function");
      } finally {
        await transport.destroy?.();
      }
    },
  );

  it.each([["webrtc", "@hyperttp/transport-webrtc"]])(
    "explains how to install the required %s transport",
    async (protocol, transportPackage) => {
      await expect(resolveTransport(protocol)).rejects.toThrow(`Install "${transportPackage}"`);
    },
  );

  it("defaults the protocol to REST with FetchTransport when native REST transports are unavailable", async () => {
    mockMissingNativeRestTransport();
    const transport = await resolveTransport();
    expect(transport).toBeInstanceOf(FetchTransport);
    expect(transport.protocols).toContain("rest");
  });

  it("prioritizes the custom transport from config over auto-selection", async () => {
    const custom = new FetchTransport({ protocols: ["rest"] });
    const transport = await resolveTransport("rest", { customTransport: custom });
    expect(transport).toBe(custom);
  });

  it("uses the custom transport even when an auto transport is cached", async () => {
    await resolveTransport("rest");
    const custom = new FetchTransport({ protocols: ["rest"] });
    const transport = await resolveTransport("rest", { customTransport: custom });
    expect(transport).toBe(custom);
  });

  it("throws when a custom transport lacks listen()", async () => {
    const clientOnly = {
      async execute(req: TransportRequest) {
        return { status: 200, headers: {}, url: req.url, body: undefined };
      },
    } as HyperTransport;

    const clientTransport = await resolveTransport("rest", { customTransport: clientOnly });
    await expect(
      resolveTransport("rest", { customTransport: clientOnly, requireListen: true }),
    ).rejects.toThrow("Custom transport does not support listen()");

    expect(clientTransport).toBe(clientOnly);
    expect(getCachedTransport("rest")).toBeUndefined();
  });

  it("evicts every scoped cache entry without closing the transport", async () => {
    const config = { maxBodyBytes: 100 };
    const first = await resolveTransport("rest", config);
    const close = vi.spyOn(first, "close");
    expect(getCachedTransport("rest", config)).toBe(first);
    evictCachedTransport(first);
    expect(getCachedTransport("rest", config)).toBeUndefined();
    expect(close).not.toHaveBeenCalled();
    expect(await resolveTransport("rest", config)).not.toBe(first);
  });

  it("keeps an automatically resolved FetchTransport alive for an extended core", async () => {
    mockMissingNativeRestTransport();
    const parent = new HyperCore();
    await parent.getTransportName();
    const close = vi.spyOn(FetchTransport.prototype, "close");
    const child = parent.extend({}) as HyperCore;

    await parent.destroy();
    expect(close).not.toHaveBeenCalled();
    expect(await child.getTransportName()).toBe("FetchTransport");

    await child.destroy();
    expect(close).toHaveBeenCalledOnce();
    expect(getCachedTransport("rest")).toBeUndefined();
  });

  it("resolves the dispatched protocol using the core configuration", async () => {
    const customTransport = await resolveTransport("custom", { protocols: ["custom"] });
    let usedTransport: HyperTransport | undefined;

    const sender: HyperSender<any, any, any, any> = {
      protocol: "custom",
      prepare: (request) => request.input,
      send: async (prepared, transport) => {
        usedTransport = transport;
        return prepared;
      },
      parse: (raw) => ({
        protocol: "custom",
        ok: true,
        status: 200,
        headers: {},
        url: raw.url,
        data: null,
      }),
    };
    const core = new HyperCore({ senders: [sender], customTransport });

    await core.send({
      protocol: "custom",
      input: { method: "GET", url: "/custom", headers: {}, protocol: "custom" },
    });

    expect(usedTransport).toBe(customTransport);
    await core.destroy();
  });
});

describe("gRPC runtime transport selection", () => {
  /**
   * @ru Загружает изолированный менеджер с подменённой средой выполнения.
   * @en Loads an isolated manager with mocked runtime detection.
   * @param runtime - Runtime to expose before importing the manager.
   * @returns Fresh manager and module loader for candidate mocks.
   */
  async function loadRuntime(runtime: "bun" | "deno" | "node" | "browser") {
    vi.resetModules();
    // Bun's global is non-configurable; its native case keeps the real runtime global.
    if (CURRENT_RUNTIME !== "bun") {
      vi.stubGlobal("Bun", runtime === "bun" ? {} : undefined);
    }
    vi.stubGlobal("Deno", runtime === "deno" ? {} : undefined);
    if (runtime === "browser") vi.stubGlobal("process", undefined);
    const manager = await import("../src/transports/manager.js");
    const loader = await import("../src/utils/modules.js");
    expect(manager.CURRENT_RUNTIME).toBe(runtime);
    return { manager, loader };
  }

  afterEach(() => vi.resetModules());

  describe.each([
    ["bun", "@hyperttp/transport-bun", "BunTransport"],
    ["deno", "@hyperttp/transport-deno", "DenoTransport"],
    ["node", "@hyperttp/transport-undici", "UndiciTransport"],
  ] as const)("%s", (runtime, pkg, exportName) => {
    const runtimeIt = it.skipIf(CURRENT_RUNTIME === "bun" && runtime !== "bun");
    runtimeIt.each([false, true])(
      "prefers a compatible common transport (server=%s)",
      async (requireListen) => {
        const { manager, loader } = await loadRuntime(runtime);
        const received: unknown[] = [];
        const supports = vi.fn(
          (capability: string, role: TransportRole) =>
            role === (requireListen ? "server" : "client") &&
            ["rest", "grpc", "http/2"].includes(capability),
        );
        class CommonTransport {
          execute = vi.fn();
          listen = vi.fn();
          supports = supports;
          constructor(options: unknown) {
            received.push(options);
          }
        }
        const imports = vi.spyOn(loader, "dynamicImport").mockImplementation(async (specifier) => {
          if (specifier === pkg) return { [exportName]: CommonTransport };
          throw createModuleNotFoundError(specifier);
        });
        const network = { timeout: 123, http2: false };
        const options = { requireListen, network, http2: false };
        expect(await manager.resolveTransport("grpc", options)).toBeInstanceOf(CommonTransport);
        expect(
          await manager.resolveTransportForProtocols(["rest", "grpc"], options),
        ).toBeInstanceOf(CommonTransport);
        expect(received).toHaveLength(2);
        for (const value of received) {
          expect(value).toMatchObject({ network: { timeout: 123, http2: true } });
        }
        expect(network.http2).toBe(false);
        expect(options.http2).toBe(false);
        expect(supports).toHaveBeenCalledWith("grpc", requireListen ? "server" : "client");
        expect(supports).toHaveBeenCalledWith("http/2", requireListen ? "server" : "client");
        expect(imports).not.toHaveBeenCalledWith("@hyperttp/transport-node");
        expect(imports).not.toHaveBeenCalledWith("@hyperttp/transport-grpc");
      },
    );

    runtimeIt.each(["missing", "protocol", "http2", "role"] as const)(
      "falls back when the common adapter fails %s compatibility",
      async (failure) => {
        const { manager, loader } = await loadRuntime(runtime);
        const destroy = vi.fn();
        class CommonTransport {
          execute = vi.fn();
          listen = vi.fn();
          destroy = destroy;
          supports(capability: string, role: TransportRole) {
            if (failure === "protocol" && capability === "grpc") return false;
            if (failure === "http2" && capability === "http/2") return false;
            return failure !== "role" || role === "client";
          }
        }
        class SharedTransport {
          execute = vi.fn();
          listen = vi.fn();
          supports() {
            return true;
          }
        }
        const imports = vi.spyOn(loader, "dynamicImport").mockImplementation(async (specifier) => {
          if (specifier === pkg && failure !== "missing") return { [exportName]: CommonTransport };
          if (specifier === "@hyperttp/transport-node") return { Http2Transport: SharedTransport };
          throw createModuleNotFoundError(specifier);
        });
        expect(
          await manager.resolveTransportForProtocols(["rest", "grpc"], { requireListen: true }),
        ).toBeInstanceOf(SharedTransport);
        expect(destroy).toHaveBeenCalledTimes(failure === "missing" ? 0 : 1);
        expect(imports).toHaveBeenCalledWith("@hyperttp/transport-node");
      },
    );

    runtimeIt("rejects gRPC without declared HTTP/2 even when http2 is omitted", async () => {
      const { manager, loader } = await loadRuntime(runtime);
      class GrpcOnly {
        execute = vi.fn();
        supports(capability: string) {
          return capability === "grpc";
        }
      }
      vi.spyOn(loader, "dynamicImport").mockImplementation(async () => ({
        [exportName]: GrpcOnly,
        Http2Transport: GrpcOnly,
        FetchTransport: GrpcOnly,
      }));
      await expect(manager.resolveTransport("grpc")).rejects.toThrow("No transport available");
      const customTransport = new GrpcOnly();
      await expect(manager.resolveTransport("grpc", { customTransport })).rejects.toThrow(
        "does not declare HTTP/2 support",
      );
      await expect(
        manager.resolveTransportForProtocols(["grpc", "grpc"], { customTransport }),
      ).rejects.toThrow("does not declare HTTP/2 support");
      const supports = vi.fn(
        (capability: string, role: TransportRole) =>
          capability === "grpc" || (capability === "http/2" && role === "server"),
      );
      const compatible = { execute: vi.fn(), listen: vi.fn(), supports };
      await expect(
        manager.resolveTransport("grpc", { customTransport: compatible }),
      ).rejects.toThrow("does not declare HTTP/2 support");
      expect(
        await manager.resolveTransport("grpc", {
          customTransport: compatible,
          requireListen: true,
        }),
      ).toBe(compatible);
      const restOnly = {
        execute: vi.fn(),
        supports: (capability: string) => capability !== "grpc",
      };
      await expect(manager.resolveTransport("grpc", { customTransport: restOnly })).rejects.toThrow(
        'does not support protocol "grpc"',
      );
    });
  });

  it.skipIf(CURRENT_RUNTIME === "bun")(
    "auto-selects BrowserGrpcTransport only for browser clients without requiring HTTP/2",
    async () => {
      const { manager, loader } = await loadRuntime("browser");
      const supports = vi.fn((capability: string) => capability === "grpc");
      class BrowserGrpcTransport {
        execute = vi.fn();
        listen = vi.fn();
        supports = supports;
      }
      const imports = vi.spyOn(loader, "dynamicImport").mockImplementation(async (specifier) => {
        if (specifier === "@hyperttp/transport-grpc") return { BrowserGrpcTransport };
        throw createModuleNotFoundError(specifier);
      });
      expect(await manager.resolveTransport("grpc", { http2: true })).toBeInstanceOf(
        BrowserGrpcTransport,
      );
      expect(supports).not.toHaveBeenCalledWith("http/2", "client");
      const customTransport = new BrowserGrpcTransport();
      expect(await manager.resolveTransport("grpc", { customTransport })).toBe(customTransport);
      imports.mockClear();
      await expect(manager.resolveTransport("grpc", { requireListen: true })).rejects.toThrow(
        "No transport available",
      );
      expect(imports).not.toHaveBeenCalledWith("@hyperttp/transport-grpc");
      expect(imports).not.toHaveBeenCalledWith("@hyperttp/transport-node");
    },
  );
});

describe("transport cache isolation", () => {
  it("does not leak a custom transport into an empty default cache", async () => {
    const custom = { execute: vi.fn() } as unknown as HyperTransport;
    await resolveTransport("rest", { customTransport: custom });
    expect(getCachedTransport("rest")).toBeUndefined();
    expect(await resolveTransport("rest")).not.toBe(custom);
  });

  it("never publishes custom transports to defaults", async () => {
    const automatic = await resolveTransport("rest");
    const custom = { execute: vi.fn() } as unknown as HyperTransport;
    expect(await resolveTransport("rest", { customTransport: custom })).toBe(custom);
    await expect(
      resolveTransport("rest", { customTransport: custom, requireListen: true }),
    ).rejects.toThrow("Custom transport does not support listen()");
    expect(getCachedTransport("rest")).toBe(automatic);
    expect(getCachedTransport("rest", { requireListen: true })).toBeUndefined();
    expect(await resolveTransport("rest")).toBe(automatic);
  });

  it("isolates options and deduplicates concurrent calls by stable config identity", async () => {
    const constructed: unknown[] = [];
    class MockTransport {
      constructor(options: unknown) {
        constructed.push(options);
      }
      execute = vi.fn();
    }
    vi.spyOn(modules, "dynamicImport").mockResolvedValue({ default: MockTransport });
    const cacheKey = {};
    const logger = vi.fn();
    const firstConfig = { cacheKey, maxBodyBytes: 1, logger };
    const secondConfig = { cacheKey: {}, maxBodyBytes: 2, logger: vi.fn() };
    const [first, shared, second] = await Promise.all([
      resolveTransport("rest", firstConfig),
      resolveTransport("rest", { ...firstConfig }),
      resolveTransport("rest", secondConfig),
    ]);
    expect(shared).toBe(first);
    expect(second).not.toBe(first);
    expect(constructed).toEqual([firstConfig, secondConfig]);
    expect(getCachedTransport("rest", { cacheKey })).toBe(first);
    expect(getCachedTransport("rest")).toBeUndefined();
  });

  it("isolates multi-protocol client and server capability checks, including pending resolutions", async () => {
    class ClientOnly {
      execute = vi.fn();
      supports(_capability: string, role: TransportRole = "client") {
        return role === "client";
      }
    }
    class ServerOnly {
      execute = vi.fn();
      listen = vi.fn();
      supports(_capability: string, role: TransportRole = "client") {
        return role === "server";
      }
    }
    vi.spyOn(modules, "dynamicImport").mockImplementation(async (pkg) =>
      pkg === "@hyperttp/transport-node" ? { Http2Transport: ServerOnly } : { default: ClientOnly },
    );
    const cacheKey = {};
    const clientConfig = { cacheKey };
    const serverConfig = { cacheKey, requireListen: true };
    const [client, server] = await Promise.all([
      resolveTransportForProtocols(["rest", "grpc"], clientConfig),
      resolveTransportForProtocols(["grpc", "rest"], serverConfig),
    ]);
    expect(client).toBeInstanceOf(ClientOnly);
    expect(server).toBeInstanceOf(ServerOnly);
    expect(getCachedTransport(["grpc", "rest"], clientConfig)).toBe(client);
    expect(getCachedTransport(["rest", "grpc"], serverConfig)).toBe(server);
    expect(await resolveTransportForProtocols(["rest", "grpc"], serverConfig)).toBe(server);
  });

  it("isolates automatic transport options across independent cores", async () => {
    const options: unknown[] = [];
    class MockTransport {
      constructor(config: unknown) {
        options.push(config);
      }
      execute = vi.fn();
      close = vi.fn();
    }
    vi.spyOn(modules, "dynamicImport").mockResolvedValue({ default: MockTransport });
    const firstLogger = vi.fn();
    const secondLogger = vi.fn();
    const first = new HyperCore({ logger: firstLogger });
    const second = new HyperCore({ logger: secondLogger });
    try {
      await Promise.all([first.getTransportName(), second.getTransportName()]);
      expect(options).toHaveLength(2);
      expect(options).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ logger: firstLogger }),
          expect.objectContaining({ logger: secondLogger }),
        ]),
      );
    } finally {
      await Promise.all([first.destroy(), second.destroy()]);
    }
  });

  it("does not share distinct configuration objects without an explicit identity", async () => {
    const config = { maxBodyBytes: 1 };
    const first = await resolveTransport("rest", config);
    expect(await resolveTransport("rest", config)).toBe(first);
    expect(await resolveTransport("rest", { ...config })).not.toBe(first);
  });

  it("separates client and listener roles from protocols containing role suffixes", async () => {
    class ClientTransport {
      execute = vi.fn();
      listen = vi.fn();
    }
    vi.spyOn(modules, "dynamicImport").mockResolvedValue({ default: ClientTransport });
    const cacheKey = {};
    const listener = await resolveTransport("rest", { cacheKey, requireListen: true });
    const client = await resolveTransport("rest", { cacheKey });
    const suffixed = await resolveTransport("rest:listen", { cacheKey });
    expect(listener).toBeInstanceOf(ClientTransport);
    expect(client).toBeInstanceOf(ClientTransport);
    expect(suffixed).toBeInstanceOf(ClientTransport);
    expect(suffixed).not.toBe(listener);
    expect(suffixed).not.toBe(client);
    expect(getCachedTransport("rest", { cacheKey, requireListen: true })).toBe(listener);
    expect(getCachedTransport("rest", { cacheKey })).toBe(client);
  });

  it("does not mistake constructor module-not-found errors for missing packages", async () => {
    const error = Object.assign(new Error("Cannot find module inside constructor"), {
      code: "MODULE_NOT_FOUND",
    });
    vi.spyOn(modules, "dynamicImport").mockResolvedValue({
      default: class {
        constructor() {
          throw error;
        }
      },
    });
    await expect(resolveTransport("rest")).rejects.toBe(error);
  });

  it("does not repopulate the current cache after a reset during resolution", async () => {
    let finish!: (mod: Record<string, unknown>) => void;
    vi.spyOn(modules, "dynamicImport").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = resolveTransport("rest");
    resetCachedTransport();
    finish({
      default: class {
        execute = vi.fn();
      },
    });
    await pending;
    expect(getCachedTransport("rest")).toBeUndefined();
  });
});

describe("FetchTransport", () => {
  it("defaults protocols to http when not specified", () => {
    const transport = new FetchTransport();
    expect(transport.protocols).toEqual(["rest"]);
  });

  it("uses the provided protocol list", () => {
    const transport = new FetchTransport({ protocols: ["rest", "grpc"] });
    expect(transport.protocols).toEqual(["rest", "grpc"]);
  });
  it("executes a request and normalizes the response", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const transport = new FetchTransport();
    const res = await transport.execute(makeRequest({ headers: { accept: "application/json" } }));

    expect(res.status).toBe(200);
    expect(res.body).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(res.body as Uint8Array)).toBe('{"ok":true}');
    expect(res.headers["content-type"]).toBe("application/json");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.com/",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("suppresses the body for GET requests", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const transport = new FetchTransport();
    await transport.execute(makeRequest({ body: "should-not-be-sent" }));

    const [, init] = fetchMock.mock.calls[0]! as unknown as [unknown, RequestInit];
    expect(init.body).toBeNull();
  });

  it("appends duplicate header values", async () => {
    const fetchMock = vi.fn(async () => {
      const res = new Response(null, { status: 200 });
      res.headers.append("set-cookie", "a=1");
      res.headers.append("set-cookie", "b=2");
      return res;
    });
    vi.stubGlobal("fetch", fetchMock);

    const transport = new FetchTransport();
    const res = await transport.execute(makeRequest());

    expect(res.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
  });

  it("returns the response body without buffering in stream mode", async () => {
    const response = new Response("streamed", { status: 200 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );

    const transport = new FetchTransport();
    const result = await transport.execute({ ...makeRequest(), stream: true } as TransportRequest);

    expect(result.body).toBe(response.body);
  });
});

describe("browser compatibility", () => {
  it("bundles per-file minified package output without external Node modules", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hyperttp-browser-"));
    try {
      // Match the package's per-file build before a consumer bundles its output.
      await build({
        absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
        entryPoints: ["src/**/*.ts"],
        outbase: "src",
        outdir: directory,
        bundle: false,
        platform: "neutral",
        format: "esm",
        minify: true,
        logLevel: "silent",
      });
      const result = await build({
        entryPoints: [join(directory, "index.js")],
        bundle: true,
        platform: "browser",
        format: "esm",
        write: false,
        logLevel: "silent",
      });
      expect(result.outputFiles.length).toBeGreaterThan(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("bundles the public entry without Node built-in polyfills", async () => {
    const result = await build({
      entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      logLevel: "silent",
    });

    expect(result.outputFiles.length).toBeGreaterThan(0);
  });
});
