import type {
  AnyHyperSender,
  AnyHyperProtocol,
  AnyHyperReceiver,
  InferProtocolInput,
  HyperClientOptions,
  HyperPlugin,
  HyperProtocol,
  HyperProtocols,
  HyperReceiver,
  HyperSender,
  HyperServerListenOptions,
  HyperTransport,
  IHyperCore,
  PluginContext,
  ProtocolRegistry,
  RequestContext,
  RequestOutcome,
  ServerRequestOutcome,
  HyperProtocolName,
  SendRequest,
  ServerRequestContext,
  TransportRequest,
  TransportResponse,
  TransportServer,
  UniversalResponse,
  ServerPluginContext,
} from "@hyperttp/types";
import { dynamicImport } from "../utils/modules.js";
import { defaultCoreConfig } from "../defaultConfig.js";
import { KNOWN_PROTOCOLS, resolveProtocol } from "../protocols/manager.js";
import {
  evictCachedTransport,
  resolveTransport,
  resolveTransportForProtocols,
} from "../transports/manager.js";
import { HyperClientError } from "../utils/errors.js";

let requestCounter = 0;
let requestIdBase = Date.now().toString(36) + "-";

const PLUGIN_PHASE_ORDER: Readonly<Record<string, number>> = Object.freeze({
  START: 0,
  PREPARE: 1,
  CONTROL: 2,
  FORMAT: 3,
  NETWORK: 4,
  DATA: 5,
});

/**
 * @ru Генерирует идентификатор запроса из общего префикса и счётчика.
 * Базовый таймстемп пересчитывается только при переполнении счётчика.
 * @en Generates a request identifier from a shared prefix and counter.
 * The base timestamp is recalculated only when the counter wraps around.
 * @returns A compact identifier; uniqueness across module instances is not guaranteed.
 */
function createRequestId(): string {
  requestCounter = (requestCounter + 1) >>> 0;
  if (requestCounter === 0) {
    requestIdBase = Date.now().toString(36) + "-";
  }
  return requestIdBase + requestCounter.toString(36);
}

/**
 * @ru Счётчик активных удержаний транспорта. Позволяет нескольким ядрам
 * (например, через `extend()`) разделять один транспорт, закрывая его только
 * после освобождения последней ссылки.
 * @en Active transport hold count. Lets multiple cores (e.g. via `extend()`)
 * share one transport, closing it only after the last reference is released.
 */
const transportRefs = new WeakMap<HyperTransport, number>();
const pluginOwners = new WeakMap<HyperPlugin, HyperCore>();

/**
 * @ru Увеличивает число удержаний физического транспорта.
 * @en Increments the hold count of a physical transport.
 * @param transport - The transport retained by a core.
 */
function retainTransport(transport: HyperTransport): void {
  transportRefs.set(transport, (transportRefs.get(transport) ?? 0) + 1);
}

/**
 * @ru Освобождает удержание; отсутствие счётчика трактуется как последнее удержание.
 * @en Releases a hold, treating a missing count as the last hold.
 * @param transport - The transport being released.
 * @returns The remaining count, normally zero when the transport can be closed.
 */
function releaseTransport(transport: HyperTransport): number {
  const next = (transportRefs.get(transport) ?? 1) - 1;
  if (next <= 0) {
    transportRefs.delete(transport);
  } else {
    transportRefs.set(transport, next);
  }
  return next;
}

/**
 * @ru Обработчик окончательного результата клиентского запроса, допускающий асинхронную очистку.
 * @en Client request outcome callback supporting asynchronous cleanup.
 * @param outcome - The final response or error.
 * @returns Nothing, or a promise awaited during settlement.
 */
type SettlementCallback = (outcome: RequestOutcome) => void | Promise<void>;

/**
 * @ru Создаёт RequestContext на один цикл выполнения (prepare → send → parse).
 * `meta` и `state` инициализируются лениво при первом обращении, чтобы не
 * аллоцировать объекты для запросов, которые их не используют.
 * @en Creates a RequestContext for a single execution cycle (prepare → send → parse).
 * `meta` and `state` are initialized lazily on first access to avoid allocating
 * objects for requests that never use them.
 */
class DefaultRequestContext implements RequestContext {
  declare private _requestId?: string;

  public readonly startTime = performance.now();
  declare public readonly signal?: AbortSignal;

  declare private requestMeta?: Record<string, unknown>;
  declare private requestState?: Record<string, unknown>;

  declare private firstSettlementCallback?: SettlementCallback;
  declare private additionalSettlementCallbacks?: SettlementCallback[];

  // An unset flag is false until settlement; server contexts never need this own property.
  declare private finalized?: boolean;
  declare private acceptedResponse?: UniversalResponse;

  /**
   * @ru Лениво создаёт и сохраняет идентификатор этого контекста.
   * @en Lazily generates and caches this context's identifier.
   * @returns The identifier reused by subsequent reads.
   */
  get requestId(): string {
    return (this._requestId ??= createRequestId());
  }

  /**
   * @ru Добавляет обработчик завершения в порядке регистрации.
   * @en Adds a settlement callback in registration order.
   * @param callback - The callback receiving the final outcome.
   * @throws {Error} If settlement has already started.
   */
  public onSettled(callback: SettlementCallback): void {
    if (this.finalized) {
      throw new Error("[HyperCore] Request settlement has already started.");
    }

    if (!this.firstSettlementCallback) {
      this.firstSettlementCallback = callback;
      return;
    }

    if (!this.additionalSettlementCallbacks) {
      this.additionalSettlementCallbacks = [this.firstSettlementCallback, callback];
      return;
    }

    this.additionalSettlementCallbacks.push(callback);
  }

  /**
   * @ru Помечает ответ для пропуска обычной цепочки клиентских response-хуков.
   * @en Marks a response to bypass the normal client response-hook chain.
   * @param response - The response identified by object identity.
   * @returns The same response object.
   * @throws {Error} If settlement has already started.
   */
  public acceptFinalResponse<T>(response: UniversalResponse<T>): UniversalResponse<T> {
    if (this.finalized) {
      throw new Error("[HyperCore] Request has already settled.");
    }

    this.acceptedResponse = response;
    return response;
  }

  /**
   * @ru Проверяет совпадение с последним явно принятым ответом по ссылке.
   * @en Checks identity against the most recently accepted response.
   * @param response - The response to compare.
   * @returns Whether this is the accepted response object.
   */
  public isFinalResponse(response: UniversalResponse): boolean {
    return this.acceptedResponse === response;
  }

  /**
   * @ru Однократно фиксирует результат и последовательно вызывает обработчики завершения.
   * @en Finalizes the outcome once and invokes settlement callbacks sequentially.
   * @param ok - Whether execution succeeded.
   * @param value - The response on success, or the error on failure.
   * @param report - Receives callback failures; expected not to throw.
   * @returns A promise only when asynchronous callbacks need to finish; otherwise nothing.
   */
  public settle(
    ok: boolean,
    value: unknown,
    report: (error: unknown) => void,
  ): Promise<void> | void {
    if (this.finalized) return;

    this.finalized = true;

    const first = this.firstSettlementCallback;

    if (!first) return;

    const callbacks = this.additionalSettlementCallbacks;

    this.firstSettlementCallback = undefined;

    if (callbacks) {
      this.additionalSettlementCallbacks = undefined;
    }

    const outcome: RequestOutcome = ok
      ? { ok: true, response: value as UniversalResponse }
      : { ok: false, error: value };

    if (!callbacks) {
      return this.runSingleSettlementCallback(first, outcome, report);
    }

    return this.runSettlementCallbacks(callbacks, outcome, report);
  }

  /**
   * @ru Выполняет единственный обработчик завершения, передавая его ошибки в report.
   * @en Runs a single settlement callback, forwarding its failures to report.
   * @param callback - The callback to execute.
   * @param outcome - The final request outcome.
   * @param report - Non-throwing callback failure reporter.
   * @returns A promise for an asynchronous callback, or nothing for a synchronous one.
   */
  private runSingleSettlementCallback(
    callback: SettlementCallback,
    outcome: RequestOutcome,
    report: (error: unknown) => void,
  ): Promise<void> | void {
    try {
      const result = callback(outcome);

      if (isThenable(result)) {
        return result.then(
          () => undefined,
          (error: unknown) => {
            report(error);
          },
        );
      }
    } catch (error) {
      report(error);
    }
  }

  /**
   * @ru Выполняет обработчики синхронно до первого thenable, затем продолжает асинхронно.
   * @en Runs callbacks synchronously until the first thenable, then resumes asynchronously.
   * @param callbacks - Callbacks in registration order.
   * @param outcome - The final request outcome.
   * @param report - Non-throwing callback failure reporter.
   * @returns A promise when execution must continue asynchronously, or nothing.
   */
  private runSettlementCallbacks(
    callbacks: SettlementCallback[],
    outcome: RequestOutcome,
    report: (error: unknown) => void,
  ): Promise<void> | void {
    for (let i = 0; i < callbacks.length; i++) {
      try {
        const result = callbacks[i]!(outcome);

        if (isThenable(result)) {
          return this.continueSettlementCallbacks(callbacks, i + 1, result, outcome, report);
        }
      } catch (error) {
        report(error);
      }
    }
  }

  /**
   * @ru Ожидает начатый обработчик и выполняет оставшиеся, сообщая об ошибках каждого.
   * @en Awaits the pending callback and runs the rest, reporting individual failures.
   * @param callbacks - The original ordered callback list.
   * @param startIndex - Index of the next callback to invoke.
   * @param pending - The already invoked callback's promise.
   * @param outcome - The final request outcome.
   * @param report - Non-throwing callback failure reporter.
   * @returns A promise resolving after all remaining callbacks finish.
   */
  private async continueSettlementCallbacks(
    callbacks: SettlementCallback[],
    startIndex: number,
    pending: Promise<void>,
    outcome: RequestOutcome,
    report: (error: unknown) => void,
  ): Promise<void> {
    try {
      await pending;
    } catch (error) {
      report(error);
    }

    for (let i = startIndex; i < callbacks.length; i++) {
      try {
        const result = callbacks[i]!(outcome);

        if (isThenable(result)) {
          await result;
        }
      } catch (error) {
        report(error);
      }
    }
  }

  /**
   * @ru Создаёт контекст с необязательным сигналом отмены.
   * @en Creates a context with an optional cancellation signal.
   * @param signal - The signal exposed to request stages; not monitored by this context.
   */
  constructor(signal?: AbortSignal) {
    if (signal !== undefined) {
      this.signal = signal;
    }
  }

  /**
   * @ru Лениво выделяет метаданные запроса.
   * @en Lazily allocates request metadata.
   * @returns The mutable metadata record.
   */
  public get meta(): Record<string, unknown> {
    return (this.requestMeta ??= {});
  }

