import type { AnyHyperSender, AnyHyperProtocol, AnyHyperReceiver, InferProtocolInput, HyperClientOptions, HyperPlugin, HyperProtocol, HyperProtocols, HyperReceiver, HyperSender, HyperServerListenOptions, HyperTransport, IHyperCore, HyperProtocolName, SendRequest, TransportServer, UniversalResponse } from "@hyperttp/types";
/**
 * @ru Дополняет тип ядра методами протоколов через слияние деклараций.
 * @en Augments the core type with protocol methods through declaration merging.
 */
export interface HyperCore extends HyperProtocols {
}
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
export declare class HyperCore implements IHyperCore {
    readonly config: HyperClientOptions;
    private readonly registry;
    private readonly pluginCtx;
    private plugins;
    private readonly pluginHooks;
    private readonly servers;
    private readonly pendingListeners;
    private readonly flatMethodOwners;
    private readonly flatMethodValues;
    private readonly protocolNamespaces;
    private readonly generatedFlatMethods;
    private readonly transportPromises;
    private readonly transports;
    private readonly listenTransports;
    private readonly multiListenTransportPromises;
    private readonly retainedTransports;
    private readonly fixedTransport;
    private destroyPromise;
    private state;
    private activeRequestCount;
    private resolveActiveRequestsDrained?;
    private clientHooks;
    /**
     * @ru Сообщает об ошибке обработчика завершения через безопасный логгер ядра.
     * @en Reports a settlement callback failure through the core's guarded logger.
     * @param error - The callback failure.
     */
    private readonly reportSettlementError;
    /**
     * @ru Показывает, что завершение работы уже началось или закончено.
     * @en Indicates that shutdown has started or completed.
     * @returns Whether new active-core operations must be rejected.
     */
    private get isDestroyed();
    /**
     * @ru Синхронно объединяет настройки, регистрирует протоколы и плагины и создаёт ленивые пространства методов.
     * @en Synchronously merges options, registers protocols and plugins, and creates lazy method namespaces.
     * @param config - Overrides for core defaults; retry options are merged separately.
     * @param transport - Optional fixed transport retained by this core.
     * @param sharedTransportPromises - Pending or resolved client transports inherited by extend().
     * @throws {HyperClientError} For protocol name conflicts, plugin module paths, or invalid plugin ownership or registration.
     * @throws Propagates plugin factory, enabled predicate, and setup failures.
     */
    constructor(config?: Partial<HyperClientOptions>, transport?: HyperTransport, sharedTransportPromises?: ReadonlyMap<HyperProtocolName, Promise<HyperTransport>>);
    /**
     * @ru Получает зарегистрированный модуль протокола (Sender + Receiver).
     * @en Gets a registered protocol module (Sender + Receiver).
     * @param protocol - The protocol identifier; no lazy loading is performed.
     * @returns The registered module, or undefined.
     */
    getProtocol<P extends HyperProtocolName>(protocol: P): HyperProtocol<unknown, unknown, unknown, unknown, P> | undefined;
    /**
     * @ru Получает зарегистрированный сендер протокола.
     * @en Gets a registered protocol sender.
     * @param protocol - The protocol identifier; no lazy loading is performed.
     * @returns The registered sender, or undefined when the module or sender is absent.
     */
    getSender<P extends HyperProtocolName>(protocol: P): HyperSender<unknown, unknown, unknown, unknown, P> | undefined;
    /**
     * @ru Получает зарегистрированный ресивер протокола.
     * @en Gets a registered protocol receiver.
     * @param protocol - The protocol identifier; no lazy loading is performed.
     * @returns The registered receiver, or undefined when the module or receiver is absent.
     */
    getReceiver<P extends HyperProtocolName>(protocol: P): HyperReceiver<unknown, unknown, unknown, unknown, P> | undefined;
    /**
     * @ru Получает имя конструктора транспорта для REST, при необходимости разрешая транспорт.
     * @en Gets the constructor name of the REST transport, resolving the transport if necessary.
     * @returns Transport constructor name.
     * @throws {HyperClientError} If the core is not running or the transport is incompatible.
     * @throws Propagates transport resolution failures.
     */
    getTransportName(): Promise<string>;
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
    getSenderName(protocol?: HyperProtocolName): Promise<string>;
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
    getReceiverName(protocol?: HyperProtocolName): Promise<string>;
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
    getProtocolName(protocol?: HyperProtocolName): Promise<string>;
    /**
     * @ru Регистрирует единый модуль протокола и раскрывает методы его сендера
     * на ядре (например, `core.rest` для REST).
     * @en Registers a unified protocol module and exposes its sender methods on the
     * core (e.g., `core.rest` for REST).
     * @param protocol - The protocol module to register; replaces the previous module for its identifier.
     * @returns This instance for chaining.
     * @throws {HyperClientError} If shutdown has started or the protocol name conflicts with the core API.
     */
    registerProtocol<P extends HyperProtocolName>(protocol: AnyHyperProtocol<P>): this;
    /**
     * @ru Регистрирует сендер протокола, оборачивая его в модуль протокола.
     * Существующий ресивер того же протокола сохраняется.
     * @en Registers a protocol sender, wrapping it into a protocol module.
     * An existing receiver for the same protocol is preserved.
     * @param sender - The protocol sender to register.
     * @returns This instance for chaining.
     * @throws {HyperClientError} If shutdown has started or the protocol name conflicts with the core API.
     */
    registerSender<P extends HyperProtocolName>(sender: AnyHyperSender<P>): this;
    /**
     * @ru Регистрирует ресивер протокола, оборачивая его в модуль протокола.
     * Существующий сендер того же протокола сохраняется.
     * @en Registers a protocol receiver, wrapping it into a protocol module.
     * An existing sender for the same protocol is preserved.
     * @param receiver - The protocol receiver to register.
     * @returns This instance for chaining.
     * @throws {HyperClientError} If shutdown has started or the protocol name conflicts with the core API.
     */
    registerReceiver<P extends HyperProtocolName>(receiver: AnyHyperReceiver<P>): this;
    /**
     * @ru Создаёт ленивый namespace методов протокола: методы доступны ещё до
     * регистрации протокола и резолвятся по требованию при первом вызове.
     * @en Creates a lazy protocol methods namespace: methods are reachable before
     * the protocol is registered and are resolved on first call.
     * @param protocol - The protocol to expose lazily.
     * @returns A Proxy that dispatches method calls to the resolved protocol sender.
     */
    private createLazyNamespace;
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
    private dispatchLazyMethod;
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
    send<TOutput = unknown, P extends HyperProtocolName = HyperProtocolName>(req: SendRequest<InferProtocolInput<P>, P>): Promise<UniversalResponse<TOutput>>;
    /**
     * @ru Выполняет запрос с явно заданными типами входа и выхода.
     * @en Sends a request with explicitly specified input and output types.
     * @param req - The universal request envelope.
     * @returns The final response after hooks and settlement callbacks.
     * @throws Rejects with lifecycle errors or unrecovered pipeline failures.
     */
    send<TInput = unknown, TOutput = unknown, P extends HyperProtocolName = HyperProtocolName>(req: SendRequest<TInput, P>): Promise<UniversalResponse<TOutput>>;
    /**
     * @ru Выполняет prepare → send → parse без клиентских хуков, завершая контекст и учёт активных запросов.
     * @en Runs prepare → send → parse without client hooks, settling the context and tracking request lifetime.
     * @param req - The request envelope, including protocol and optional signal.
     * @returns The parsed response after settlement callbacks complete.
     * @throws Rejects with lifecycle, sender resolution, or pipeline failures.
     */
    private sendWithoutClientHooks;
    /**
     * @ru Выполняет клиентский цикл с заменой запроса, коротким ответом и восстановлением через хуки.
     * @en Executes the client cycle with request replacement, response short-circuiting, and hook recovery.
     * @param req - The initial request envelope.
     * @param hooks - The stable hook plan captured for this execution.
     * @returns The final response after settlement callbacks complete.
     * @throws Rejects with lifecycle errors or failures not recovered by error hooks.
     */
    private sendWithClientHooks;
    /**
     * @ru Вызывает все серверные error-хуки и сохраняет первый определённый ответ восстановления.
     * @en Calls all server error hooks and retains the first defined recovery response.
     * @param plugins - Plugins in execution order; hook failures are logged.
     * @param error - The error reported to every applicable hook.
     * @param request - The transport request at the point of failure.
     * @param ctx - The server request context.
     * @returns The first recovery response, or undefined.
     */
    private runServerErrorHooks;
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
    private handleExecuteRequestError;
    /**
     * @ru Запрещает запуск операций до окончания инициализации и после начала завершения работы.
     * @en Prevents starting operations before initialization finishes or after shutdown starts.
     * @throws {HyperClientError} Unless the core is running.
     */
    private assertRunning;
    /**
     * @ru Запрещает операции после начала завершения работы, но допускает инициализацию.
     * @en Prevents operations after shutdown starts, but permits initialization.
     * @throws {HyperClientError} If the core is destroying or destroyed.
     */
    private assertActive;
    /**
     * @ru Возвращает регистрацию либо загружает модуль; явная регистрация во время загрузки имеет приоритет.
     * @en Returns a registration or loads its module; explicit registration during loading takes priority.
     * @param protocol - The protocol identifier to resolve.
     * @returns The existing, concurrently registered, or newly loaded module.
     * @throws {HyperClientError} If shutdown has started.
     * @throws Propagates protocol loading or registration failures.
     */
    private resolveRegisteredProtocol;
    /**
     * @ru Разрешает модуль и извлекает его клиентский сендер.
     * @en Resolves a module and extracts its client sender.
     * @param protocol - The request protocol identifier.
     * @returns The resolved sender.
     * @throws {HyperClientError} If shutdown has started or the module has no sender.
     * @throws Propagates protocol loading or registration failures.
     */
    private resolveRequestSender;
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
    private runResponseHooks;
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
    private continueResponseHooks;
    /**
     * @ru Планирует фоновый хук с поверхностной копией ответа и отдельной копией заголовков.
     * @en Schedules a background hook with a shallow response copy and a separate headers copy.
     * @param entry - The hook and its owning plugin.
     * @param response - The response to snapshot; nested data remains shared.
     * @param req - The request passed by reference.
     * @param ctx - The context passed by reference; the hook is not awaited during settlement.
     */
    private dispatchBackgroundResponseHook;
    /**
     * @ru Передаёт фоновую ошибку пользовательскому onError либо логирует её при отсутствии или сбое обработчика.
     * @en Passes a background error to custom onError, or logs it if the handler is absent or throws.
     * @param err - The background hook failure; onError is invoked without awaiting its result.
     */
    private reportBackgroundPluginError;
    /**
     * @ru Использует пользовательский логгер или консоль, подавляя ошибки диагностики.
     * @en Uses the configured logger or console while suppressing diagnostic failures.
     * @param level - Severity; console output below error requires verbose mode.
     * @param message - The diagnostic message.
     * @param meta - Optional diagnostic details.
     */
    private log;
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
    private acquireTransport;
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
    private acquireListenTransport;
    /**
     * @ru Выбирает серверный транспорт и удерживает его для каждого запрошенного протокола.
     * @en Selects a server transport and retains it for each requested protocol.
     * @param protocols - Protocols the transport must support together.
     * @returns The fixed listening transport or a transport resolved with requireListen enabled.
     * @throws {HyperClientError} If the transport does not support all requested protocols.
     * @throws Propagates transport resolution failures.
     */
    private resolveListenTransport;
    /**
     * @ru Проверяет supports() либо список protocols; отсутствие обоих считается поддержкой.
     * @en Checks supports() or the protocols list; absence of both is treated as support.
     * @param transport - The transport to inspect; listen() itself is not checked.
     * @param protocols - The required protocol identifiers.
     * @returns Whether every protocol passes the capability check.
     * @throws Propagates errors from transport.supports().
     */
    private transportSupportsAll;
    /**
     * @ru Выбирает единственный протокол либо проверяет gRPC content-type, raw.protocol и резервный REST.
     * @en Selects the sole protocol, or checks gRPC content-type, raw.protocol, and the REST fallback.
     * @param protocols - Protocols enabled for this listener.
     * @param raw - The incoming transport request.
     * @returns The selected protocol, or undefined when no routing rule matches.
     */
    private routeServerRequest;
    /**
     * @ru Выбирает клиентский транспорт, проверяет совместимость и удерживает экземпляр.
     * @en Selects a client transport, checks compatibility, and retains the instance.
     * @param protocol - The requested client protocol.
     * @returns The fixed or resolved transport recorded for this protocol.
     * @throws {HyperClientError} If the transport does not support the requested protocol.
     * @throws Propagates transport resolution or capability-check failures.
     */
    private resolveAndRetainTransport;
    /**
     * @ru Один раз удерживает физический экземпляр на ядро и записывает его в карту нужной роли.
     * @en Retains a physical instance once per core and records it in the selected role's map.
     * @param protocol - The protocol associated with this transport.
     * @param transport - The already resolved transport; capabilities are not checked here.
     * @param requireListen - Whether to record a server transport rather than a client transport.
     * @returns The same transport instance.
     */
    private retainResolvedTransport;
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
    listen<P extends HyperProtocolName = HyperProtocolName>(options: HyperServerListenOptions<P>): Promise<TransportServer>;
    /**
     * @ru Разрешает серверные зависимости, строит конвейер запросов и отслеживает открытый listener.
     * @en Resolves server dependencies, builds the request pipeline, and tracks the opened listener.
     * @param options - Listener options; a non-empty protocols list takes precedence over protocol.
     * @returns A tracked handle whose repeated close calls share a single promise.
     * @throws {HyperClientError} For missing protocols, unsupported transport or receiver roles, or shutdown during startup.
     * @throws Propagates protocol resolution and transport startup failures.
     */
    private startListening;
    /**
     * @ru Создаёт ядро асинхронно, загружая модули плагинов до вызова конструктора.
     * @en Creates a core asynchronously, resolving plugin module paths before construction.
     * @param config - Core options, including plugin instances or module paths.
     * @returns A core with the resolved plugins registered.
     * @throws {HyperClientError} For invalid plugin exports or constructor validation failures.
     * @throws Propagates module import and plugin initialization failures.
     */
    static create(config?: Partial<HyperClientOptions>): Promise<HyperCore>;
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
    use(plugin: HyperPlugin): this;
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
    extend(options: Partial<HyperClientOptions>): IHyperCore;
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
    create(options: Partial<HyperClientOptions>): IHyperCore;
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
    destroy(graceful?: boolean): Promise<void>;
    /**
     * @ru Останавливает ядро, ожидает создаваемые listener-ы и транспорты, освобождает удержания.
     * Общие транспорты закрываются только после последнего удержания; ошибки закрытия не прерывают очистку.
     * @en Stops the core, awaits pending listeners and transports, and releases holds.
     * Shared transports close only after their last hold; close failures do not interrupt cleanup.
     * @param graceful - Whether to drain active client requests and prefer graceful transport closure.
     * @returns A promise resolving once tracked resources have been processed and the core is destroyed.
     */
    private performDestroy;
}
//# sourceMappingURL=HyperCore.d.ts.map