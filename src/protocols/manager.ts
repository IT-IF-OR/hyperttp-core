import type {
  AnyHyperProtocol,
  HyperProtocol,
  HyperReceiver,
  HyperSender,
  HyperProtocolName,
} from "@hyperttp/types";
import { HyperClientError } from "../utils/errors.js";
import { dynamicImport, isModuleNotFoundError } from "../utils/modules.js";

/**
 * @ru Описание опционального пакета и экспорта для одного имени протокола.
 * @en Optional package and export descriptor for one protocol name.
 */
type ProtocolDef = {
  /**
   * @ru Имя, сопоставляемое с запросом; псевдонимы имеют отдельные записи и ключи кэша.
   * @en Name matched against the request; aliases have separate entries and cache keys.
   */
  readonly protocol: HyperProtocolName;
  /**
   * @ru Спецификатор динамически импортируемого модуля.
   * @en Module specifier to import dynamically.
   */
  readonly pkg: string;
  /**
   * @ru Имя экспорта конструктора или экземпляра; при null/undefined используется default.
   * @en Constructor or instance export name; null/undefined falls back to the default export.
   */
  readonly export: string;
};

const PROTOCOL_DEFS: readonly ProtocolDef[] = [
  {
    protocol: "graphql",
    pkg: "@hyperttp/protocol-graphql",
    export: "GraphQLProtocol",
  },
  { protocol: "grpc", pkg: "@hyperttp/protocol-grpc", export: "GrpcProtocol" },
  { protocol: "trpc", pkg: "@hyperttp/protocol-trpc", export: "TrpcProtocol" },
  {
    protocol: "ws",
    pkg: "@hyperttp/protocol-websocket",
    export: "WebSocketProtocol",
  },
  {
    protocol: "websocket",
    pkg: "@hyperttp/protocol-websocket",
    export: "WebSocketProtocol",
  },
  { protocol: "sse", pkg: "@hyperttp/protocol-sse", export: "SseProtocol" },
  { protocol: "mqtt", pkg: "@hyperttp/protocol-mqtt", export: "MqttProtocol" },
  { protocol: "webrtc", pkg: "@hyperttp/protocol-webrtc", export: "WebRtcProtocol" },
];

/**
 * @ru Замороженный список имён опциональных пакетных протоколов, включая псевдонимы.
 * Не включает REST и не гарантирует, что соответствующие пакеты установлены.
 * @en Frozen list of optional packaged protocol names, including aliases.
 * Excludes REST and does not guarantee that the corresponding packages are installed.
 */
export const KNOWN_PROTOCOLS: readonly HyperProtocolName[] = Object.freeze(
  PROTOCOL_DEFS.map((d) => d.protocol),
);

const protocolCache = new Map<string, AnyHyperProtocol>();
const pendingProtocols = new Map<string, Promise<AnyHyperProtocol>>();
let cacheGeneration = 0;

/**
 * @ru Разрешает опциональный пакетный протокол, разделяя экземпляр и выполняющуюся загрузку
 * по точному имени протокола. Опции первого вызова используются только при создании;
 * последующие опции игнорируются при попадании в кэш или присоединении к загрузке.
 * Ошибки не кэшируются. REST автоматически не загружается.
 * @en Resolves an optional packaged protocol, sharing its instance and in-flight load
 * by exact protocol name. The first call's options are used only for construction;
 * later options are ignored on cache hits or when joining an in-flight load.
 * Failures are not cached. REST is not loaded automatically.
 * @typeParam P - Requested protocol name in the return type.
 * @param protocol - Exact name in the package registry.
 * @param options - Constructor options; an exported instance does not receive them.
 * @returns Cached or loaded protocol instance.
 * @throws {HyperClientError} If no known, installed and usable export is found.
 * @throws Propagates loading and construction errors except recognized missing-package errors.
 */
export async function resolveProtocol<P extends HyperProtocolName>(
  protocol: P,
  options?: { [key: string]: unknown },
): Promise<HyperProtocol<unknown, unknown, unknown, unknown, P>> {
  const cached = protocolCache.get(protocol);
  if (cached) {
    return cached as AnyHyperProtocol<P>;
  }

  const pending = pendingProtocols.get(protocol);
  if (pending) return (await pending) as AnyHyperProtocol<P>;

  const generation = cacheGeneration;
  const resolution = loadProtocol(protocol, options)
    .then((instance) => {
      if (generation === cacheGeneration) protocolCache.set(protocol, instance);
      return instance;
    })
    .finally(() => {
      if (pendingProtocols.get(protocol) === resolution) pendingProtocols.delete(protocol);
    });
  pendingProtocols.set(protocol, resolution);
  return (await resolution) as AnyHyperProtocol<P>;
}

