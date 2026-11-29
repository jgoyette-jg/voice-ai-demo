/**
 * React keys for rows named by an editable name (a tool parameter, a glossary term). Keying a row by its
 * name remounts it on rename, and keyboard focus drops to <body>. These keys follow a row through a
 * rename: call move(from, to) when the rename is committed.
 */
import { useCallback, useRef } from 'react';

export function useStableKeys(): { keyOf: (name: string) => string; move: (from: string, to: string) => void } {
  const keys = useRef(new Map<string, string>());
  const next = useRef(0);
  const keyOf = useCallback((name: string) => {
    let k = keys.current.get(name);
    if (k === undefined) {
      k = `row-${next.current++}`;
      keys.current.set(name, k);
    }
    return k;
  }, []);
  const move = useCallback(
    (from: string, to: string) => {
      const k = keyOf(from);
      keys.current.delete(from);
      keys.current.set(to, k);
    },
    [keyOf],
  );
  return { keyOf, move };
}
