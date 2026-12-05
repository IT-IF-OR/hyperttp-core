const MODULE_NOT_FOUND_CODES = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);

/**
 * @ru Распознаёт известные сообщения Node, Bun, Deno и Vite об отсутствии
 * запрошенного модуля. Не проверяет наличие пакета в файловой системе.
 * @en Recognizes known Node, Bun, Deno and Vite diagnostics for a missing
 * requested module. Does not check package availability on the filesystem.
 * @param err - The caught module-loading error.
 * @param specifier - The module specifier whose absence may be handled by a fallback.
 * @returns Whether the error matches a supported missing-module diagnostic.
 */
export function isModuleNotFoundError(err: unknown, specifier: string): boolean {
  if (!err || typeof err !== "object") return false;

  const error = err as { code?: unknown; message?: unknown };
  const message = typeof error.message === "string" ? error.message : "";
  const knownCode = typeof error.code === "string" && MODULE_NOT_FOUND_CODES.has(error.code);

  if (!message.includes(specifier)) return false;

  const firstLine = message.split("\n", 1)[0]!;
  if (knownCode && firstLine === `Import "${specifier}" not a dependency`) return true;

  if (
    firstLine.startsWith("Unable to load ") &&
    firstLine.endsWith(`/${specifier}`) &&
    /\n\s*Caused by:\s*\n\s*No such file or directory \(os error 2\)\s*$/.test(message)
  ) {
    return true;
  }

  if (!knownCode) return false;

  return /Cannot find (?:module|package)|Module not found|Failed to resolve|Failed to load|__vite-optional-peer-dep/i.test(
    message,
  );
}

/**
 * @ru Динамически загружает модуль. При ошибке Vite SSR «Failed to load url»
 * повторяет загрузку через нативный import, обходя преобразование Vite.
 * @en Dynamically loads a module. On a Vite SSR "Failed to load url" error,
 * retries through native import to bypass Vite's transformation.
 * @param pkg - The module specifier to load.
 * @returns The imported module namespace.
 * @throws If loading fails without triggering the fallback, or the native retry fails.
 */
export async function dynamicImport(pkg: string): Promise<Record<string, unknown>> {
  try {
    return await import(/* @vite-ignore */ pkg);
  } catch (err) {
    const message =
      err && typeof err === "object" ? String((err as { message?: unknown }).message ?? "") : "";

    if (!message.includes("Failed to load url")) throw err;

    // Vite SSR cannot resolve arbitrary bare package specifiers.
    // oxlint-disable-next-line no-eval -- pkg remains a lexical variable.
    return eval("import(/* @vite-ignore */ pkg)");
  }
}
