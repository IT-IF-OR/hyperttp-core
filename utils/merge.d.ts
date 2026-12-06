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
export declare function deepMerge<T extends Record<string, unknown>, S extends Record<string, unknown>>(target: T, source: S): T & S;
//# sourceMappingURL=merge.d.ts.map