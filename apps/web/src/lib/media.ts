/**
 * useMediaQuery: a CSS media query as React state (layout switches that CSS alone cannot make, such as
 * the inline call preview under 1100 px or the live-call layouts). `fallback` is the answer when
 * matchMedia is unavailable or throws.
 */
import { useEffect, useState } from 'react';

export function useMediaQuery(query: string, fallback = false): boolean {
  const get = () => {
    try {
      return window.matchMedia(query).matches;
    } catch {
      return fallback;
    }
  };
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    let mq: MediaQueryList;
    try {
      mq = window.matchMedia(query);
    } catch {
      return;
    }
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return matches;
}
