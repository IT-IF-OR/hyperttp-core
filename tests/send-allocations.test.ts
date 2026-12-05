import { describe, expect, it, vi } from "vitest";
import { HyperCore } from "../src/index.js";
import * as protocols from "../src/protocols/manager.js";
import type {
  HyperSender,
  HyperTransport,
  RequestContext,
  RequestOutcome,
  SendRequest,
  UniversalResponse,
} from "@hyperttp/types";

const request: SendRequest<string> = { protocol: "allocation-test", input: "original" };
const response: UniversalResponse = {
  protocol: "allocation-test",
  status: 200,
  ok: true,
  headers: {},
  data: "parsed",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Deliberately not a native Promise: send and parse must assimilate thenables.
function thenable<T>(value: T): Promise<T> {
  // oxlint-disable-next-line unicorn/no-thenable
  return { then: (resolve: (value: T) => unknown) => resolve(value) } as Promise<T>;
}

function fixture(overrides: Partial<HyperSender<any, any, any, any>> = {}) {
  const contexts: RequestContext[] = [];
  const transport: HyperTransport = {
    execute: vi.fn(),
    close: vi.fn(async () => {}),
  };
  const sender: HyperSender<any, any, any, any> = {
    protocol: request.protocol,
    prepare(req, ctx) {
      contexts.push(ctx!);
      return req.input;
    },
    send: vi.fn((prepared, actualTransport, ctx) => {
      expect(prepared).toBe(request.input);
      expect(actualTransport).toBe(transport);
      expect(ctx).toBe(contexts.at(-1));
      return thenable("raw");
    }),
    parse(raw, ctx) {
      expect(raw).toBe("raw");
      expect(ctx).toBe(contexts.at(-1));
      return response;
    },
    ...overrides,
  };
  const core = new HyperCore({}, transport);
  core.registerSender(sender);
  return { core, transport, contexts, sender };
}

describe("send allocation paths", () => {
  it.each([false, true])(
    "keeps fresh retained contexts and lazy state (async parse: %s)",
    async (asyncParse) => {
      const { core, contexts } = fixture({
        parse: () => (asyncParse ? thenable(response) : response),
      });
      const signal = new AbortController().signal;
      // Setup/server-only plugins must not force the client-hook path.
      core.use({ name: "setup-only", setup: vi.fn() });
      try {
        expect(await core.send({ ...request, signal })).toBe(response);
        const first = contexts[0]!;
        first.meta.owner = "first";
        first.state.owner = "first";
        const id = first.requestId;
        expect(await core.send(request)).toBe(response);
        const second = contexts[1]!;
        expect(second).not.toBe(first);
        expect(first.signal).toBe(signal);
        expect(second.signal).toBeUndefined();
        expect(second.meta).toEqual({});
        expect(second.state).toEqual({});
        expect(first.meta.owner).toBe("first");
        expect(first.requestId).toBe(id);
        expect(second.requestId).not.toBe(id);
        expect(() => first.onSettled!(() => {})).toThrow(/settlement/);
      } finally {
        await core.destroy();
      }
    },
  );

  it.each(["prepare", "send", "parse"] as const)(
    "settles %s failures exactly once without client hooks",
    async (stage) => {
      const failure = new Error(stage);
      const outcomes: RequestOutcome[] = [];
      let retained!: RequestContext;
      const { core } = fixture({
        prepare(req, ctx) {
          retained = ctx!;
          ctx!.onSettled!((outcome) => {
            outcomes.push(outcome);
          });
          if (stage === "prepare") throw failure;
          return req.input;
        },
        send() {
          if (stage === "send") return Promise.reject(failure);
          return thenable("raw");
        },
        parse() {
          throw failure;
        },
      });
      try {
        await expect(core.send(request)).rejects.toBe(failure);
        expect(outcomes).toEqual([{ ok: false, error: failure }]);
        expect(() => retained.onSettled!(() => {})).toThrow(/settlement/);
      } finally {
        await core.destroy();
      }
    },
  );

  it("drains through asynchronous settlement and isolates callback failures", async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const outcomes: RequestOutcome[] = [];
    const { core, transport } = fixture({
      parse(_raw, ctx) {
        ctx!.onSettled!(async (outcome) => {
          outcomes.push(outcome);
          entered.resolve();
          await gate.promise;
          throw new Error("diagnostic only");
        });
        ctx!.onSettled!((outcome) => {
          outcomes.push(outcome);
        });
        return thenable(response);
      },
    });
    const pending = core.send(request);
    await entered.promise;
    const closing = core.destroy();
    expect(transport.close).not.toHaveBeenCalled();
    let rejected!: Promise<unknown>;
    expect(() => {
      rejected = core.send(request);
    }).not.toThrow();
    await expect(rejected).rejects.toThrow(/destroyed/);
    gate.resolve();
    expect(await pending).toBe(response);
    await closing;
    expect(transport.close).toHaveBeenCalledOnce();
    expect(outcomes).toEqual([
      { ok: true, response },
      { ok: true, response },
    ]);
  });

  it("rejects rather than throws during setup and after destroy", async () => {
    let initializing!: Promise<unknown>;
    const core = new HyperCore({
      plugins: [
        {
          name: "setup",
          setup(ctx) {
            expect(() => {
              initializing = ctx.core.send(request);
            }).not.toThrow();
          },
        },
      ],
    });
    await expect(initializing).rejects.toThrow(/initialization/);
    await core.destroy();
    let destroyed!: Promise<unknown>;
    expect(() => {
      destroyed = core.send(request);
    }).not.toThrow();
    await expect(destroyed).rejects.toThrow(/destroyed/);
  });

  it("resolves a missing sender and acquires the transport on a cold send", async () => {
    const { core, transport, sender } = fixture();
    const resolve = vi.spyOn(protocols, "resolveProtocol").mockResolvedValue({
      protocol: "cold",
      sender: { ...sender, protocol: "cold" },
    });
    try {
      expect(await core.send({ ...request, protocol: "cold" })).toBe(response);
      expect(resolve).toHaveBeenCalledWith("cold");
      expect(core.getSender("cold")).toBeDefined();
      expect(await core.send(request)).toBe(response);
    } finally {
      resolve.mockRestore();
      await core.destroy();
    }
    expect(transport.close).toHaveBeenCalledOnce();
  });

  it("does not add hooks registered during a hook-free send to its snapshot", async () => {
    const gate = deferred<string>();
    const { core } = fixture({ send: () => gate.promise });
    const late = vi.fn();
    const pending = core.send(request);
    core.use({ name: "late", onResponse: late });
    gate.resolve("raw");
    try {
      expect(await pending).toBe(response);
      expect(late).not.toHaveBeenCalled();
      expect(await core.send(request)).toBe(response);
      expect(late).toHaveBeenCalledOnce();
    } finally {
      await core.destroy();
    }
  });

  it.each([false, true])(
    "preserves compact paired history across replacements and recovery (%s)",
    async (fail) => {
      const failure = new Error("send");
      const observed: unknown[] = [];
      const signal = new AbortController().signal;
      const { core } = fixture({
        prepare(req, ctx) {
          expect(req.input).toBe("last");
          expect(ctx!.signal).toBe(signal);
          return req.input;
        },
        send() {
          if (fail) throw failure;
          return thenable("raw");
        },
        parse: () => response,
      });
      core.use({ name: "unpaired-first", onRequest: (req) => ({ ...req, input: "middle" }) });
      core.use({
        name: "paired",
        onRequest: (req) => thenable({ ...req, input: "last", signal }),
        onResponse(_response, req) {
          observed.push(req!.input);
        },
        onError(error, req) {
          expect(error).toBe(failure);
          observed.push(req!.input);
          return response;
        },
      });
      core.use({ name: "unpaired-last", onRequest() {} });
      core.use({
        name: "response-only",
        onResponse(_response, req) {
          observed.push(req!.input);
        },
      });
      try {
        expect(await core.send(request)).toBe(response);
        expect(observed).toEqual(fail ? ["middle", "middle", "last"] : ["middle", "last"]);
      } finally {
        await core.destroy();
      }
    },
  );
});