  /**
   * @ru Заменяет метаданные без копирования.
   * @en Replaces metadata without copying it.
   * @param value - The metadata record to retain.
   */
  public set meta(value: Record<string, unknown>) {
    this.requestMeta = value;
  }

  /**
   * @ru Лениво выделяет состояние, общее для этапов запроса.
   * @en Lazily allocates state shared by request stages.
   * @returns The mutable state record.
   */
  public get state(): Record<string, unknown> {
    return (this.requestState ??= {});
  }

  /**
   * @ru Заменяет состояние без копирования.
   * @en Replaces state without copying it.
   * @param value - The state record to retain.
   */
  public set state(value: Record<string, unknown>) {
    this.requestState = value;
  }
}

/**
 * @ru Серверный контекст с уже выбранным обязательным протоколом.
 * @en Server context with an already selected, required protocol.
 */
type ResolvedServerRequestContext = ServerRequestContext & {
  readonly protocol: NonNullable<ServerRequestContext["protocol"]>;
};

/**
 * @ru Проверяет наличие хотя бы одного серверного хука в списке плагинов.
 * @en Checks whether any plugin currently exposes a server hook.
 * @param plugins - The plugins to inspect.
 * @returns Whether the server hook pipeline is needed.
 */
function hasServerHooks(plugins: readonly HyperPlugin[]): boolean {
  for (let i = 0; i < plugins.length; i++) {
    const plugin = plugins[i]!;
    if (
      typeof plugin.onServerRequest === "function" ||
      typeof plugin.onServerResponse === "function" ||
      typeof plugin.onServerError === "function" ||
      typeof plugin.onServerSettled === "function"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * @ru Создаёт ServerRequestContext на один серверный цикл (receive → handle → respond).
 * `meta` и `state` инициализируются лениво, как и в клиентском контексте.
 * @en Creates a ServerRequestContext for a single server cycle (receive → handle → respond).
 * `meta` and `state` are initialized lazily, like in the client context.
 * @param raw - The raw transport request being received.
 * @param protocol - The protocol selected for the current request.
 * @returns A new ServerRequestContext with a resolved protocol.
 */
function createServerRequestContext(
  raw: TransportRequest,
  protocol: NonNullable<ServerRequestContext["protocol"]>,
): ResolvedServerRequestContext {
  const context = new DefaultRequestContext(raw.signal) as DefaultRequestContext & {
    protocol: NonNullable<ServerRequestContext["protocol"]>;
  };

  context.protocol = protocol;

  return context;
}

/**
 * @ru Читает заголовок по указанному имени или его нижнему регистру, выбирая первое значение.
 * @en Reads a header by the supplied or lowercase name, selecting its first value.
 * @param headers - The transport header record; arbitrary casing is not normalized here.
 * @param name - The requested header name.
 * @returns The first value, or undefined if absent or an empty array.
 */
function getRequestHeader(
  headers: Readonly<Record<string, string | string[]>>,
  name: string,
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * @ru Создаёт текстовый ответ 415 со списком допустимых протоколов.
 * @en Builds a plain-text 415 response listing the accepted protocols.
 * @param protocols - The listener's accepted protocols.
 * @returns A transport response with a UTF-8 encoded body.
 */
function unsupportedProtocolResponse(protocols: readonly HyperProtocolName[]): TransportResponse {
  return {
    status: 415,
    statusText: "Unsupported Media Type",
    headers: { "content-type": "text/plain; charset=utf-8" },
    body: new TextEncoder().encode(
      `Unsupported protocol. Expected one of: ${protocols.join(", ")}.`,
    ),
  };
}

/**
 * @ru Проверяет, является ли значение UniversalResponse (а не SendRequest).
 * @en Checks whether the value is a UniversalResponse (rather than a SendRequest).
 * @param value - The value to inspect.
 * @returns True for a non-null object with data and status keys but no input key; values are not validated.
 */
function isUniversalResponse(value: unknown): value is UniversalResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "data" in value &&
    "status" in value &&
    !("input" in value)
  );
}

/**
 * @ru Проверяет результат парсера, хука или callback на thenable, избегая лишней микрозадачи для синхронных значений.
 * @en Checks parser, hook, or callback results for a thenable, avoiding an extra microtask for synchronous values.
 * @param value - The result to inspect.
 * @returns True when the value is thenable.
 */
function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T> | null | undefined)?.then === "function";
}

/**
 * @ru Внутренний реестр протоколов: хранит единые модули (Sender + Receiver).
 * @en Internal protocol registry: stores unified modules (Sender + Receiver).
 */
class DefaultProtocolRegistry implements ProtocolRegistry {
  private readonly protocols = new Map<HyperProtocolName, AnyHyperProtocol>();

  /**
   * @ru Сохраняет модуль, заменяя предыдущую регистрацию того же протокола.
   * @en Stores a module, replacing any previous registration for its protocol.
   * @param protocol - The module keyed by its protocol identifier.
   */
  public register<P extends HyperProtocolName>(protocol: AnyHyperProtocol<P>): void {
    this.protocols.set(protocol.protocol, protocol);
  }

  /**
   * @ru Ищет модуль без автоматической загрузки.
   * @en Looks up a module without loading it.
   * @param protocol - The protocol identifier.
   * @returns The registered module, or undefined.
   */
  public get<P extends HyperProtocolName>(
    protocol: P,
  ): HyperProtocol<unknown, unknown, unknown, unknown, P> | undefined {
    return this.protocols.get(protocol) as
      | HyperProtocol<unknown, unknown, unknown, unknown, P>
      | undefined;
  }

  /**
   * @ru Проверяет наличие регистрации протокола.
   * @en Checks whether a protocol is registered.
   * @param protocol - The protocol identifier.
   * @returns Whether the registry contains that identifier.
   */
  public has(protocol: HyperProtocolName): boolean {
    return this.protocols.has(protocol);
  }

  /**
   * @ru Число зарегистрированных идентификаторов протоколов.
   * @en Number of registered protocol identifiers.
   * @returns The registry entry count.
   */
  public get size(): number {
    return this.protocols.size;
  }
}

/**
 * @ru Снимок клиентских хуков, снятый при регистрации плагина.
 * @en Snapshot of client hooks captured when a plugin is registered.
 */
type PluginHookSnapshot = Readonly<Pick<HyperPlugin, "onRequest" | "onResponse" | "onError">>;
/**
 * @ru Хук с владельцем и индексом его request-хука; -1 означает отсутствие request-хука.
 * @en Hook with its owner and request-hook index; -1 means no request hook exists.
 * @template K - The client hook kind represented by this entry.
 */
type ClientHookEntry<K extends keyof PluginHookSnapshot> = Readonly<{
  plugin: HyperPlugin;
  hook: NonNullable<PluginHookSnapshot[K]>;
  requestIndex: number;
}>;
/**
 * @ru Опубликованные списки хуков; выполняющиеся запросы сохраняют прежний план.
 * @en Published hook lists; in-flight requests retain their previous plan.
 */
type ClientHookPlan = Readonly<{
  request: readonly ClientHookEntry<"onRequest">[];
  response: readonly ClientHookEntry<"onResponse">[];
  error: readonly ClientHookEntry<"onError">[];
}>;

/**
 * @ru Дополняет тип ядра методами протоколов через слияние деклараций.
 * @en Augments the core type with protocol methods through declaration merging.
 */
// oxlint-disable-next-line no-unsafe-declaration-merging
export interface HyperCore extends HyperProtocols {}

/**
 * @ru Универсальное ядро. Протокол-независимый диспетчер: регистрирует
 * единые модули протоколов (Sender + Receiver), выполняет клиентский цикл
 * prepare → send → parse и серверный цикл receive → handle → respond через
 * физический транспорт, а также прогоняет хуки плагинов.
 * @en Universal core. Protocol-agnostic dispatcher: registers unified
 * protocol modules (Sender + Receiver), runs the client cycle prepare → send → parse
 * and the server cycle receive → handle → respond through the physical transport,
 * and executes plugin hooks.
 */
export class HyperCore implements IHyperCore {
  public readonly config: HyperClientOptions;

  private readonly registry = new DefaultProtocolRegistry();
  private readonly pluginCtx: PluginContext;
  private plugins: HyperPlugin[] = [];
  private readonly pluginHooks = new WeakMap<HyperPlugin, PluginHookSnapshot>();
  private readonly servers = new Set<TransportServer>();
  private readonly pendingListeners = new Set<Promise<TransportServer>>();
  private readonly flatMethodOwners = new Map<string, string>();
  private readonly flatMethodValues = new Map<string, unknown>();
  private readonly protocolNamespaces = new Set<string>();
  private readonly generatedFlatMethods = new Set<string>();
  private readonly transportPromises = new Map<HyperProtocolName, Promise<HyperTransport>>();
  private readonly transports = new Map<HyperProtocolName, HyperTransport>();

  private readonly listenTransports = new Map<HyperProtocolName, HyperTransport>();
  private readonly multiListenTransportPromises = new Map<string, Promise<HyperTransport>>();
  private readonly retainedTransports = new Set<HyperTransport>();
  private readonly fixedTransport: HyperTransport | null;
  private destroyPromise: Promise<void> | null = null;
  private state: "initializing" | "running" | "destroying" | "destroyed" = "initializing";
  private activeRequestCount = 0;
  private resolveActiveRequestsDrained?: () => void;
  private clientHooks: ClientHookPlan = { request: [], response: [], error: [] };
  /**
   * @ru Сообщает об ошибке обработчика завершения через безопасный логгер ядра.
   * @en Reports a settlement callback failure through the core's guarded logger.
   * @param error - The callback failure.
   */
  private readonly reportSettlementError = (error: unknown): void => {
    this.log("error", "[HyperCore] Settlement callback failed", error);
  };

  /**
   * @ru Показывает, что завершение работы уже началось или закончено.
   * @en Indicates that shutdown has started or completed.
   * @returns Whether new active-core operations must be rejected.
   */
  private get isDestroyed(): boolean {
    return this.state === "destroying" || this.state === "destroyed";
  }

