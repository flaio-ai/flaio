// ---------------------------------------------------------------------------
// Copy-on-write helpers for the relay's small in-memory registries: an edge
// class keeps a ReadonlyMap field and replaces it with a new map instead of
// changing it in place.
// ---------------------------------------------------------------------------

/** A copy of `map` with `key` set to `value`. */
export function mapWith<K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> {
  return new Map([...map, [key, value]]);
}

/** A copy of `map` without `key`. */
export function mapWithout<K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> {
  return new Map([...map].filter(([k]) => k !== key));
}
