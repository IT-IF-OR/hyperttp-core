/**
 * @ru Базовый класс ошибок клиента Hyperttp, агрегирующий контекст неудачного сетевого запроса.
 * @en Base error class for the Hyperttp client, providing explicit layout context for failed requests.
 */
export class HyperClientError extends Error {
  /**
   * @ru Создает ошибку Hyperttp с дополнительным сетевым контекстом.
   * @en Creates a Hyperttp error with optional network context.
   * @param message - Human-readable error description.
   * @param code - Machine-readable error code; defaults to HYPER_ERROR.
   * @param statusCode - Associated HTTP status, when available.
   * @param originalError - Original error also exposed as cause.
   * @param url - URL associated with the error.
   * @param method - HTTP method associated with the error.
   */
  constructor(
    message: string,
    public code: string = "HYPER_ERROR",
    public statusCode?: number,
    public originalError?: Error,
    public url?: string,
    public method?: string,
  ) {
    super(message, originalError ? { cause: originalError } : undefined);
    this.name = "HyperClientError";
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * @ru Проверяет экземпляр HyperClientError или Error с кодом HYPER_ERROR.
   * Экземпляры из другой копии пакета с иным кодом не распознаются по коду.
   * @en Checks for a HyperClientError instance or an Error with code HYPER_ERROR.
   * Instances from another package copy with a different code do not match by code.
   * @param err - The value to inspect.
   * @returns Whether the value matches the instance or fallback code check.
   */
  public static isHyperClientError(err: unknown): err is HyperClientError {
    return (
      err instanceof HyperClientError ||
      (err instanceof Error && "code" in err && err.code === "HYPER_ERROR")
    );
  }
}

/**
 * @ru Ошибка, возникающая при превышении лимита времени ожидания ответа от сервера.
 * @en Error thrown when a network request exceeds its allocated execution timeout threshold.
 */
export class TimeoutError extends HyperClientError {
  /**
   * @ru Создает ошибку таймаута для указанного URL.
   * @en Creates a timeout error for the given URL.
   * @param url - URL of the timed-out request.
   * @param timeout - Time limit in milliseconds.
   */
  constructor(url: string, timeout: number) {
    super(`Timeout after ${timeout}ms`, "TIMEOUT", 408, undefined, url);
    this.name = "TimeoutError";
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * @ru Проверяет экземпляр TimeoutError или Error с кодом TIMEOUT.
   * @en Checks for a TimeoutError instance or an Error with code TIMEOUT.
   * @param err - The value to inspect.
   * @returns Whether the value matches the instance or fallback code check.
   */
  public static isTimeoutError(err: unknown): err is TimeoutError {
    return (
      err instanceof TimeoutError ||
      (err instanceof Error && "code" in err && err.code === "TIMEOUT")
    );
  }
}
