/**
 * @ru Распознаёт известные сообщения Node, Bun, Deno и Vite об отсутствии
 * запрошенного модуля. Не проверяет наличие пакета в файловой системе.
 * @en Recognizes known Node, Bun, Deno and Vite diagnostics for a missing
 * requested module. Does not check package availability on the filesystem.
 * @param err - The caught module-loading error.
 * @param specifier - The module specifier whose absence may be handled by a fallback.
 * @returns Whether the error matches a supported missing-module diagnostic.
 */
export declare function isModuleNotFoundError(err: unknown, specifier: string): boolean;
/**
 * @ru Динамически загружает модуль. При ошибке Vite SSR «Failed to load url»
 * повторяет загрузку через нативный import, обходя преобразование Vite.
 * @en Dynamically loads a module. On a Vite SSR "Failed to load url" error,
 * retries through native import to bypass Vite's transformation.
 * @param pkg - The module specifier to load.
 * @returns The imported module namespace.
 * @throws If loading fails without triggering the fallback, or the native retry fails.
 */
export declare function dynamicImport(pkg: string): Promise<Record<string, unknown>>;
//# sourceMappingURL=modules.d.ts.map