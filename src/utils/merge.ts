/**
 * @ru Рекурсивно объединяет собственные перечисляемые строковые свойства source
 * с поверхностной копией target. Значения undefined и опасные ключи source пропускаются.
 * Вложенные простые объекты source копируются; массивы и прочие значения сохраняют ссылки.
 * Нетронутые вложенные значения target также сохраняют ссылки. Циклы не поддерживаются.
 * @en Recursively merges source's own enumerable string properties into a shallow
 * copy of target. Undefined values and unsafe source keys are skipped.
 * Nested plain source objects are copied; arrays and other values retain references.
 * Untouched nested target values also retain references. Cycles are not supported.
 * @typeParam T - The target object type.
 * @typeParam S - The source object type.
 * @param target - The base object; not mutated by the merge.
 * @param source - The overriding object; not mutated by the merge.
 * @returns A merged object typed as the intersection of the input types.
 */
export function deepMerge<T extends Record<string, unknown>, S extends Record<string, unknown>>(
  target: T,
  source: S,
): T & S {
  const output: Record<string, unknown> = { ...target };

  for (const key in source) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;

    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }

    const sourceValue = source[key];
    const targetValue = output[key];

    if (isObject(sourceValue) && isObject(targetValue)) {
      output[key] = deepMerge(
        targetValue as Record<string, unknown>,
        sourceValue as Record<string, unknown>,
      );
      continue;
    }

    if (sourceValue !== undefined) {
      output[key] = isObject(sourceValue)
        ? deepMerge({}, sourceValue as Record<string, unknown>)
        : sourceValue;
    }
  }

  return output as T & S;
}

/**
 * @ru Проверяет, является ли значение ненулевым объектом с constructor Object
 * или undefined. Это эвристика для объединения, а не проверка цепочки прототипов.
 * @en Checks for a non-null object whose constructor is Object or undefined.
 * This is a merge heuristic, not a prototype-chain validation.
 * @param item - The value to inspect.
 * @returns Whether the value qualifies for recursive merging.
 */
function isObject(item: unknown): item is Record<string, unknown> {
  return (
    typeof item === "object" &&
    item !== null &&
    (item.constructor === Object || item.constructor === undefined)
  );
}
