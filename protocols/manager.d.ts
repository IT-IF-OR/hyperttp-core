import type { HyperProtocol, HyperReceiver, HyperSender, HyperProtocolName } from "@hyperttp/types";
/**
 * @ru Замороженный список имён опциональных пакетных протоколов, включая псевдонимы.
 * Не включает REST и не гарантирует, что соответствующие пакеты установлены.
 * @en Frozen list of optional packaged protocol names, including aliases.
 * Excludes REST and does not guarantee that the corresponding packages are installed.
 */
export declare const KNOWN_PROTOCOLS: readonly HyperProtocolName[];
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
export declare function resolveProtocol<P extends HyperProtocolName>(protocol: P, options?: {
    [key: string]: unknown;
}): Promise<HyperProtocol<unknown, unknown, unknown, unknown, P>>;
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
export declare function resolveSender<P extends HyperProtocolName>(protocol: P, options?: {
    [key: string]: unknown;
}): Promise<HyperSender<unknown, unknown, unknown, unknown, P>>;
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
export declare function resolveReceiver<P extends HyperProtocolName>(protocol: P, options?: {
    [key: string]: unknown;
}): Promise<HyperReceiver<unknown, unknown, unknown, unknown, P>>;
/**
 * @ru Очищает кэш экземпляров и реестр выполняющихся загрузок, изменяя поколение кэша.
 * Старые загрузки не отменяются: их вызывающие получат результат, но он не попадёт в новый
 * кэш. Не освобождает экземпляры и не выгружает импортированные JavaScript-модули.
 * @en Clears the instance cache and in-flight load registry, advancing the cache generation.
 * Older loads are not cancelled: their callers receive results, but those results do not
 * populate the new cache. Does not dispose instances or unload imported JavaScript modules.
 * @returns Returns nothing.
 */
export declare function resetCachedProtocols(): void;
//# sourceMappingURL=manager.d.ts.map