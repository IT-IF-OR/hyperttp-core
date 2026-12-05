import type { HyperTransport, LogLevel, HyperProtocolName, TransportRole } from "@hyperttp/types";
import { dynamicImport, isModuleNotFoundError } from "../utils/modules.js";

declare const Bun: unknown;
declare const Deno: unknown;

/**
 * @ru Среды выполнения, различаемые автоматическим выбором транспорта.
 * @en Runtimes distinguished by automatic transport selection.
 */
export type Runtime = "bun" | "node" | "deno" | "browser";

/**
 * @ru Опции разрешения транспорта. `customTransport` имеет приоритет над автовыбором.
 * @en Transport resolution options. `customTransport` takes priority over auto-selection.
 */
export interface ResolveTransportOptions {
  /**
   * @ru Готовый транспорт: проверяется на совместимость и возвращается без кэширования.
   * @en Existing transport: checked for compatibility and returned without caching.
   */
  customTransport?: HyperTransport;
  /**
   * @ru Идентификатор общего кэша; иначе используется объект опций или общий ключ без опций.
   * @en Shared cache identity; otherwise the options object or a common no-options key is used.
   */
  cacheKey?: object;
  /**
   * @ru Требует наличия метода `listen` при проверке или создании транспорта; по умолчанию false.
   * @en Requires a `listen` method when validating or creating a transport; defaults to false.
   */
  requireListen?: boolean;
  /**
   * @ru При true требует HTTP/2 вне браузера; нативный gRPC требует HTTP/2 независимо от опции.
   * @en When true, requires HTTP/2 outside browsers; native gRPC requires it regardless.
   * Runtime transports are preferred when compatible with every protocol and the requested
   * role, with Http2Transport as the native HTTP/2 fallback.
   */
  http2?: boolean;
  /**
   * @ru Получает debug-сообщение при автовыборе нового транспорта; имеет приоритет над `verbose`.
   * @en Receives a debug message when a new transport is auto-selected; overrides `verbose`.
   */
  logger?: (level: LogLevel, message: string, meta?: unknown) => void;
  /**
   * @ru Выводит выбор нового транспорта через `console.debug`, если `logger` не задан.
   * @en Logs new transport selection through `console.debug` when no `logger` is supplied.
   */
  verbose?: boolean;
  /**
   * @ru Дополнительные опции, передаваемые конструктору вместе со всем объектом конфигурации.
   * @en Additional options passed to the constructor along with the entire configuration object.
   */
  [key: string]: unknown;
}

/**
 * @ru Среда, определённая один раз при загрузке модуля: Bun, Deno, Node.js, затем browser.
 * @en Runtime detected once at module load: Bun, Deno, Node.js, then browser.
 */
export const CURRENT_RUNTIME: Runtime = (() => {
  if (typeof Bun !== "undefined") return "bun";
  if (typeof Deno !== "undefined") return "deno";
  if (typeof process !== "undefined" && process.versions?.node) return "node";
  return "browser";
})();

/**
 * @ru Описание пакета-кандидата; окончательная поддержка проверяется у созданного экземпляра.
 * @en Candidate package descriptor; final support is checked on the constructed instance.
 */
type TransportDef = {
  /**
   * @ru Среды, в которых этот кандидат участвует в автовыборе.
   * @en Runtimes in which this candidate participates in auto-selection.
   */
  readonly runtime: readonly Runtime[];
  /**
   * @ru Спецификатор динамически импортируемого модуля.
   * @en Module specifier to import dynamically.
   */
  readonly pkg: string;
  /**
   * @ru Имя экспорта конструктора; при null/undefined используется default-экспорт.
   * @en Constructor export name; null/undefined falls back to the default export.
   */
  readonly export: string;
  /**
   * @ru Протоколы, для которых предлагается кандидат; отсутствие не ограничивает протоколы.
   * @en Protocols for which the candidate is offered; omission imposes no protocol restriction.
   */
  readonly protocols?: readonly HyperProtocolName[];
  /**
   * @ru Ограничивает кандидата одной ролью; отсутствие разрешает обе роли.
   * @en Restricts the candidate to one role; omission allows both roles.
   */
  readonly role?: TransportRole;
};