  /**
   * @ru Синхронно объединяет настройки, регистрирует протоколы и плагины и создаёт ленивые пространства методов.
   * @en Synchronously merges options, registers protocols and plugins, and creates lazy method namespaces.
   * @param config - Overrides for core defaults; retry options are merged separately.
   * @param transport - Optional fixed transport retained by this core.
   * @param sharedTransportPromises - Pending or resolved client transports inherited by extend().
   * @throws {HyperClientError} For protocol name conflicts, plugin module paths, or invalid plugin ownership or registration.
   * @throws Propagates plugin factory, enabled predicate, and setup failures.
   */
  constructor(
    config: Partial<HyperClientOptions> = {},
    transport?: HyperTransport,
    sharedTransportPromises?: ReadonlyMap<HyperProtocolName, Promise<HyperTransport>>,
  ) {
    this.config = {
      ...defaultCoreConfig,
      ...config,
      retry: {
        ...defaultCoreConfig.retry,
        ...config.retry,
      },
    };
    this.fixedTransport = transport ?? null;
    this.pluginCtx = { config: this.config, core: this };

    for (const plugin of this.config.plugins ?? []) {
      if (typeof plugin !== "string" && !plugin.shared && pluginOwners.has(plugin)) {
        throw new HyperClientError(
          "[HyperCore] Plugin instances cannot be shared across cores. Supply fresh plugins when extending or creating a core.",
        );
      }
    }

    const protocols = this.config.protocols;
    if (protocols) {
      for (let i = 0; i < protocols.length; i++) {
        this.registerProtocol(protocols[i]!);
      }
    }

    const senders = this.config.senders;
    if (senders) {
      for (let i = 0; i < senders.length; i++) {
        this.registerSender(senders[i]!);
      }
    }

    const customSender = this.config.customSender;
    if (customSender) {
      this.registerSender(customSender);
    }

    const receivers = this.config.receivers;
    if (receivers) {
      for (let i = 0; i < receivers.length; i++) {
        this.registerReceiver(receivers[i]!);
      }
    }

    const plugins = this.config.plugins;
    if (plugins) {
      for (let i = 0; i < plugins.length; i++) {
        const plugin = plugins[i]!;
        if (typeof plugin === "string") {
          throw new HyperClientError(
            `[HyperCore] Plugin module "${plugin}" cannot be loaded by the synchronous constructor. Import it and pass the plugin instance instead.`,
          );
        }
        try {
          this.use(plugin);
        } catch (error) {
          for (const registered of this.plugins) pluginOwners.delete(registered);
          throw error;
        }
      }
    }

    try {
      for (const factory of this.config.pluginFactories ?? []) this.use(factory());
    } catch (error) {
      for (const registered of this.plugins) {
        if (pluginOwners.get(registered) === this) pluginOwners.delete(registered);
      }
      throw error;
    }

    const namespaces = this as unknown as Record<string, unknown>;
    for (let i = 0; i < KNOWN_PROTOCOLS.length; i++) {
      const protocol = KNOWN_PROTOCOLS[i]!;
      if (!this.registry.has(protocol) && namespaces[protocol] === undefined) {
        namespaces[protocol] = this.createLazyNamespace(protocol);
        this.protocolNamespaces.add(protocol);
      }
    }
    if (transport && !this.retainedTransports.has(transport)) {
      retainTransport(transport);
      this.retainedTransports.add(transport);
    }
    if (sharedTransportPromises) {
      for (const [protocol, sharedPromise] of sharedTransportPromises) {
        this.transportPromises.set(
          protocol,
          sharedPromise.then((sharedTransport) =>
            this.retainResolvedTransport(protocol, sharedTransport),
          ),
        );
      }
    }
    this.state = "running";
  }

  /**
   * @ru Получает зарегистрированный модуль протокола (Sender + Receiver).
   * @en Gets a registered protocol module (Sender + Receiver).
   * @param protocol - The protocol identifier; no lazy loading is performed.
   * @returns The registered module, or undefined.
   */
  public getProtocol<P extends HyperProtocolName>(
    protocol: P,
  ): HyperProtocol<unknown, unknown, unknown, unknown, P> | undefined {
    return this.registry.get(protocol);
  }

  /**
   * @ru Получает зарегистрированный сендер протокола.
   * @en Gets a registered protocol sender.
   * @param protocol - The protocol identifier; no lazy loading is performed.
   * @returns The registered sender, or undefined when the module or sender is absent.
   */
  public getSender<P extends HyperProtocolName>(
    protocol: P,
  ): HyperSender<unknown, unknown, unknown, unknown, P> | undefined {
    return this.registry.get(protocol)?.sender;
  }

  /**
   * @ru Получает зарегистрированный ресивер протокола.
   * @en Gets a registered protocol receiver.
   * @param protocol - The protocol identifier; no lazy loading is performed.
   * @returns The registered receiver, or undefined when the module or receiver is absent.
   */
  public getReceiver<P extends HyperProtocolName>(
    protocol: P,
  ): HyperReceiver<unknown, unknown, unknown, unknown, P> | undefined {
    return this.registry.get(protocol)?.receiver;
  }

  /**
   * @ru Получает имя конструктора транспорта для REST, при необходимости разрешая транспорт.
   * @en Gets the constructor name of the REST transport, resolving the transport if necessary.
   * @returns Transport constructor name.
   * @throws {HyperClientError} If the core is not running or the transport is incompatible.
   * @throws Propagates transport resolution failures.
   */
  public async getTransportName(): Promise<string> {
    this.assertRunning();
    const t = await this.acquireTransport();
    return t.constructor.name;
  }

  /**
   * @ru Возвращает имя сендера протокола (по умолчанию — "rest").
   * Протокол резолвится лениво, если ещё не зарегистрирован.
   * @en Returns the sender constructor name for a protocol (default "rest").
   * The protocol is resolved lazily if not registered yet.
   * @param protocol - The protocol to inspect.
   * @returns Sender constructor name.
   * @throws {HyperClientError} If shutdown has started or the resolved protocol has no sender.
   * @throws Propagates protocol resolution or registration failures.
   */
  public async getSenderName(protocol: HyperProtocolName = "rest"): Promise<string> {
    const resolved = await this.resolveRegisteredProtocol(protocol);
    const sender = resolved.sender;
    if (!sender) {
      throw new HyperClientError(`[HyperCore] Protocol "${protocol}" has no sender (client role).`);
    }
    return sender.constructor.name;
  }

  /**
   * @ru Возвращает имя ресивера протокола (по умолчанию — "rest").
   * Протокол резолвится лениво, если ещё не зарегистрирован.
   * @en Returns the receiver constructor name for a protocol (default "rest").
   * The protocol is resolved lazily if not registered yet.
   * @param protocol - The protocol to inspect.
   * @returns Receiver constructor name.
   * @throws {HyperClientError} If shutdown has started or the resolved protocol has no receiver.
   * @throws Propagates protocol resolution or registration failures.
   */
  public async getReceiverName(protocol: HyperProtocolName = "rest"): Promise<string> {
    const resolved = await this.resolveRegisteredProtocol(protocol);
    const receiver = resolved.receiver;
    if (!receiver) {
      throw new HyperClientError(
        `[HyperCore] Protocol "${protocol}" has no receiver (server role).`,
      );
    }
    return receiver.constructor.name;
  }

  /**
   * @ru Возвращает имя модуля протокола (по умолчанию — "rest"): предпочитает
   * `name`, затем `constructor.name`, затем идентификатор протокола.
   * Протокол резолвится лениво, если ещё не зарегистрирован.
   * @en Returns the protocol module name (default "rest"): prefers `name`, then
   * `constructor.name`, then the protocol identifier.
   * The protocol is resolved lazily if not registered yet.
   * @param protocol - The protocol to inspect.
   * @returns The protocol module display name.
   * @throws {HyperClientError} If shutdown has started.
   * @throws Propagates protocol resolution or registration failures.
   */
  public async getProtocolName(protocol: HyperProtocolName = "rest"): Promise<string> {
    const resolved = await this.resolveRegisteredProtocol(protocol);
    if (resolved.name) return resolved.name;
    const ctor = resolved.constructor;
    return ctor && ctor.name && ctor.name !== "Object" ? ctor.name : String(resolved.protocol);
  }

  /**
   * @ru Регистрирует единый модуль протокола и раскрывает методы его сендера
   * на ядре (например, `core.rest` для REST).
   * @en Registers a unified protocol module and exposes its sender methods on the
   * core (e.g., `core.rest` for REST).
   * @param protocol - The protocol module to register; replaces the previous module for its identifier.
   * @returns This instance for chaining.
   * @throws {HyperClientError} If shutdown has started or the protocol name conflicts with the core API.
   */
  public registerProtocol<P extends HyperProtocolName>(protocol: AnyHyperProtocol<P>): this {
    this.assertActive();
    const protocolName = String(protocol.protocol);
    const namespaces = this as unknown as Record<string, unknown>;
    const isReserved =
      protocolName === "__proto__" ||
      protocolName === "prototype" ||
      protocolName === "constructor" ||
      protocolName in HyperCore.prototype ||
      (protocolName in this && !this.protocolNamespaces.has(protocolName));

    if (isReserved) {
      throw new HyperClientError(
        `[HyperCore] Protocol name "${protocolName}" conflicts with the core API.`,
      );
    }

    for (const [name, owner] of this.flatMethodOwners) {
      if (owner === protocolName) {
        if (
          Object.getOwnPropertyDescriptor(this, name)?.value === this.flatMethodValues.get(name)
        ) {
          delete namespaces[name];
        }
        this.flatMethodValues.delete(name);
        this.flatMethodOwners.delete(name);
        this.generatedFlatMethods.delete(name);
      }
    }
    if (this.protocolNamespaces.has(protocolName)) {
      delete namespaces[protocolName];
      this.protocolNamespaces.delete(protocolName);
    }
    this.registry.register(protocol);

    const methods = protocol.sender?.methods;
    if (methods && typeof methods === "object") {
      const namespace: Record<string, unknown> = Object.create(null);

      for (const name in methods) {
        if (!Object.hasOwn(methods, name)) continue;

        const method = methods[name] as ((...args: unknown[]) => unknown) | undefined;
        if (typeof method !== "function") continue;

        const boundMethod = (...args: unknown[]) => method.apply(methods, [this, ...args]);
        namespace[name] = boundMethod;

        const stillGenerated =
          this.generatedFlatMethods.has(name) &&
          Object.getOwnPropertyDescriptor(this, name)?.value === this.flatMethodValues.get(name);
        if (stillGenerated) {
          namespaces[name] = boundMethod;
          this.flatMethodOwners.set(name, protocolName);
          this.flatMethodValues.set(name, boundMethod);
        } else if (!(name in HyperCore.prototype) && !(name in this)) {
          namespaces[name] = boundMethod;
          this.generatedFlatMethods.add(name);
          this.flatMethodOwners.set(name, protocolName);
          this.flatMethodValues.set(name, boundMethod);
        }
      }

      namespaces[protocolName] = namespace;
      this.protocolNamespaces.add(protocolName);
    }

    return this;
  }

  /**
   * @ru Регистрирует сендер протокола, оборачивая его в модуль протокола.
   * Существующий ресивер того же протокола сохраняется.
   * @en Registers a protocol sender, wrapping it into a protocol module.
   * An existing receiver for the same protocol is preserved.
   * @param sender - The protocol sender to register.
   * @returns This instance for chaining.
   * @throws {HyperClientError} If shutdown has started or the protocol name conflicts with the core API.
   */
  public registerSender<P extends HyperProtocolName>(sender: AnyHyperSender<P>): this {
    const existing = this.registry.get(sender.protocol);
    return this.registerProtocol({
      protocol: sender.protocol,
      sender,
      receiver: existing?.receiver,
    });
  }

