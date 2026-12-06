import type { HyperTransport, LogLevel, HyperProtocolName } from "@hyperttp/types";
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
export declare const CURRENT_RUNTIME: Runtime;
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
export declare function resolveTransport(protocol?: HyperProtocolName, config?: ResolveTransportOptions): Promise<HyperTransport>;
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
export declare function resolveTransportForProtocols(protocols: readonly HyperProtocolName[], config?: ResolveTransportOptions): Promise<HyperTransport>;
/**
 * @ru Синхронно ищет автоматически выбранный транспорт, создавая при необходимости пустой
 * кэш. Не возвращает `customTransport` и не ожидает выполняющиеся разрешения.
 * @en Synchronously looks up an auto-selected transport, creating an empty cache if needed.
 * Does not return `customTransport` or await in-flight resolutions.
 * @param protocols - Protocol (`rest` by default) or list; an empty list yields `undefined`.
 * @param config - Cache identity and requested transport role.
 * @returns Cached transport or `undefined`.
 */
export declare function getCachedTransport(protocols?: HyperProtocolName | readonly HyperProtocolName[], config?: ResolveTransportOptions): HyperTransport | undefined;
/**
 * @ru Удаляет завершённые записи, ссылающиеся на транспорт, из отслеживаемых карт кэша.
 * Не закрывает транспорт и не отменяет выполняющиеся разрешения.
 * @en Removes resolved entries referencing the transport from tracked cache maps.
 * Does not close the transport or cancel in-flight resolutions.
 * @param transport - Instance to evict.
 * @returns Returns nothing.
 */
export declare function evictCachedTransport(transport: HyperTransport): void;
/**
 * @ru Заменяет реестры кэшей и обратного индекса. Не закрывает экземпляры и не отменяет
 * выполняющиеся разрешения: они могут завершиться и записать результат в прежние карты.
 * @en Replaces the cache registries and reverse index. Does not close instances or cancel
 * in-flight resolutions: they may still complete and write results into the old maps.
 * @returns Returns nothing.
 */
export declare function resetCachedTransport(): void;
//# sourceMappingURL=manager.d.ts.map