const ALL_RUNTIMES: readonly Runtime[] = ["bun", "node", "deno", "browser"];

const TRANSPORT_DEFS: readonly TransportDef[] = [
  {
    protocols: ["webrtc"],
    runtime: ALL_RUNTIMES,
    pkg: "@hyperttp/transport-webrtc",
    export: "WebRtcTransport",
  },
  {
    protocols: ["grpc"],
    runtime: ["browser"],
    pkg: "@hyperttp/transport-grpc",
    export: "BrowserGrpcTransport",
    role: "client",
  },
  { runtime: ["bun"], pkg: "@hyperttp/transport-bun", export: "BunTransport" },
  {
    runtime: ["bun"],
    pkg: "@hyperttp/transport-node",
    export: "FetchTransport",
  },
  { runtime: ["node"], pkg: "@hyperttp/transport-undici", export: "UndiciTransport" },
  { runtime: ["node"], pkg: "@hyperttp/transport-node", export: "FetchTransport" },
  { runtime: ["deno"], pkg: "@hyperttp/transport-deno", export: "DenoTransport" },
  {
    runtime: ["deno"],
    pkg: "@hyperttp/transport-node",
    export: "FetchTransport",
  },
  {
    runtime: ["browser"],
    pkg: "@hyperttp/transport-node/fetch",
    export: "FetchTransport",
  },
];

/**
 * @ru Фильтрует обычных кандидатов по текущей среде и одному протоколу, сохраняя порядок.
 * @en Filters regular candidates by current runtime and one protocol, preserving order.
 * @param protocol - Requested protocol.
 * @returns Matching candidate descriptors.
 */
function getCandidates(protocol: HyperProtocolName): readonly TransportDef[] {
  return TRANSPORT_DEFS.filter(
    (transport) =>
      transport.runtime.includes(CURRENT_RUNTIME) &&
      (!transport.protocols || transport.protocols.includes(protocol)),
  );
}

/**
 * @ru Объединяет runtime-кандидатов без повторов пакета/экспорта; при HTTP/2 добавляет
 * общий fallback. Поддержка протоколов, версии HTTP и роли проверяется у экземпляра.
 * @en Merges runtime candidates without package/export duplicates, adding the shared
 * fallback for HTTP/2. Protocol, HTTP version and role support are checked on instances.
 * @param protocols - Protocols to find candidates for.
 * @param config - HTTP/2 selection options.
 * @returns Ordered candidates for the current runtime.
 */
function getCandidatesForProtocols(
  protocols: readonly HyperProtocolName[],
  config?: ResolveTransportOptions,
): readonly TransportDef[] {
  const lists = protocols.map((protocol) => getCandidates(protocol));
  // Start with the most constrained application protocol, such as gRPC.
  lists.sort((a, b) => a.length - b.length);
  const defs = new Map<string, TransportDef>();
  for (const transport of lists.flat()) {
    const key = `${transport.pkg}:${transport.export}`;
    if (!defs.has(key)) defs.set(key, transport);
  }
  if (requiresHttp2(protocols, config)) {
    const fallback: TransportDef = {
      protocols: ["rest", "grpc"],
      runtime: ["bun", "node", "deno"],
      pkg: "@hyperttp/transport-node",
      export: "Http2Transport",
    };
    const key = `${fallback.pkg}:${fallback.export}`;
    if (!defs.has(key)) defs.set(key, fallback);
  }
  const role = config?.requireListen ? "server" : "client";
  return [...defs.values()].filter((transport) => !transport.role || transport.role === role);
}

/**
 * @ru Требует HTTP/2 вне браузера для gRPC всегда, для REST — при явной настройке.
 * @en Requires HTTP/2 outside browsers always for gRPC and explicitly for REST.
 * @param protocols - Requested application protocols.
 * @param config - Transport selection options.
 * @returns Whether declared HTTP/2 capability is required.
 */
function requiresHttp2(
  protocols: readonly HyperProtocolName[],
  config?: ResolveTransportOptions,
): boolean {
  return (
    CURRENT_RUNTIME !== "browser" &&
    (protocols.includes("grpc") || (config?.http2 === true && protocols.includes("rest")))
  );
}

