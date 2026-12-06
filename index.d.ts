/**
 * @ru Публичная точка входа ядра: оркестрация, ошибки, объединение конфигурации
 * и разрешение протокольных адаптеров. Транспорты загружаются по запросу.
 * @en Public core entry point: orchestration, errors, configuration merging
 * and protocol adapter resolution. Transports are loaded on demand.
 */
export { HyperCore } from "./Core/index.js";
export { HyperClientError, TimeoutError } from "./utils/errors.js";
export { deepMerge } from "./utils/merge.js";
export { KNOWN_PROTOCOLS, resetCachedProtocols, resolveProtocol, resolveReceiver, resolveSender, } from "./protocols/manager.js";
export type { CorePluginFactory, ServerPluginContext, ServerRequestOutcome } from "@hyperttp/types";
//# sourceMappingURL=index.d.ts.map