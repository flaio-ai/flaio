import { useRef, useState } from "react";

/**
 * State whose latest value can be read before the next render: keys can
 * arrive faster than renders, so key handlers read it through `latest()`.
 */
export function useLatestState<T>(initial: T): [value: T, latest: () => T, set: (next: T) => void] {
  const [value, setValue] = useState<T>(initial);
  const ref = useRef<T>(initial);
  const set = (next: T) => {
    // eslint-disable-next-line functional/immutable-data -- a React ref is the edge state that holds the value between renders
    ref.current = next;
    setValue(next);
  };
  return [value, () => ref.current, set];
}
