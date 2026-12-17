// MIRROR of flaio-app packages/shared/src/unique-list.ts — keep the two in sync.
// Pure list helpers shared by the sanitizers of untrusted lists. Internal to
// @flaio/shared: not re-exported from index.ts.

/**
 * `list` with `item` appended, unless the list already holds `cap` items or
 * an item with the same key (the first one wins). Does not mutate.
 */
export function appendUnique<T>(
  list: readonly T[],
  item: T,
  keyOf: (value: T) => string,
  cap: number = Number.POSITIVE_INFINITY,
): readonly T[] {
  if (list.length >= cap) return list;
  const key = keyOf(item);
  return list.some((existing) => keyOf(existing) === key) ? list : [...list, item];
}

/** The items with the first of each key kept, in order, at most `cap` of them. Does not mutate. */
export function uniqueByKey<T>(
  items: readonly T[],
  keyOf: (value: T) => string,
  cap: number = Number.POSITIVE_INFINITY,
): T[] {
  return [...items.reduce<readonly T[]>((acc, item) => appendUnique(acc, item, keyOf, cap), [])];
}

/** Type guard that drops nulls from a mapped list. */
export function isPresent<T>(value: T | null): value is T {
  return value !== null;
}