/**
 * @ru Проверяет заявленную поддержку HTTP/2 в запрошенной роли, если она требуется.
 * @en Checks declared HTTP/2 support in the requested role when required.
 * @param transport - Transport instance to inspect.
 * @param protocols - Requested application protocols.
 * @param config - Transport selection options.
 * @returns Whether the HTTP version requirement is satisfied.
 */
function supportsHttpVersion(
  transport: HyperTransport,
  protocols: readonly HyperProtocolName[],
  config?: ResolveTransportOptions,
): boolean {
  return (
    !requiresHttp2(protocols, config) ||
    transport.supports?.("http/2", config?.requireListen ? "server" : "client") === true
  );
}

/**
 * @ru Формирует подсказку по установке из уникальных пакетов подходящих кандидатов.
 * @en Builds an installation hint from the distinct packages of matching candidates.
 * @param protocols - Requested protocols.
 * @param config - Candidate selection options.
 * @returns Hint with a leading space, or an empty string if there are no candidates.
 */
function getTransportInstallHint(
  protocols: readonly HyperProtocolName[],
  config?: ResolveTransportOptions,
): string {
  const packages = new Set(
    getCandidatesForProtocols(protocols, config).map((transport) => transport.pkg),
  );
  if (packages.size === 0) return "";

  return ` Install ${[...packages].map((pkg) => `"${pkg}"`).join(" or ")}.`;
}

/**
 * @ru Экземпляры и выполняющиеся разрешения для одной идентичности конфигурации.
 * @en Instances and in-flight resolutions for one configuration identity.
 */
type TransportCache = {
  /**
   * @ru Клиентские транспорты по имени протокола.
   * @en Client transports keyed by protocol name.
   */
  client: Map<string, HyperTransport>;
  /**
   * @ru Транспорты с `listen` по имени протокола.
   * @en Transports with `listen`, keyed by protocol name.
   */
  listen: Map<string, HyperTransport>;
  /**
   * @ru Транспорты по роли и JSON отсортированного списка протоколов.
   * @en Transports keyed by role and the sorted protocol list's JSON.
   */
  multi: Map<string, HyperTransport>;
  /**
   * @ru Выполняющиеся клиентские разрешения по имени протокола.
   * @en In-flight client resolutions keyed by protocol name.
   */
  clientResolutions: Map<string, Promise<HyperTransport>>;
  /**
   * @ru Выполняющиеся разрешения с требованием `listen` по имени протокола.
   * @en In-flight resolutions requiring `listen`, keyed by protocol name.
   */
  listenResolutions: Map<string, Promise<HyperTransport>>;
  /**
   * @ru Выполняющиеся многопротокольные разрешения с тем же ключом, что у `multi`.
   * @en In-flight multi-protocol resolutions using the same key as `multi`.
   */
  multiResolutions: Map<string, Promise<HyperTransport>>;
};

const defaultCacheKey = {};
let transportCaches = new WeakMap<object, TransportCache>();
let transportEntries = new WeakMap<HyperTransport, Set<Map<string, HyperTransport>>>();

/**
 * @ru Возвращает или создаёт кэш по `cacheKey`, объекту опций либо общему ключу без опций.
 * @en Gets or creates a cache by `cacheKey`, the options object, or a shared no-options key.
 * @param config - Options determining cache identity.
 * @returns Cache for the selected identity.
 */
function getCache(config?: ResolveTransportOptions): TransportCache {
  const identity = config?.cacheKey ?? config ?? defaultCacheKey;
  let cache = transportCaches.get(identity);
  if (!cache) {
    cache = {
      client: new Map(),
      listen: new Map(),
      multi: new Map(),
      clientResolutions: new Map(),
      listenResolutions: new Map(),
      multiResolutions: new Map(),
    };
    transportCaches.set(identity, cache);
  }
  return cache;
}

/**
 * @ru Проверяет только наличие вызываемого метода `listen`, не запуская сервер.
 * @en Checks only for a callable `listen` method without starting a server.
 * @param transport - Transport to inspect.
 * @returns Whether a `listen` method exists.
 */
