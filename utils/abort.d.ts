/**
 * @ru Создаёт AbortSignal с тайм-аутом и привязкой к пользовательскому сигналу отмены.
 * @en Creates an AbortSignal with timeout and user abort signal binding.
 * @param userSignal - Optional external abort signal.
 * @param timeoutMs - Timeout in milliseconds.
 * @param meta - Metadata object receiving an idempotent timer/listener cleanup function.
 * @param timeoutReason - Abort reason or a factory evaluated when the timer fires;
 * nullish results use a TimeoutError DOMException.
 * @returns A new signal forwarding user cancellation or the timeout reason.
 * Its isTimeout flag is set only when the timer fires.
 */
export declare function createTimeoutSignal(userSignal: AbortSignal | undefined, timeoutMs: number, meta: {
    cleanupSignal?: () => void;
}, timeoutReason?: unknown | (() => unknown)): AbortSignal;
/**
 * @ru Применяет тайм-аут к сигналу отмены.
 * @en Applies a timeout to the abort signal.
 * @param signal - Optional external abort signal.
 * @param timeout - Timeout in milliseconds; nullish or non-positive values skip wrapping.
 * @param meta - Metadata object receiving cleanup only when a timeout is applied.
 * @param timeoutReason - Abort reason or a factory evaluated when the timer fires;
 * nullish results use a TimeoutError DOMException.
 * @returns A new timeout signal, or the original signal (including undefined) when skipped.
 */
export declare function applyTimeout(signal: AbortSignal | undefined, timeout: number | undefined, meta: {
    cleanupSignal?: () => void;
}, timeoutReason?: unknown | (() => unknown)): AbortSignal | undefined;
//# sourceMappingURL=abort.d.ts.map