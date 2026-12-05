import type { HyperClientOptions } from "@hyperttp/types";

/**
 * @ru Конфигурация по умолчанию универсального ядра: без повторных попыток
 * и подробного логирования. Используется как основа конфигурации экземпляра.
 * @en Default universal core configuration: no retries or verbose logging.
 * Used as the base for each instance's configuration.
 */
export const defaultCoreConfig: HyperClientOptions = {
  retry: {
    maxRetries: 0,
    baseDelay: 100,
    maxDelay: 5000,
    jitter: true,
  },
  verbose: false,
};
