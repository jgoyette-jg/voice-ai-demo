/**
 * Hash routing with no dependency (docs/ui-spec.json navigation): '#/a/b?x=y' parses to
 * {path: '/a/b', segments: ['a','b'], query: {x: 'y'}}. Changing the hash keeps ?demo in the URL,
 * because the demo flag lives in location.search, not in the hash.
 */
import { useSyncExternalStore } from 'react';

export interface HashLocation {
  /** '/desk/call/abc', always with a leading slash, no trailing slash. '/' when empty. */
  path: string;
  segments: string[];
  query: Record<string, string>;
  /** The raw hash, including '#'. */
  raw: string;
}

export function parseHash(hash: string): HashLocation {
  const body = hash.replace(/^#/, '');
  const [p = '', qs = ''] = body.split('?');
  const segments = p.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  const query: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(qs)) query[k] = v;
  return { path: `/${segments.join('/')}`, segments, query, raw: hash };
}

/** Builds '#/a/b?x=y' from segments and a query; undefined, null and '' values are left out. */
export function buildHash(path: string, q: Record<string, string | number | boolean | null | undefined> = {}): string {
  const segments = path.split('/').filter(Boolean).map((s) => encodeURIComponent(decodeURIComponent(s)));
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== '' && v !== false) params.set(k, v === true ? '' : String(v));
  const qs = params.toString().replace(/=(&|$)/g, '$1');
  return `#/${segments.join('/')}${qs ? `?${qs}` : ''}`;
}

const subscribe = (cb: () => void) => {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
};
const snapshot = () => window.location.hash;

/** The current hash location; re-renders on every hash change. */
export function useHashRoute(): HashLocation {
  const hash = useSyncExternalStore(subscribe, snapshot, () => '');
  return parseHash(hash);
}

/** Go to a hash ('#/desk' or '/desk'). `replace` does not add a history entry (redirects, filters). */
export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  const hash = to.startsWith('#') ? to : `#${to.startsWith('/') ? to : `/${to}`}`;
  if (hash === window.location.hash) return;
  if (opts.replace) {
    const url = `${window.location.pathname}${window.location.search}${hash}`;
    window.history.replaceState(window.history.state, '', url);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    window.location.hash = hash;
  }
}

/** Merge into the current hash query (hash-synced filters, tabs, drawers). Replaces by default. */
export function setHashQuery(patch: Record<string, string | number | boolean | null | undefined>, opts: { replace?: boolean } = { replace: true }): void {
  const cur = parseHash(window.location.hash);
  navigate(buildHash(cur.path, { ...cur.query, ...patch }), opts);
}