function supportsListen(transport: HyperTransport): boolean {
  return typeof transport.listen === "function";
}

/**
 * @ru Проверяет `supports`, иначе список `protocols`; отсутствие обоих означает поддержку.
 * @en Checks `supports`, otherwise the `protocols` list; absence of both implies support.
 * @param transport - Transport to inspect.
 * @param protocol - Protocol to check.
 * @param role - Requested transport role; defaults to client.
 * @returns Declared protocol support.
 * @throws Propagates errors from `supports`.
 */
function supportsProtocol(
  transport: HyperTransport,
  protocol: HyperProtocolName,
  role: TransportRole = "client",
): boolean {
  return typeof transport.supports === "function"
    ? transport.supports(protocol, role)
    : (transport.protocols?.includes(protocol) ?? true);
}

/**
 * @ru Проверяет поддержку всех протоколов, останавливаясь при первом неподдерживаемом.
 * @en Checks support for every protocol, stopping at the first unsupported one.
 * @param transport - Transport to inspect.
 * @param protocols - Required protocols.
 * @param role - Requested transport role; defaults to client.
 * @returns True when all protocols are supported, including for an empty list.
 * @throws Propagates support-check errors.
 */
function supportsAll(
  transport: HyperTransport,
  protocols: readonly HyperProtocolName[],
  role: TransportRole = "client",
): boolean {
  return protocols.every((protocol) => supportsProtocol(transport, protocol, role));
}

/**
 * @ru Освобождает отклонённый экземпляр через `destroy`, иначе `close`; ошибки подавляются.
 * @en Disposes a rejected instance using `destroy`, otherwise `close`; errors are suppressed.
 * @param transport - Unused instance.
 * @returns Resolves after the cleanup attempt.
 */
async function disposeUnusedTransport(transport: HyperTransport): Promise<void> {
  try {
    if (typeof transport.destroy === "function") {
      await transport.destroy();
    } else if (typeof transport.close === "function") {
      await transport.close();
    }
  } catch {
    //
  }
}

/**
 * @ru Создаёт первый совместимый транспорт из упорядоченных кандидатов, передавая конфигурацию
 * конструктору. Отсутствующие пакеты пропускаются, несовместимые экземпляры освобождаются.
 * @en Constructs the first compatible transport from ordered candidates, passing configuration
 * to its constructor. Missing packages are skipped and incompatible instances are disposed.
 * @param protocols - All required protocols.
 * @param config - Selection, constructor and logging options.
 * @returns Newly constructed compatible transport.
 * @throws {Error} If no compatible transport is found.
 * @throws Propagates other import, constructor, support-check and logging errors.
 */
async function createTransport(
  protocols: readonly HyperProtocolName[],
  config?: ResolveTransportOptions,
): Promise<HyperTransport> {
  const candidates = getCandidatesForProtocols(protocols, config);
  for (let i = 0; i < candidates.length; i++) {
    const t = candidates[i]!;
    let mod: Record<string, unknown>;
    try {
      mod = await dynamicImport(t.pkg);
    } catch (err) {
      if (!isModuleNotFoundError(err, t.pkg)) throw err;
      continue;
    }
    const candidate = (mod[t.export] ?? mod.default) as
      | { new (opts?: unknown): HyperTransport }
      | undefined;
    if (typeof candidate !== "function") continue;

    const network = config?.network;
    const options =
      requiresHttp2(protocols, config) || config?.http2 === true
        ? {
            ...config,
            network: {
              ...(typeof network === "object" && network !== null ? network : {}),
              http2: true,
            },
          }
        : (config ?? {});
    const instance = new candidate(options);
    if (
      !supportsAll(instance, protocols, config?.requireListen ? "server" : "client") ||
      !supportsHttpVersion(instance, protocols, config) ||
      (config?.requireListen && !supportsListen(instance))
    ) {
      await disposeUnusedTransport(instance);
      continue;
    }

    if (config?.logger) {
      config.logger(
        "debug",
        `[HyperCore] Selected transport "${instance.constructor.name}" for ${protocols.map((protocol) => `"${protocol}"`).join(", ")}.`,
      );
    } else if (config?.verbose) {
      console.debug(
        `[HyperCore] Selected transport "${instance.constructor.name}" for ${protocols.map((protocol) => `"${protocol}"`).join(", ")}.`,
      );
    }

    return instance;
  }

  const label = protocols.length === 1 ? "protocol" : "protocols";
  throw new Error(
    `[HyperCore] No transport available for ${label} ${protocols.map((p) => `"${p}"`).join(", ")} in runtime "${CURRENT_RUNTIME}".${getTransportInstallHint(protocols, config)}`,
  );
}