/**
 * @ru Загружает совпадающий пакет без кэширования. Именованный экспорт имеет приоритет
 * над default; конструктор вызывается с опциями, готовый экземпляр возвращается как есть.
 * Проверяется только наличие строкового `protocol`, не его совпадение с запросом и не роли.
 * @en Loads a matching package without caching. The named export takes precedence over
 * default; a constructor receives options, while an exported instance is returned as-is.
 * Only a string `protocol` is checked, not equality with the request or available roles.
 * @param protocol - Name to look up in the registry.
 * @param options - Options for an exported constructor.
 * @returns Instance with a string-valued `protocol` field.
 * @throws {HyperClientError} If no usable export is found; known names include an installation hint.
 * @throws Propagates import, constructor and export-check errors except recognized missing-package errors.
 */
async function loadProtocol(
  protocol: HyperProtocolName,
  options?: { [key: string]: unknown },
): Promise<AnyHyperProtocol> {
  for (let i = 0; i < PROTOCOL_DEFS.length; i++) {
    const def = PROTOCOL_DEFS[i]!;
    if (def.protocol !== protocol) continue;

    try {
      const mod = await dynamicImport(def.pkg);
      const candidate = (mod[def.export] ?? mod.default) as
        | { new (opts?: unknown): AnyHyperProtocol }
        | AnyHyperProtocol
        | undefined;
      const instance =
        typeof candidate === "function" ? new candidate(options) : (candidate as AnyHyperProtocol);

      if (!instance || typeof instance.protocol !== "string") continue;

      return instance;
    } catch (err) {
      if (!isModuleNotFoundError(err, def.pkg)) throw err;
    }
  }

  const pkgDef = PROTOCOL_DEFS.find((d) => d.protocol === protocol);
  const hint = pkgDef ? ` Did you forget to install "${pkgDef.pkg}"?` : "";

  throw new HyperClientError(`[HyperCore] No protocol available for "${protocol}".${hint}`);
}

/**
 * @ru Возвращает клиентский сендер разрешённого протокола, проверяя наличие `sender`.
 * @en Returns a resolved protocol's client sender after checking that `sender` is present.
 * @typeParam P - Requested protocol name in the return type.
 * @param protocol - Packaged protocol name.
 * @param options - Initial protocol construction options; do not change a cached instance.
 * @returns The shared protocol instance's `sender` field.
 * @throws {HyperClientError} If the protocol is unavailable or `sender` is absent.
 * @throws Propagates other protocol-resolution errors.
 */
export async function resolveSender<P extends HyperProtocolName>(
  protocol: P,
  options?: { [key: string]: unknown },
): Promise<HyperSender<unknown, unknown, unknown, unknown, P>> {
  const resolved = await resolveProtocol(protocol, options);
  if (!resolved.sender) {
    throw new HyperClientError(`[HyperCore] Protocol "${protocol}" has no sender (client role).`);
  }
  return resolved.sender;
}

/**
 * @ru Возвращает серверный ресивер разрешённого протокола, проверяя наличие `receiver`.
 * @en Returns a resolved protocol's server receiver after checking that `receiver` is present.
 * @typeParam P - Requested protocol name in the return type.
 * @param protocol - Packaged protocol name.
 * @param options - Initial protocol construction options; do not change a cached instance.
 * @returns The shared protocol instance's `receiver` field.
 * @throws {HyperClientError} If the protocol is unavailable or `receiver` is absent.
 * @throws Propagates other protocol-resolution errors.
 */
export async function resolveReceiver<P extends HyperProtocolName>(
  protocol: P,
  options?: { [key: string]: unknown },
): Promise<HyperReceiver<unknown, unknown, unknown, unknown, P>> {
  const resolved = await resolveProtocol(protocol, options);
  if (!resolved.receiver) {
    throw new HyperClientError(`[HyperCore] Protocol "${protocol}" has no receiver (server role).`);
  }
  return resolved.receiver;
}

/**
 * @ru Очищает кэш экземпляров и реестр выполняющихся загрузок, изменяя поколение кэша.
 * Старые загрузки не отменяются: их вызывающие получат результат, но он не попадёт в новый
 * кэш. Не освобождает экземпляры и не выгружает импортированные JavaScript-модули.
 * @en Clears the instance cache and in-flight load registry, advancing the cache generation.
 * Older loads are not cancelled: their callers receive results, but those results do not
 * populate the new cache. Does not dispose instances or unload imported JavaScript modules.
 * @returns Returns nothing.
 */
export function resetCachedProtocols(): void {
  cacheGeneration++;
  protocolCache.clear();
  pendingProtocols.clear();
}