  /**
   * @ru Регистрирует ресивер протокола, оборачивая его в модуль протокола.
   * Существующий сендер того же протокола сохраняется.
   * @en Registers a protocol receiver, wrapping it into a protocol module.
   * An existing sender for the same protocol is preserved.
   * @param receiver - The protocol receiver to register.
   * @returns This instance for chaining.
   * @throws {HyperClientError} If shutdown has started or the protocol name conflicts with the core API.
   */
  public registerReceiver<P extends HyperProtocolName>(receiver: AnyHyperReceiver<P>): this {
    const existing = this.registry.get(receiver.protocol);
    return this.registerProtocol({
      protocol: receiver.protocol,
      sender: existing?.sender,
      receiver,
    });
  }

  /**
   * @ru Создаёт ленивый namespace методов протокола: методы доступны ещё до
   * регистрации протокола и резолвятся по требованию при первом вызове.
   * @en Creates a lazy protocol methods namespace: methods are reachable before
   * the protocol is registered and are resolved on first call.
   * @param protocol - The protocol to expose lazily.
   * @returns A Proxy that dispatches method calls to the resolved protocol sender.
   */
  private createLazyNamespace(protocol: HyperProtocolName): Record<string, unknown> {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get: (_target, name) => {
        if (typeof name !== "string" || name === "then") return undefined;
        return (...args: unknown[]) => this.dispatchLazyMethod(protocol, name, args);
      },
    };
    return new Proxy({}, handler);
  }

  /**
   * @ru Разрешает протокол по требованию и вызывает метод `methods`-поверхности
   * его сендера, биндя ядро первым аргументом.
   * @en Resolves the protocol on demand and calls a method on its sender
   * `methods` surface, binding the core as the first argument.
   * @param protocol - The protocol identifier.
   * @param name - The method name on the sender surface.
   * @param args - Arguments forwarded after the core instance.
   * @returns The result of the sender method call.
   * @throws {HyperClientError} If shutdown has started or the protocol has no sender.
   * @throws {TypeError} If the sender has no own callable method with this name.
   * @throws Propagates protocol resolution, registration, or sender method failures.
   */
  private async dispatchLazyMethod(
    protocol: HyperProtocolName,
    name: string,
    args: unknown[],
  ): Promise<unknown> {
    const resolved = await this.resolveRegisteredProtocol(protocol);

    const sender = resolved.sender;
    if (!sender) {
      throw new HyperClientError(`[HyperCore] Protocol "${protocol}" has no sender (client role).`);
    }

    const methods = sender.methods as
      | Record<string, (...callArgs: unknown[]) => unknown>
      | undefined;
    const method = methods && Object.hasOwn(methods, name) ? methods[name] : undefined;
    if (typeof method !== "function") {
      throw new TypeError(`[HyperCore] Protocol "${protocol}" has no method "${name}".`);
    }
    return method.apply(methods, [this, ...args]);
  }

  /**
   * @ru Основной метод диспетчеризации: выбирает сендер по протоколу и выполняет
   * трёхфазный цикл с поддержкой плагинов.
   * @en Main dispatch method: resolves the sender by protocol and runs the three-phase
   * cycle with plugin support.
   * @param req - The universal request envelope.
   * @returns A promise resolving to the normalized universal response.
   * @throws {HyperClientError} If execution starts before running or after shutdown starts, or no sender is available.
   * @throws Rejects with unrecovered pipeline failures, including transport, parser, and plugin errors.
   */
  public send<TOutput = unknown, P extends HyperProtocolName = HyperProtocolName>(
    req: SendRequest<InferProtocolInput<P>, P>,
  ): Promise<UniversalResponse<TOutput>>;
  /**
   * @ru Выполняет запрос с явно заданными типами входа и выхода.
   * @en Sends a request with explicitly specified input and output types.
   * @param req - The universal request envelope.
   * @returns The final response after hooks and settlement callbacks.
   * @throws Rejects with lifecycle errors or unrecovered pipeline failures.
   */
  public send<TInput = unknown, TOutput = unknown, P extends HyperProtocolName = HyperProtocolName>(
    req: SendRequest<TInput, P>,
  ): Promise<UniversalResponse<TOutput>>;
  /**
   * @ru Выбирает путь выполнения по снимку клиентских хуков на момент вызова.
   * @en Selects an execution path using the client hook plan captured at invocation.
   * @param req - The request passed to the selected pipeline.
   * @returns The selected pipeline's promise without an extra forwarding frame.
   * @throws Rejects with lifecycle errors or unrecovered pipeline failures.
   */
  public send<TInput = unknown, TOutput = unknown, P extends string = string>(
    req: SendRequest<TInput, P>,
  ): Promise<UniversalResponse<TOutput>> {
    const hooks = this.clientHooks;
    // Dispatch without an async forwarding frame; each path owns rejection and request lifetime.
    return hooks.request.length === 0 && hooks.response.length === 0 && hooks.error.length === 0
      ? this.sendWithoutClientHooks<TOutput>(req)
      : this.sendWithClientHooks<TOutput>(req, hooks);
  }

  /**
   * @ru Выполняет prepare → send → parse без клиентских хуков, завершая контекст и учёт активных запросов.
   * @en Runs prepare → send → parse without client hooks, settling the context and tracking request lifetime.
   * @param req - The request envelope, including protocol and optional signal.
   * @returns The parsed response after settlement callbacks complete.
   * @throws Rejects with lifecycle, sender resolution, or pipeline failures.
   */
  private async sendWithoutClientHooks<TOutput>(
    req: SendRequest<any, any>,
  ): Promise<UniversalResponse<TOutput>> {
    this.assertRunning();
    const ctx = new DefaultRequestContext(req.signal);
    this.activeRequestCount++;

    try {
      const sender =
        this.registry.get(req.protocol)?.sender ?? (await this.resolveRequestSender(req.protocol));
      this.assertActive();
      const transport =
        this.transports.get(req.protocol) ?? (await this.acquireTransport(req.protocol));
      const prepared = sender.prepare(req, ctx);
      const raw = await sender.send(prepared, transport, ctx);
      const parsed = sender.parse(raw, ctx);
      const response = (isThenable(parsed) ? await parsed : parsed) as UniversalResponse<TOutput>;
      const settlement = ctx.settle(true, response, this.reportSettlementError);
      if (settlement !== undefined) await settlement;
      return response;
    } catch (error) {
      const settlement = ctx.settle(false, error, this.reportSettlementError);
      if (settlement !== undefined) await settlement;
      throw error;
    } finally {
      this.activeRequestCount--;
      if (this.activeRequestCount === 0) {
        const resolve = this.resolveActiveRequestsDrained;
        this.resolveActiveRequestsDrained = undefined;
        resolve?.();
      }
    }
  }

  /**
   * @ru Выполняет клиентский цикл с заменой запроса, коротким ответом и восстановлением через хуки.
   * @en Executes the client cycle with request replacement, response short-circuiting, and hook recovery.
   * @param req - The initial request envelope.
   * @param hooks - The stable hook plan captured for this execution.
   * @returns The final response after settlement callbacks complete.
   * @throws Rejects with lifecycle errors or failures not recovered by error hooks.
   */
  private async sendWithClientHooks<TOutput>(
    req: SendRequest<any, any>,
    hooks: ClientHookPlan,
  ): Promise<UniversalResponse<TOutput>> {
    this.assertRunning();

    const ctx = new DefaultRequestContext(req.signal);
    this.activeRequestCount++;

    try {
      let response: UniversalResponse<TOutput> | undefined;
      let currentReq = req as SendRequest<any, any>;
      let hookRequests: SendRequest<any, any>[] | undefined;
      let recordedHooksEnd = 0;
      let responseHooksStarted = false;

      try {
        if (hooks.request.length > 0) {
          for (let i = 0; i < hooks.request.length; i++) {
            const { plugin, hook: onRequest } = hooks.request[i]!;

            const pending = onRequest.call(plugin, currentReq, this.pluginCtx, ctx);
            const result = isThenable(pending) ? await pending : pending;
            if (result == null) continue;
            if (isUniversalResponse(result)) {
              response = result as UniversalResponse<TOutput>;
              break;
            }
            if (result !== currentReq) {
              if (hooks.response.length > 0 || hooks.error.length > 0) {
                // Pre-sizing avoids backing-store growth when recording request replacements.
                // oxlint-disable-next-line unicorn/no-new-array
                hookRequests ??= new Array(hooks.request.length);
                for (let j = recordedHooksEnd; j <= i; j++) {
                  hookRequests[j] = currentReq;
                }
                recordedHooksEnd = i + 1;
              }
              currentReq = result as SendRequest<any, any>;
            }
            (ctx as { signal?: AbortSignal }).signal = currentReq.signal;
          }
        }

        if (response === undefined) {
          const sender =
            this.registry.get(currentReq.protocol)?.sender ??
            (await this.resolveRequestSender(currentReq.protocol));
          this.assertActive();
          const transport =
            this.transports.get(currentReq.protocol) ??
            (await this.acquireTransport(currentReq.protocol));
          const prepared = sender.prepare(currentReq, ctx);
          const raw = await sender.send(prepared, transport, ctx);
          const parsed = sender.parse(raw, ctx);
          response = (isThenable(parsed) ? await parsed : parsed) as UniversalResponse<TOutput>;
        }

        if (hooks.response.length > 0 && !ctx.isFinalResponse(response)) {
          responseHooksStarted = true;
          const hooked = this.runResponseHooks(response, currentReq, ctx, hooks, hookRequests);
          response = isThenable(hooked) ? await hooked : hooked;
        }
      } catch (error) {
        if (hooks.response.length === 0 && hooks.error.length === 0) throw error;
        response = await this.handleExecuteRequestError<TOutput>(
          error,
          currentReq,
          ctx,
          hooks,
          hookRequests,
          responseHooksStarted,
        );
      }

      const settlement = ctx.settle(true, response, this.reportSettlementError);

      if (settlement !== undefined) {
        await settlement;
      }

      return response;
    } catch (error) {
      const settlement = ctx.settle(false, error, this.reportSettlementError);

      if (settlement !== undefined) {
        await settlement;
      }

      throw error;
    } finally {
      this.activeRequestCount--;

      if (this.activeRequestCount === 0) {
        const resolve = this.resolveActiveRequestsDrained;
        this.resolveActiveRequestsDrained = undefined;
        resolve?.();
      }
    }
  }

  /**
   * @ru Вызывает все серверные error-хуки и сохраняет первый определённый ответ восстановления.
   * @en Calls all server error hooks and retains the first defined recovery response.
   * @param plugins - Plugins in execution order; hook failures are logged.
   * @param error - The error reported to every applicable hook.
   * @param request - The transport request at the point of failure.
   * @param ctx - The server request context.
   * @returns The first recovery response, or undefined.
   */
  private async runServerErrorHooks(
    plugins: HyperPlugin[],
    error: unknown,
    request: TransportRequest,
    ctx: ServerPluginContext,
  ): Promise<TransportResponse | undefined> {
    let recovery: TransportResponse | undefined;

    for (let i = 0; i < plugins.length; i++) {
      const plugin = plugins[i]!;
      if (typeof plugin.onServerError !== "function") continue;

      try {
        const pending = plugin.onServerError(error, request, this.pluginCtx, ctx);
        const result = isThenable(pending) ? await pending : pending;

        if (recovery === undefined && result !== undefined) {
          recovery = result;
        }
      } catch (diagnostic) {
        this.log("error", "[HyperCore] Server error hook failed", diagnostic);
      }
    }

    return recovery;
  }

  /**
   * @ru Ищет первый ответ восстановления во всех error-хуках; response-хуки не запускаются повторно.
   * @en Seeks the first recovery response across all error hooks; response hooks are not replayed.
   * @param err - The original pipeline error.
   * @param currentReq - The latest request, used when no hook-specific request was recorded.
   * @param ctx - The execution context shared with hooks.
   * @param hooks - The execution's hook plan.
   * @param hookRequests - Requests recorded at request-hook boundaries, if replacements occurred.
   * @param responseHooksStarted - Whether response processing has already begun.
   * @returns The recovery response, passed through response hooks only if they had not started.
   * @throws Rethrows err if unrecovered, or a subsequent response-hook failure after notifying error hooks.
   */
  private async handleExecuteRequestError<TOutput>(
    err: unknown,
    currentReq: SendRequest<any, any>,
    ctx: DefaultRequestContext,
    hooks: ClientHookPlan,
    hookRequests: readonly SendRequest<any, any>[] | undefined,
    responseHooksStarted: boolean,
  ): Promise<UniversalResponse<TOutput>> {
    let recovery: UniversalResponse<TOutput> | undefined;

    for (let i = 0; i < hooks.error.length; i++) {
      const { plugin, hook: onError, requestIndex } = hooks.error[i]!;

      try {
        const recovered = await onError.call(
          plugin,
          err,
          hookRequests?.[requestIndex] ?? currentReq,
          this.pluginCtx,
          ctx,
        );

        if (!recovery && recovered != null && isUniversalResponse(recovered)) {
          recovery = recovered as UniversalResponse<TOutput>;
        }
      } catch (hookError) {
        this.log("error", "[HyperCore] Error hook failed", hookError);
      }
    }

    if (recovery) {
      if (responseHooksStarted || hooks.response.length === 0) {
        return recovery;
      }

      try {
        const result = this.runResponseHooks(recovery, currentReq, ctx, hooks, hookRequests);

        return isThenable(result) ? await result : result;
      } catch (responseError) {
        for (let i = 0; i < hooks.error.length; i++) {
          const { plugin, hook: onError, requestIndex } = hooks.error[i]!;

          try {
            await onError.call(
              plugin,
              responseError,
              hookRequests?.[requestIndex] ?? currentReq,
              this.pluginCtx,
              ctx,
            );
          } catch (hookError) {
            this.log("error", "[HyperCore] Error hook failed", hookError);
          }
        }

        throw responseError;
      }
    }

    throw err;
  }

  /**
   * @ru Запрещает запуск операций до окончания инициализации и после начала завершения работы.
   * @en Prevents starting operations before initialization finishes or after shutdown starts.
   * @throws {HyperClientError} Unless the core is running.
   */
  private assertRunning(): void {
    if (this.state === "initializing") {
      throw new HyperClientError(
        "[HyperCore] Operations cannot start during setup initialization.",
      );
    }
    this.assertActive();
  }

  /**
   * @ru Запрещает операции после начала завершения работы, но допускает инициализацию.
   * @en Prevents operations after shutdown starts, but permits initialization.
   * @throws {HyperClientError} If the core is destroying or destroyed.
   */
  private assertActive(): void {
    if (this.isDestroyed) {
      throw new HyperClientError("[HyperCore] Core instance has been destroyed.");
    }
  }

  /**
   * @ru Возвращает регистрацию либо загружает модуль; явная регистрация во время загрузки имеет приоритет.
   * @en Returns a registration or loads its module; explicit registration during loading takes priority.
   * @param protocol - The protocol identifier to resolve.
   * @returns The existing, concurrently registered, or newly loaded module.
   * @throws {HyperClientError} If shutdown has started.
   * @throws Propagates protocol loading or registration failures.
   */
  private async resolveRegisteredProtocol<P extends HyperProtocolName>(
    protocol: P,
  ): Promise<AnyHyperProtocol<P>> {
    this.assertActive();
    const existing = this.registry.get(protocol);
    if (existing) return existing;
    const loaded = await resolveProtocol(protocol);
    this.assertActive();
    // Explicit registration during the import has priority over its late result.
    const registered = this.registry.get(protocol);
    if (registered) return registered;
    this.registerProtocol(loaded);
    return loaded;
  }

  /**
   * @ru Разрешает модуль и извлекает его клиентский сендер.
   * @en Resolves a module and extracts its client sender.
   * @param protocol - The request protocol identifier.
   * @returns The resolved sender.
   * @throws {HyperClientError} If shutdown has started or the module has no sender.
   * @throws Propagates protocol loading or registration failures.
   */
  private async resolveRequestSender(
    protocol: HyperProtocolName,
  ): Promise<HyperSender<any, any, any, any>> {
    const resolved = await this.resolveRegisteredProtocol(protocol);

    const sender = resolved.sender;
    if (!sender) {
      throw new HyperClientError(`[HyperCore] Protocol "${protocol}" has no sender (client role).`);
    }
    return sender;
  }

  /**
   * @ru Применяет response-хуки по порядку, не ожидая фоновые хуки и игнорируя их возвращаемые значения.
   * @en Applies response hooks in order without awaiting background hooks or using their return values.
   * @param initialResponse - The response entering the chain.
   * @param req - The latest request used as a fallback for hooks.
   * @param ctx - The shared request context.
   * @param hooks - The execution's hook plan.
   * @param hookRequests - Optional requests recorded at request-hook boundaries.
   * @returns The transformed response, or a promise when a hook is asynchronous or background work was queued.
   * @throws Propagates non-background hook failures synchronously or through the returned promise.
   */
  private runResponseHooks<TOutput>(
    initialResponse: UniversalResponse<TOutput>,
    req: SendRequest<any, any>,
    ctx: RequestContext,
    hooks: ClientHookPlan,
    hookRequests?: readonly SendRequest<any, any>[],
  ): UniversalResponse<TOutput> | Promise<UniversalResponse<TOutput>> {
    let response = initialResponse;
    let backgroundDispatched = false;

    for (let i = 0; i < hooks.response.length; i++) {
      const entry = hooks.response[i]!;
      const { plugin, hook: onResponse } = entry;

      const hookRequest = hookRequests?.[entry.requestIndex] ?? req;

      if (plugin.mode === "background") {
        this.dispatchBackgroundResponseHook(entry, response, hookRequest, ctx);
        backgroundDispatched = true;
        continue;
      }

      const result = onResponse.call(plugin, response, hookRequest, this.pluginCtx, ctx);

      if (isThenable(result)) {
        return this.continueResponseHooks(result, response, req, ctx, hooks, hookRequests, i + 1);
      }

      if (result != null && isUniversalResponse(result)) {
        response = result as UniversalResponse<TOutput>;
      }
    }

    // Let queued background hooks register cleanup before settlement starts,
    // without waiting for their asynchronous work to finish.
    return backgroundDispatched ? Promise.resolve(response) : response;
  }

  /**
   * @ru Продолжает response-цепочку после первого асинхронного хука без повторного вызова предыдущих.
   * @en Resumes the response chain after its first asynchronous hook without replaying earlier hooks.
   * @param pending - The already invoked hook's result.
   * @param initialResponse - The response before that hook finishes.
   * @param req - The latest request used as a fallback.
   * @param ctx - The shared request context.
   * @param hooks - The execution's hook plan.
   * @param hookRequests - Optional recorded requests for individual hooks.
   * @param startIndex - Index of the next response hook to invoke.
   * @returns The response after all non-background hooks finish.
   * @throws Rejects with pending or subsequent non-background hook failures.
   */
  private async continueResponseHooks<TOutput>(
    pending: Promise<unknown>,
    initialResponse: UniversalResponse<TOutput>,
    req: SendRequest<any, any>,
    ctx: RequestContext,
    hooks: ClientHookPlan,
    hookRequests: readonly SendRequest<any, any>[] | undefined,
    startIndex: number,
  ): Promise<UniversalResponse<TOutput>> {
    let response = initialResponse;

    const firstResult = await pending;

    if (firstResult != null && isUniversalResponse(firstResult)) {
      response = firstResult as UniversalResponse<TOutput>;
    }

    for (let i = startIndex; i < hooks.response.length; i++) {
      const entry = hooks.response[i]!;
      const { plugin, hook: onResponse } = entry;

      const hookRequest = hookRequests?.[entry.requestIndex] ?? req;

      if (plugin.mode === "background") {
        this.dispatchBackgroundResponseHook(entry, response, hookRequest, ctx);
        continue;
      }

      const hookResult = onResponse.call(plugin, response, hookRequest, this.pluginCtx, ctx);

      const result = isThenable(hookResult) ? await hookResult : hookResult;

      if (result != null && isUniversalResponse(result)) {
        response = result as UniversalResponse<TOutput>;
      }
    }

    return response;
  }

  /**
   * @ru Планирует фоновый хук с поверхностной копией ответа и отдельной копией заголовков.
   * @en Schedules a background hook with a shallow response copy and a separate headers copy.
   * @param entry - The hook and its owning plugin.
   * @param response - The response to snapshot; nested data remains shared.
   * @param req - The request passed by reference.
   * @param ctx - The context passed by reference; the hook is not awaited during settlement.
   */
  private dispatchBackgroundResponseHook<TOutput>(
    entry: ClientHookEntry<"onResponse">,
    response: UniversalResponse<TOutput>,
    req: SendRequest<any, any>,
    ctx: RequestContext,
  ): void {
    const { plugin, hook: onResponse } = entry;

    const snapshot = {
      ...response,
      headers: { ...response.headers },
    };

    void Promise.resolve()
      .then(() => onResponse.call(plugin, snapshot, req, this.pluginCtx, ctx))
      .catch((err: unknown) => this.reportBackgroundPluginError(err));
  }

  /**
   * @ru Передаёт фоновую ошибку пользовательскому onError либо логирует её при отсутствии или сбое обработчика.
   * @en Passes a background error to custom onError, or logs it if the handler is absent or throws.
   * @param err - The background hook failure; onError is invoked without awaiting its result.
   */
  private reportBackgroundPluginError(err: unknown): void {
    const customOnError = (this.config as Record<string, unknown>).onError;
    if (typeof customOnError === "function") {
      try {
        (customOnError as (error: unknown) => void)(err);
        return;
      } catch (handlerError) {
        this.log("error", "[HyperCore] Background error handler failed", handlerError);
      }
    }
    this.log("error", "[HyperCore] Background plugin error", err);
  }

  /**
   * @ru Использует пользовательский логгер или консоль, подавляя ошибки диагностики.
   * @en Uses the configured logger or console while suppressing diagnostic failures.
   * @param level - Severity; console output below error requires verbose mode.
   * @param message - The diagnostic message.
   * @param meta - Optional diagnostic details.
   */
  private log(level: "debug" | "info" | "warn" | "error", message: string, meta?: unknown): void {
    try {
      if (this.config.logger) {
        this.config.logger(level, message, meta);
        return;
      }
      if (!this.config.verbose && level !== "error") return;
      const output = level === "debug" ? console.debug : console[level];
      output(message, meta);
    } catch {
      // Diagnostics must never interrupt lifecycle cleanup.
    }
  }

  /**
   * @ru Атомарно получает транспорт для конкретного протокола и удерживает
   * каждый физический экземпляр ровно один раз за время жизни ядра.
   * @en Atomically acquires a transport for a protocol and retains each physical
   * instance exactly once for the lifetime of this core.
   * @param protocol - The requested client protocol; defaults to rest.
   * @returns A retained transport, reusing the protocol's pending resolution when available.
   * @throws {HyperClientError} If shutdown has started or the transport does not support the protocol.
   * @throws Propagates transport resolution failures.
   */
  private async acquireTransport(protocol: HyperProtocolName = "rest"): Promise<HyperTransport> {
    if (this.isDestroyed) {
      throw new HyperClientError(
        "[HyperCore] Cannot acquire transport on a destroyed core instance.",
      );
    }

    const existing = this.transports.get(protocol);
    if (existing) return existing;

    let pending = this.transportPromises.get(protocol);
    if (!pending) {
      pending = this.resolveAndRetainTransport(protocol);
      let tracked!: Promise<HyperTransport>;
      tracked = pending.catch((err: unknown) => {
        if (this.transportPromises.get(protocol) === tracked) {
          this.transportPromises.delete(protocol);
        }
        throw err;
      });
      this.transportPromises.set(protocol, tracked);
      pending = tracked;
    }

    const transport = await pending;
    if (this.isDestroyed) {
      throw new HyperClientError(
        "[HyperCore] Core instance was destroyed while resolving transport.",
      );
    }

    return transport;
  }

  /**
   * @ru Получает один транспорт, поддерживающий все запрошенные протоколы.
   * Это позволяет открыть один listener на порт для REST и gRPC.
   * @en Acquires one transport supporting every requested protocol. This lets
   * REST and gRPC share a single listener on one port.
   * @param protocols - All protocols required by the listener.
   * @returns A compatible retained transport; concurrent requests for the same protocol set share resolution.
   * @throws {HyperClientError} If shutdown has already started or the resolved transport is incompatible.
   * @throws Propagates transport resolution failures.
   */
  private async acquireListenTransport(
    protocols: readonly HyperProtocolName[],
  ): Promise<HyperTransport> {
    if (this.isDestroyed) {
      throw new HyperClientError(
        "[HyperCore] Cannot acquire transport on a destroyed core instance.",
      );
    }

    for (const transport of this.listenTransports.values()) {
      if (this.transportSupportsAll(transport, protocols)) return transport;
    }

    const key = JSON.stringify([...protocols].sort());
    let pending = this.multiListenTransportPromises.get(key);
    if (!pending) {
      let tracked!: Promise<HyperTransport>;
      tracked = this.resolveListenTransport(protocols).finally(() => {
        if (this.multiListenTransportPromises.get(key) === tracked) {
          this.multiListenTransportPromises.delete(key);
        }
      });
      this.multiListenTransportPromises.set(key, tracked);
      pending = tracked;
    }

    return pending;
  }

  /**
   * @ru Выбирает серверный транспорт и удерживает его для каждого запрошенного протокола.
   * @en Selects a server transport and retains it for each requested protocol.
   * @param protocols - Protocols the transport must support together.
   * @returns The fixed listening transport or a transport resolved with requireListen enabled.
   * @throws {HyperClientError} If the transport does not support all requested protocols.
   * @throws Propagates transport resolution failures.
   */
  private async resolveListenTransport(
    protocols: readonly HyperProtocolName[],
  ): Promise<HyperTransport> {
    const { protocols: _, ...transportConfig } = this.config;
    const transport =
      this.fixedTransport && typeof this.fixedTransport.listen === "function"
        ? this.fixedTransport
        : await resolveTransportForProtocols(protocols, {
            ...transportConfig,
            cacheKey: this.config,
            customTransport: this.fixedTransport ?? this.config.customTransport,
            requireListen: true,
            logger: this.config.logger,
            verbose: this.config.verbose,
          });

    if (!this.transportSupportsAll(transport, protocols)) {
      throw new HyperClientError(
        `[HyperCore] Transport "${transport.constructor.name}" does not support protocols ${protocols.map((protocol) => `"${protocol}"`).join(", ")}.`,
      );
    }

    for (const protocol of protocols) {
      this.retainResolvedTransport(protocol, transport, true);
    }
    return transport;
  }

  /**
   * @ru Проверяет supports() либо список protocols; отсутствие обоих считается поддержкой.
   * @en Checks supports() or the protocols list; absence of both is treated as support.
   * @param transport - The transport to inspect; listen() itself is not checked.
   * @param protocols - The required protocol identifiers.
   * @returns Whether every protocol passes the capability check.
   * @throws Propagates errors from transport.supports().
   */
  private transportSupportsAll(
    transport: HyperTransport,
    protocols: readonly HyperProtocolName[],
  ): boolean {
    return protocols.every((protocol) =>
      typeof transport.supports === "function"
        ? transport.supports(protocol)
        : (transport.protocols?.includes(protocol) ?? true),
    );
  }

  /**
   * @ru Выбирает единственный протокол либо проверяет gRPC content-type, raw.protocol и резервный REST.
   * @en Selects the sole protocol, or checks gRPC content-type, raw.protocol, and the REST fallback.
   * @param protocols - Protocols enabled for this listener.
   * @param raw - The incoming transport request.
   * @returns The selected protocol, or undefined when no routing rule matches.
   */
  private routeServerRequest(
    protocols: readonly HyperProtocolName[],
    raw: TransportRequest,
  ): HyperProtocolName | undefined {
    if (protocols.length === 1) return protocols[0];
    const contentType = getRequestHeader(raw.headers, "content-type") ?? "";
    if (contentType.startsWith("application/grpc") && protocols.includes("grpc")) {
      return "grpc";
    }
    if (raw.protocol && protocols.includes(raw.protocol)) return raw.protocol;
    if (protocols.includes("rest")) return "rest";
    return undefined;
  }

  /**
   * @ru Выбирает клиентский транспорт, проверяет совместимость и удерживает экземпляр.
   * @en Selects a client transport, checks compatibility, and retains the instance.
   * @param protocol - The requested client protocol.
   * @returns The fixed or resolved transport recorded for this protocol.
   * @throws {HyperClientError} If the transport does not support the requested protocol.
   * @throws Propagates transport resolution or capability-check failures.
   */
  private async resolveAndRetainTransport(protocol: HyperProtocolName): Promise<HyperTransport> {
    const { protocols: _, ...transportConfig } = this.config;
    const transport = this.fixedTransport
      ? this.fixedTransport
      : await resolveTransport(protocol, {
          ...transportConfig,
          cacheKey: this.config,
          customTransport: this.fixedTransport ?? this.config.customTransport,
          requireListen: false,
          logger: this.config.logger,
          verbose: this.config.verbose,
        });
    const supportsProtocol =
      typeof transport.supports === "function"
        ? transport.supports(protocol)
        : (transport.protocols?.includes(protocol) ?? true);

    if (!supportsProtocol) {
      throw new HyperClientError(
        `[HyperCore] Transport "${transport.constructor.name}" does not support protocol "${protocol}".`,
      );
    }

    return this.retainResolvedTransport(protocol, transport);
  }

  /**
   * @ru Один раз удерживает физический экземпляр на ядро и записывает его в карту нужной роли.
   * @en Retains a physical instance once per core and records it in the selected role's map.
   * @param protocol - The protocol associated with this transport.
   * @param transport - The already resolved transport; capabilities are not checked here.
   * @param requireListen - Whether to record a server transport rather than a client transport.
   * @returns The same transport instance.
   */
  private retainResolvedTransport(
    protocol: HyperProtocolName,
    transport: HyperTransport,
    requireListen = false,
  ): HyperTransport {
    if (!this.retainedTransports.has(transport)) {
      retainTransport(transport);
      this.retainedTransports.add(transport);
    }

    (requireListen ? this.listenTransports : this.transports).set(protocol, transport);
    return transport;
  }

  /**
   * @ru Запускает сервер для одного или нескольких протоколов, связывая транспорт, ресиверы и
   * обработчик приложения в цепочку receive → handle → respond.
   * @en Starts a server for one or more protocols, wiring the transport, receivers, and
   * application handler into the receive → handle → respond pipeline.
   * @template P - The protocol identifier.
   * @param options - The server listen options.
   * @returns A promise resolving to the transport server handle.
   * @throws {HyperClientError} If the core is not running, protocols are missing, required server capabilities are absent, or shutdown overtakes startup.
   * @throws Propagates protocol resolution and transport listen failures.
   */
  public async listen<P extends HyperProtocolName = HyperProtocolName>(
    options: HyperServerListenOptions<P>,
  ): Promise<TransportServer> {
    this.assertRunning();
    const pending = this.startListening(options);
    this.pendingListeners.add(pending);
    try {
      return await pending;
    } finally {
      this.pendingListeners.delete(pending);
    }
  }

  /**
   * @ru Разрешает серверные зависимости, строит конвейер запросов и отслеживает открытый listener.
   * @en Resolves server dependencies, builds the request pipeline, and tracks the opened listener.
   * @param options - Listener options; a non-empty protocols list takes precedence over protocol.
   * @returns A tracked handle whose repeated close calls share a single promise.
   * @throws {HyperClientError} For missing protocols, unsupported transport or receiver roles, or shutdown during startup.
   * @throws Propagates protocol resolution and transport startup failures.
   */
  private async startListening<P extends HyperProtocolName>(
    options: HyperServerListenOptions<P>,
  ): Promise<TransportServer> {
    const requested = options.protocols?.length
      ? options.protocols
      : options.protocol
        ? [options.protocol]
        : [];
    if (requested.length === 0) {
      throw new HyperClientError(
        "[HyperCore] listen() requires a protocol or a non-empty protocols array.",
      );
    }
    const protocols = [...new Set(requested)];

    const transport = await this.acquireListenTransport(protocols);

    if (typeof transport.listen !== "function") {
      throw new HyperClientError(
        `[HyperCore] Transport "${transport.constructor.name}" does not support listen() (server role).`,
      );
    }

    const resolvedProtocols = await Promise.all(
      protocols.map((protocol) => this.resolveRegisteredProtocol(protocol)),
    );
    const receivers = new Map<HyperProtocolName, AnyHyperReceiver>();
    for (let i = 0; i < protocols.length; i++) {
      const receiver = resolvedProtocols[i]?.receiver;
      if (!receiver) {
        throw new HyperClientError(
          `[HyperCore] Protocol "${protocols[i]}" has no receiver (server role).`,
        );
      }
      receivers.set(protocols[i]!, receiver);
    }

    const handler = options.handler as
      | ((request: unknown, ctx: ServerRequestContext) => unknown)
      | undefined;
    const route = options.route;

    /**
     * @ru Выполняет серверные settlement-хуки по порядку, логируя их ошибки, затем выдаёт исход.
     * @en Runs server settlement hooks in order, logging their failures, then exposes the outcome.
     * @param outcome - The final server response or error.
     * @param request - The request visible to settlement hooks.
     * @param ctx - The resolved server context.
     * @param plugins - The request's plugin list.
     * @param startIndex - The next plugin index when resuming after an asynchronous hook.
     * @returns The successful response, or a promise when hooks are asynchronous.
     * @throws The outcome error after hooks complete if outcome.ok is false.
     */
    const settleServerRequest = (
      outcome: ServerRequestOutcome,
      request: TransportRequest,
      ctx: ResolvedServerRequestContext,
      plugins: HyperPlugin[],
      startIndex = 0,
    ): TransportResponse | Promise<TransportResponse> => {
      for (let i = startIndex; i < plugins.length; i++) {
        const plugin = plugins[i]!;
        try {
          if (typeof plugin.onServerSettled !== "function") continue;
          const pending = plugin.onServerSettled(outcome, request, this.pluginCtx, ctx);
          if (isThenable(pending)) {
            return Promise.resolve(pending)
              .catch((error: unknown) => {
                this.log("error", "[HyperCore] Server settlement hook failed", error);
              })
              .then(() => settleServerRequest(outcome, request, ctx, plugins, i + 1));
          }
        } catch (error) {
          this.log("error", "[HyperCore] Server settlement hook failed", error);
        }
      }
      if (!outcome.ok) throw outcome.error;
      return outcome.response;
    };

    /**
     * @ru Последовательно применяет серверные response-хуки, сохраняя ответ при undefined.
     * @en Applies server response hooks sequentially, retaining the response for undefined results.
     * @param response - The current response.
     * @param request - The request visible to response hooks.
     * @param ctx - The resolved server context.
     * @param plugins - The request's plugin list.
     * @param startIndex - The next plugin index to process.
     * @returns The transformed response, or a promise once a hook becomes asynchronous.
     * @throws Propagates response-hook failures synchronously or via promise rejection.
     */
    const runServerResponses = (
      response: TransportResponse,
      request: TransportRequest,
      ctx: ResolvedServerRequestContext,
      plugins: HyperPlugin[],
      startIndex = 0,
    ): TransportResponse | Promise<TransportResponse> => {
      for (let i = startIndex; i < plugins.length; i++) {
        const plugin = plugins[i]!;
        if (typeof plugin.onServerResponse !== "function") continue;
        const result = plugin.onServerResponse(response, request, this.pluginCtx, ctx);
        if (isThenable(result)) {
          return Promise.resolve(result).then((next) =>
            runServerResponses(next === undefined ? response : next, request, ctx, plugins, i + 1),
          );
        }
        if (result !== undefined) response = result;
      }
      return response;
    };

    /**
     * @ru Восстанавливает серверный ответ через error-хуки и завершает запрос без повторного запуска response-цепочки.
     * @en Recovers through server error hooks and settles without replaying an already started response chain.
     * @param error - The pipeline failure to report.
     * @param request - The current transport request.
     * @param ctx - The resolved server context.
     * @param plugins - The request's plugin list.
     * @param responseHooksStarted - Whether the response chain has already begun.
     * @returns The recovered response after settlement hooks finish.
     * @throws Rejects with the original unrecovered error or a failure processing the recovery response.
     */
    const recoverServerRequest = async (
      error: unknown,
      request: TransportRequest,
      ctx: ResolvedServerRequestContext,
      plugins: HyperPlugin[],
      responseHooksStarted: boolean,
    ): Promise<TransportResponse> => {
      const recovery = await this.runServerErrorHooks(plugins, error, request, ctx);
      let outcome: ServerRequestOutcome;
      if (recovery === undefined) outcome = { ok: false, error };
      else if (responseHooksStarted) outcome = { ok: true, response: recovery };
      else {
        try {
          const pending = runServerResponses(recovery, request, ctx, plugins);
          const response = isThenable(pending) ? await pending : pending;
          outcome = { ok: true, response };
        } catch (responseError) {
          await this.runServerErrorHooks(plugins, responseError, request, ctx);
          outcome = { ok: false, error: responseError };
        }
      }
      return settleServerRequest(outcome, request, ctx, plugins);
    };

    /**
     * @ru Ожидает асинхронный этап и продолжает серверный конвейер либо запускает восстановление.
     * @en Awaits an asynchronous stage and resumes the server pipeline or starts recovery.
     * @param pending - The already invoked stage's result.
     * @param currentRequest - The request to retain or replace after a request hook.
     * @param receiver - The selected protocol receiver.
     * @param ctx - The context whose signal follows request replacements.
     * @param plugins - The request's plugin list.
     * @param nextStage - Resume stage: 0 request hooks, 1 handling, 2 responding, 3 response hooks.
     * @param nextIndex - The next plugin index when resuming request hooks.
     * @returns The final response after continuation or recovery.
     * @throws Rejects with an unrecovered pipeline error.
     */
    const resumeServerHooks = (
      pending: Promise<unknown>,
      currentRequest: TransportRequest,
      receiver: AnyHyperReceiver,
      ctx: ResolvedServerRequestContext,
      plugins: HyperPlugin[],
      nextStage: number,
      nextIndex = 0,
    ): Promise<TransportResponse> =>
      Promise.resolve(pending).then(
        (result) => {
          if (nextStage === 0 && result !== undefined) {
            currentRequest = result as TransportRequest;
            (ctx as { signal?: AbortSignal }).signal = currentRequest.signal;
          }
          return runWithServerHooks(
            currentRequest,
            receiver,
            ctx,
            plugins,
            nextStage,
            nextIndex,
            result,
          );
        },
        (error: unknown) => recoverServerRequest(error, currentRequest, ctx, plugins, false),
      );

    /**
     * @ru Выполняет серверный конвейер синхронно до первого thenable и продолжает с сохранённого этапа.
     * @en Runs the server pipeline synchronously until a thenable and resumes from the saved stage.
     * @param raw - The current transport request.
     * @param receiver - The selected protocol receiver.
     * @param ctx - The resolved context shared with stages and hooks.
     * @param plugins - The request's plugin list.
     * @param stage - Starting stage: 0 request hooks/receive, 1 handle, 2 respond, 3 response hooks.
     * @param startIndex - The next request-hook plugin index for stage 0.
     * @param value - The preceding stage's result when resuming.
     * @returns The settled response, or a promise for asynchronous work or recovery.
     * @throws Propagates an unrecovered failure through the returned promise.
     */
    // Resume at the first asynchronous stage without replaying hooks or receiver calls.
    const runWithServerHooks = (
      raw: TransportRequest,
      receiver: AnyHyperReceiver,
      ctx: ResolvedServerRequestContext,
      plugins: HyperPlugin[],
      stage = 0,
      startIndex = 0,
      value?: unknown,
    ): TransportResponse | Promise<TransportResponse> => {
      let currentRequest = raw;
      let responseHooksStarted = false;
      try {
        if (stage === 0) {
          for (let i = startIndex; i < plugins.length; i++) {
            const plugin = plugins[i]!;
            if (typeof plugin.onServerRequest !== "function") continue;
            const result = plugin.onServerRequest(currentRequest, this.pluginCtx, ctx);
            if (isThenable(result)) {
              return resumeServerHooks(result, currentRequest, receiver, ctx, plugins, 0, i + 1);
            }
            if (result !== undefined) {
              currentRequest = result;
              (ctx as { signal?: AbortSignal }).signal = currentRequest.signal;
            }
          }
          const received = receiver.receive(currentRequest, ctx);
          if (isThenable(received)) {
            return resumeServerHooks(received, currentRequest, receiver, ctx, plugins, 1);
          }
          value = received;
          stage = 1;
        }
        if (stage === 1) {
          const handled = handler ? handler(value, ctx) : receiver.handle(value, ctx);
          if (isThenable(handled)) {
            return resumeServerHooks(handled, currentRequest, receiver, ctx, plugins, 2);
          }
          value = handled;
          stage = 2;
        }
        if (stage === 2) {
          const response = receiver.respond(value, ctx);
          if (isThenable(response)) {
            return resumeServerHooks(response, currentRequest, receiver, ctx, plugins, 3);
          }
          value = response;
        }
        responseHooksStarted = true;
        const pending = runServerResponses(
          value as TransportResponse,
          currentRequest,
          ctx,
          plugins,
        );
        if (isThenable(pending)) {
          return Promise.resolve(pending).then(
            (response) => settleServerRequest({ ok: true, response }, currentRequest, ctx, plugins),
            (error: unknown) => recoverServerRequest(error, currentRequest, ctx, plugins, true),
          );
        }
        value = pending;
      } catch (error) {
        return recoverServerRequest(error, currentRequest, ctx, plugins, responseHooksStarted);
      }
      return settleServerRequest(
        { ok: true, response: value as TransportResponse },
        currentRequest,
        ctx,
        plugins,
      );
    };

    /**
     * @ru Продолжает путь без серверных хуков после асинхронного receive.
     * @en Continues the hook-free server path after an asynchronous receive.
     * @param received - The receive result to await.
     * @param receiver - The selected receiver used for default handling and responding.
     * @param ctx - The resolved server context.
     * @returns The transport response after handling and serialization.
     * @throws Rejects with receive, handler, or respond failures.
     */
    const continueWithoutServerHooks = async (
      received: unknown,
      receiver: AnyHyperReceiver,
      ctx: ResolvedServerRequestContext,
    ): Promise<TransportResponse> => {
      const request = await received;
      const handled = handler ? handler(request, ctx) : receiver.handle(request, ctx);
      const response = isThenable(handled) ? await handled : handled;
      return receiver.respond(response, ctx);
    };

    /**
     * @ru Маршрутизирует запрос до хуков и выбирает серверный конвейер с хуками или без них.
     * @en Routes before hooks and selects the hooked or hook-free server pipeline.
     * @param raw - The incoming transport request.
     * @returns A transport response, or a 415 response when no configured receiver matches.
     * @throws Rejects with routing errors or unrecovered pipeline failures.
     */
    const onRequest = (raw: TransportRequest): Promise<TransportResponse> => {
      try {
        const protocol = route?.(raw) ?? this.routeServerRequest(protocols, raw);
        const receiver = protocol ? receivers.get(protocol) : undefined;
        if (!receiver) {
          return Promise.resolve(unsupportedProtocolResponse(protocols));
        }
        const ctx = createServerRequestContext(raw, protocol!);
        const plugins = this.plugins;
        if (hasServerHooks(plugins)) {
          return Promise.resolve(runWithServerHooks(raw, receiver, ctx, plugins));
        }
        const received = receiver.receive(raw, ctx);
        if (isThenable(received)) {
          return continueWithoutServerHooks(received, receiver, ctx);
        }
        const handled = handler ? handler(received, ctx) : receiver.handle(received, ctx);
        if (isThenable(handled)) {
          return Promise.resolve(handled).then((response) => receiver.respond(response, ctx));
        }
        return Promise.resolve(receiver.respond(handled, ctx));
      } catch (error) {
        return Promise.reject(error);
      }
    };

    const server = await transport.listen!({
      host: options.host,
      port: options.port,
      signal: options.signal,
      signaling: options.signaling,
      onRequest,
    });

    if (this.isDestroyed) {
      await server.close();
      throw new HyperClientError(
        "[HyperCore] Core instance was destroyed while starting the server.",
      );
    }

    let closing: Promise<void> | undefined;
    const tracked: TransportServer = {
      /**
       * @ru Закрывает сервер однократно и удаляет его из учёта после успешного закрытия.
       * @en Closes the server once and removes it from tracking after successful closure.
       * @returns The cached close promise, including any rejection.
       * @throws Rejects if the underlying server close fails.
       */
      close: () => {
        closing ??= Promise.resolve()
          .then(() => server.close())
          .then(() => {
            this.servers.delete(tracked);
          });
        return closing;
      },
    };
    this.servers.add(tracked);
    return tracked;
  }

  /**
   * @ru Создаёт ядро асинхронно, загружая модули плагинов до вызова конструктора.
   * @en Creates a core asynchronously, resolving plugin module paths before construction.
   * @param config - Core options, including plugin instances or module paths.
   * @returns A core with the resolved plugins registered.
   * @throws {HyperClientError} For invalid plugin exports or constructor validation failures.
   * @throws Propagates module import and plugin initialization failures.
   */
  public static async create(config: Partial<HyperClientOptions> = {}): Promise<HyperCore> {
    const plugins = config.plugins;
    if (!plugins?.some((plugin) => typeof plugin === "string")) {
      return new HyperCore(config);
    }

    const resolvedPlugins: HyperPlugin[] = [];
    for (const plugin of plugins) {
      if (typeof plugin !== "string") {
        resolvedPlugins.push(plugin);
        continue;
      }
      const module = await dynamicImport(plugin);
      const candidate = module.default ?? module.plugin;
      if (!candidate || typeof candidate !== "object") {
        throw new HyperClientError(
          `[HyperCore] Plugin module "${plugin}" must export a plugin object as default or "plugin".`,
        );
      }
      resolvedPlugins.push(candidate as HyperPlugin);
    }

    return new HyperCore({ ...config, plugins: resolvedPlugins });
  }

  /**
   * @ru Регистрирует плагин по фазе и сохраняет снимок клиентских хуков после setup.
   * Повторная регистрация того же экземпляра ничего не меняет; enabled проверяется после валидации.
   * @en Registers a plugin by phase and snapshots its client hooks after setup.
   * Reusing the same instance is a no-op; enabled is checked after validation.
   * @param plugin - The plugin instance to register.
   * @returns This instance for chaining, including when the plugin is disabled.
   * @throws {HyperClientError} If shutdown has started, the name is duplicated, ownership conflicts, or a shared plugin defines setup.
   * @throws Propagates enabled predicate and setup failures.
   */
  public use(plugin: HyperPlugin): this {
    this.assertActive();

    if (this.plugins.includes(plugin)) return this;

    if (this.plugins.some((existing) => existing.name === plugin.name)) {
      throw new HyperClientError(`[HyperCore] Plugin "${plugin.name}" is already registered.`);
    }

    const owner = pluginOwners.get(plugin);
    if (!plugin.shared && owner && owner !== this) {
      throw new HyperClientError(
        "[HyperCore] Plugin instances cannot be shared across cores. Supply a fresh instance.",
      );
    }

    if (plugin.shared && plugin.setup) {
      throw new HyperClientError("[HyperCore] Shared stateless plugins cannot define setup().");
    }

    const enabled = plugin.enabled ? plugin.enabled(this.config) : true;
    if (!enabled) return this;

    plugin.setup?.(this.pluginCtx);

    const onRequest = plugin.onRequest;
    const onResponse = plugin.onResponse;
    const onError = plugin.onError;

    const hooks: PluginHookSnapshot = {
      onRequest: typeof onRequest === "function" ? onRequest : undefined,
      onResponse: typeof onResponse === "function" ? onResponse : undefined,
      onError: typeof onError === "function" ? onError : undefined,
    };

    this.pluginHooks.set(plugin, hooks);

    if (!plugin.shared) pluginOwners.set(plugin, this);

    this.plugins = [...this.plugins, plugin].sort(
      (a, b) => (PLUGIN_PHASE_ORDER[a.phase ?? ""] ?? 0) - (PLUGIN_PHASE_ORDER[b.phase ?? ""] ?? 0),
    );

    const request: ClientHookEntry<"onRequest">[] = [];
    const response: ClientHookEntry<"onResponse">[] = [];
    const error: ClientHookEntry<"onError">[] = [];
    for (const registered of this.plugins) {
      const snapshot = this.pluginHooks.get(registered)!;
      const requestIndex = snapshot.onRequest ? request.length : -1;
      if (snapshot.onRequest)
        request.push({ plugin: registered, hook: snapshot.onRequest, requestIndex });
      if (snapshot.onResponse)
        response.push({ plugin: registered, hook: snapshot.onResponse, requestIndex });
      if (snapshot.onError)
        error.push({ plugin: registered, hook: snapshot.onError, requestIndex });
    }
    // Publish a new plan; requests already in flight retain their original callbacks and order.
    this.clientHooks = { request, response, error };

    return this;
  }

  /**
   * @ru Создаёт ядро с переопределёнными настройками, разделяя фиксированный транспорт и
   * существующие клиентские transport-promises, если не задан новый customTransport.
   * @en Creates a core with overridden options, sharing the fixed transport and existing
   * client transport promises unless a new customTransport is supplied.
   * @param options - Shallow configuration overrides; non-shared plugins need fresh instances or factories.
   * @returns A new IHyperCore instance with its own lifecycle and registry.
   * @throws {HyperClientError} If shutdown has started or the new core fails validation, including inherited plugin ownership.
   * @throws Propagates plugin initialization failures.
   */
  public extend(options: Partial<HyperClientOptions>): IHyperCore {
    this.assertActive();
    const transport = options.customTransport ?? this.fixedTransport ?? undefined;
    const sharedTransports = options.customTransport ? undefined : this.transportPromises;
    return new HyperCore({ ...this.config, ...options }, transport, sharedTransports);
  }

  /**
   * @ru Создаёт ядро на основе настроек без передачи transport-promises и без наследования customTransport.
   * Вложенные настройки копируются поверхностно; экземпляры плагинов не клонируются.
   * @en Creates a core from these options without forwarding transport promises or inheriting customTransport.
   * Nested options are copied shallowly; plugin instances are not cloned.
   * @param options - Overrides, optionally including a new customTransport and fresh non-shared plugins.
   * @returns A new IHyperCore instance that resolves its own transports.
   * @throws {HyperClientError} If shutdown has started or the new core fails validation, including inherited plugin ownership.
   * @throws Propagates plugin initialization failures.
   */
  public create(options: Partial<HyperClientOptions>): IHyperCore {
    this.assertActive();
    const base: Partial<HyperClientOptions> = { ...this.config };
    delete base.customTransport;
    return new HyperCore({ ...base, ...options });
  }

  /**
   * @ru Завершает работу ядра и освобождает ресурсы. При graceful-завершении
   * ожидает активные клиентские запросы, затем закрывает серверы и освобождает транспорты.
   * Дренирование серверных запросов определяется реализацией `TransportServer.close()`.
   * @en Shuts down the core and releases resources. Graceful shutdown waits for active
   * client requests before closing servers and releasing transports. Server-request
   * draining is defined by the `TransportServer.close()` implementation.
   * @param graceful - Whether to await active client requests and prefer transport.close(); false prefers transport.destroy().
   * @returns The shared shutdown promise; the first call selects the shutdown mode. Resource close failures are caught.
   * @throws {HyperClientError} Rejects if called during setup initialization.
   */
  public destroy(graceful = true): Promise<void> {
    if (this.state === "initializing") {
      return Promise.reject(
        new HyperClientError("[HyperCore] Cannot destroy during setup initialization."),
      );
    }
    if (!this.destroyPromise) {
      this.destroyPromise = this.performDestroy(graceful);
    }
    return this.destroyPromise;
  }

  /**
   * @ru Останавливает ядро, ожидает создаваемые listener-ы и транспорты, освобождает удержания.
   * Общие транспорты закрываются только после последнего удержания; ошибки закрытия не прерывают очистку.
   * @en Stops the core, awaits pending listeners and transports, and releases holds.
   * Shared transports close only after their last hold; close failures do not interrupt cleanup.
   * @param graceful - Whether to drain active client requests and prefer graceful transport closure.
   * @returns A promise resolving once tracked resources have been processed and the core is destroyed.
   */
  private async performDestroy(graceful: boolean): Promise<void> {
    this.state = "destroying";
    if (graceful && this.activeRequestCount > 0) {
      await new Promise<void>((resolve) => {
        this.resolveActiveRequestsDrained = resolve;
      });
    }

    await Promise.allSettled(this.pendingListeners);
    for (const server of this.servers) {
      try {
        await server.close();
      } catch {
        // Continue releasing the remaining resources.
      }
    }
    this.servers.clear();

    await Promise.allSettled([
      ...this.transportPromises.values(),

      ...this.multiListenTransportPromises.values(),
    ]);
    this.transportPromises.clear();
    this.transports.clear();

    this.listenTransports.clear();
    this.multiListenTransportPromises.clear();

    const transports = [...this.retainedTransports];
    this.retainedTransports.clear();

    for (const transport of transports) {
      if (releaseTransport(transport) > 0) continue;

      evictCachedTransport(transport);

      try {
        if (graceful && typeof transport.close === "function") {
          await transport.close();
        } else if (typeof transport.destroy === "function") {
          await transport.destroy();
        } else if (typeof transport.close === "function") {
          await transport.close();
        }
      } catch (err) {
        this.log("error", "[HyperCore] Error closing transport during destroy", err);
      }
    }
    this.state = "destroyed";
  }
}