/**
 * @ru Сохраняет транспорт и регистрирует карту в обратном индексе для последующего удаления.
 * @en Stores a transport and registers the map in the reverse index for later eviction.
 * @param transport - Instance to store.
 * @param cache - Destination cache map.
 * @param key - Entry key.
 * @returns The same transport instance.
 */
function cacheTransport(
  transport: HyperTransport,
  cache: Map<string, HyperTransport>,
  key: string,
): HyperTransport {
  cache.set(key, transport);
  let entries = transportEntries.get(transport);
  if (!entries) {
    entries = new Set();
    transportEntries.set(transport, entries);
  }
  entries.add(cache);
  return transport;
}

/**
 * @ru Возвращает совместимый кастомный транспорт либо разрешает автоматический транспорт.
 * Автовыбор кэшируется по идентичности конфигурации, протоколу и роли; параллельные вызовы
 * разделяют выполняющееся разрешение. Опции не пересчитываются при попадании в кэш.
 * @en Returns a compatible custom transport or resolves an automatic transport.
 * Auto-selection is cached by configuration identity, protocol and role; concurrent calls
 * share an in-flight resolution. Options are not re-evaluated on cache hits.
 * @param protocol - Requested protocol; defaults to `rest`.
 * @param config - Transport, cache identity and auto-selection options.
 * @returns Custom, cached or newly created transport.
 * @throws {Error} If the custom transport is incompatible or auto-selection finds no transport.
 * @throws Propagates loading, construction, support-check and logging errors.
 */
export async function resolveTransport(
  protocol: HyperProtocolName = "rest",
  config?: ResolveTransportOptions,
): Promise<HyperTransport> {
  const requireListen = config?.requireListen ?? false;

  if (config?.customTransport) {
    if (!supportsProtocol(config.customTransport, protocol, requireListen ? "server" : "client")) {
      throw new Error(`[HyperCore] Custom transport does not support protocol "${protocol}".`);
    }

    if (requireListen && !supportsListen(config.customTransport)) {
      throw new Error("[HyperCore] Custom transport does not support listen().");
    }
    if (!supportsHttpVersion(config.customTransport, [protocol], config)) {
      throw new Error(
        "[HyperCore] Custom transport does not declare HTTP/2 support for the requested role.",
      );
    }
    return config.customTransport;
  }

  const cache = getCache(config);
  const transportCache = requireListen ? cache.listen : cache.client;
  const transportResolutions = requireListen ? cache.listenResolutions : cache.clientResolutions;
  const cached = transportCache.get(protocol);
  if (cached) return cached;

  const pending = transportResolutions.get(protocol);
  if (pending) return pending;

  const resolution = createTransport([protocol], config)
    .then((transport) => cacheTransport(transport, transportCache, protocol))
    .finally(() => {
      transportResolutions.delete(protocol);
    });

  transportResolutions.set(protocol, resolution);
  return resolution;
}

/**
 * @ru Разрешает один транспорт для всех протоколов; один элемент делегируется `resolveTransport`.
 * Для нескольких элементов кэш и выполняющиеся разрешения используют роль и JSON
 * отсортированного списка без удаления повторов.
 * @en Resolves one transport for all protocols; a single item delegates to `resolveTransport`.
 * For multiple items, the cache and in-flight resolutions use the requested role and the
 * sorted list's JSON without deduplication.
 * @param protocols - Nonempty list of required protocols.
 * @param config - Custom transport, cache identity and construction options.
 * @returns One custom, cached or newly created transport.
 * @throws {Error} If the list is empty, the custom transport is incompatible, or no candidate is suitable.
 * @throws Propagates loading, construction, support-check and logging errors.
 */
export async function resolveTransportForProtocols(
  protocols: readonly HyperProtocolName[],
  config?: ResolveTransportOptions,
): Promise<HyperTransport> {
  if (protocols.length === 0) {
    throw new Error("[HyperCore] At least one protocol is required to resolve a transport.");
  }
  if (protocols.length === 1) return resolveTransport(protocols[0], config);

  const requireListen = config?.requireListen ?? false;

  if (config?.customTransport) {
    if (!supportsAll(config.customTransport, protocols, requireListen ? "server" : "client")) {
      throw new Error(
        `[HyperCore] Custom transport does not support protocols ${protocols.map((p) => `"${p}"`).join(", ")}.`,
      );
    }
    if (requireListen && !supportsListen(config.customTransport)) {
      throw new Error("[HyperCore] Custom transport does not support listen().");
    }
    if (!supportsHttpVersion(config.customTransport, protocols, config)) {
      throw new Error(
        "[HyperCore] Custom transport does not declare HTTP/2 support for the requested role.",
      );
    }
    return config.customTransport;
  }

  const cache = getCache(config);
  const key = JSON.stringify([requireListen ? "server" : "client", [...protocols].sort()]);
  const cached = cache.multi.get(key);
  if (cached) return cached;

  const pending = cache.multiResolutions.get(key);
  if (pending) return pending;

  const resolution = createTransport(protocols, config)
    .then((transport) => cacheTransport(transport, cache.multi, key))
    .finally(() => {
      cache.multiResolutions.delete(key);
    });

  cache.multiResolutions.set(key, resolution);
  return resolution;
}

/**
 * @ru Синхронно ищет автоматически выбранный транспорт, создавая при необходимости пустой
 * кэш. Не возвращает `customTransport` и не ожидает выполняющиеся разрешения.
 * @en Synchronously looks up an auto-selected transport, creating an empty cache if needed.
 * Does not return `customTransport` or await in-flight resolutions.
 * @param protocols - Protocol (`rest` by default) or list; an empty list yields `undefined`.
 * @param config - Cache identity and requested transport role.
 * @returns Cached transport or `undefined`.
 */
export function getCachedTransport(
  protocols: HyperProtocolName | readonly HyperProtocolName[] = "rest",
  config?: ResolveTransportOptions,
): HyperTransport | undefined {
  const cache = getCache(config);
  if (Array.isArray(protocols) && protocols.length > 1) {
    return cache.multi.get(
      JSON.stringify([config?.requireListen ? "server" : "client", [...protocols].sort()]),
    );
  }

  const protocol = Array.isArray(protocols) ? protocols[0] : protocols;
  if (!protocol) return undefined;
  return (config?.requireListen ? cache.listen : cache.client).get(protocol);
}

/**
 * @ru Удаляет завершённые записи, ссылающиеся на транспорт, из отслеживаемых карт кэша.
 * Не закрывает транспорт и не отменяет выполняющиеся разрешения.
 * @en Removes resolved entries referencing the transport from tracked cache maps.
 * Does not close the transport or cancel in-flight resolutions.
 * @param transport - Instance to evict.
 * @returns Returns nothing.
 */
export function evictCachedTransport(transport: HyperTransport): void {
  for (const entries of transportEntries.get(transport) ?? []) {
    for (const [key, cached] of entries) {
      if (cached === transport) entries.delete(key);
    }
  }
  transportEntries.delete(transport);
}

/**
 * @ru Заменяет реестры кэшей и обратного индекса. Не закрывает экземпляры и не отменяет
 * выполняющиеся разрешения: они могут завершиться и записать результат в прежние карты.
 * @en Replaces the cache registries and reverse index. Does not close instances or cancel
 * in-flight resolutions: they may still complete and write results into the old maps.
 * @returns Returns nothing.
 */
export function resetCachedTransport(): void {
  transportCaches = new WeakMap();
  transportEntries = new WeakMap();
}
