/**
 * Every route in the app: its pattern, the page area that renders it, and a typed link builder.
 * App.tsx maps each area to apps/web/src/pages/<Area>/index.tsx. Pages read their params with useRoute().
 */
import type { Lang } from '@desk/domain';
import { buildHash, type HashLocation, useHashRoute } from './router.ts';

export type Area = 'Desk' | 'LiveCall' | 'InPerson' | 'History' | 'Outbound' | 'Packs' | 'Secrets' | 'Operations' | 'Settings';

export const PACK_SECTIONS = ['identity', 'intake', 'interpretation', 'glossary', 'outbound', 'advanced'] as const;
export type PackSection = (typeof PACK_SECTIONS)[number];
export const HISTORY_TABS = ['summary', 'transcript', 'timeline', 'tools', 'latency', 'outbound'] as const;
export type HistoryTab = (typeof HISTORY_TABS)[number];

interface RouteDef {
  name: RouteName;
  pattern: string;
  area: Area;
}

/** Order matters: the first pattern that matches wins. */
export const ROUTES = [
  { name: 'sign-in', pattern: '/sign-in', area: 'Desk' },
  { name: 'desk', pattern: '/desk', area: 'Desk' },
  { name: 'call.live', pattern: '/desk/call/:id', area: 'LiveCall' },
  { name: 'call.wrapup', pattern: '/desk/call/:id/wrap-up', area: 'LiveCall' },
  { name: 'in-person', pattern: '/in-person', area: 'InPerson' },
  { name: 'history', pattern: '/history', area: 'History' },
  { name: 'history.call', pattern: '/history/:callId', area: 'History' },
  { name: 'callbacks', pattern: '/callbacks', area: 'History' },
  { name: 'outbound', pattern: '/outbound', area: 'Outbound' },
  { name: 'outbound.new', pattern: '/outbound/new', area: 'Outbound' },
  { name: 'outbound.job', pattern: '/outbound/:jobId', area: 'Outbound' },
  { name: 'pack', pattern: '/packs/:id', area: 'Packs' },
  { name: 'pack.versions', pattern: '/packs/:id/versions', area: 'Packs' },
  { name: 'pack.version', pattern: '/packs/:id/versions/:version', area: 'Packs' },
  { name: 'pack.edit', pattern: '/packs/:id/edit', area: 'Packs' },
  { name: 'pack.edit.section', pattern: '/packs/:id/edit/:section', area: 'Packs' },
  { name: 'pack.review', pattern: '/packs/:id/review', area: 'Packs' },
  { name: 'pack.compare', pattern: '/packs/:id/compare', area: 'Packs' },
  { name: 'pack.tools', pattern: '/packs/:id/tools', area: 'Packs' },
  { name: 'pack.tool', pattern: '/packs/:id/tools/:name', area: 'Packs' },
  { name: 'secrets', pattern: '/secrets', area: 'Secrets' },
  { name: 'ops', pattern: '/ops', area: 'Operations' },
  { name: 'ops.workers', pattern: '/ops/workers', area: 'Operations' },
  { name: 'ops.quality', pattern: '/ops/quality', area: 'Operations' },
  { name: 'ops.billing', pattern: '/ops/billing', area: 'Operations' },
  { name: 'settings', pattern: '/settings', area: 'Settings' },
] as const satisfies readonly { name: string; pattern: string; area: Area }[];

export type RouteName = (typeof ROUTES)[number]['name'];

export interface MatchedRoute {
  name: RouteName;
  area: Area;
  /** Path params by name (':id' → params.id), decoded. */
  params: Record<string, string>;
  /** Hash query (#/desk?preview=abc → {preview: 'abc'}). */
  query: Record<string, string>;
  location: HashLocation;
}

export function matchRoute(loc: HashLocation): MatchedRoute | null {
  for (const r of ROUTES as readonly RouteDef[]) {
    const parts = r.pattern.split('/').filter(Boolean);
    if (parts.length !== loc.segments.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (const [i, p] of parts.entries()) {
      const seg = loc.segments[i]!;
      if (p.startsWith(':')) params[p.slice(1)] = seg;
      else if (p !== seg) {
        ok = false;
        break;
      }
    }
    if (ok) return { name: r.name, area: r.area, params, query: loc.query, location: loc };
  }
  return null;
}

/**
 * Redirects, applied before matching:
 *   ''/'#'/'#/'   → #/desk
 *   '#packs'      → #/packs/<deskPack> (the old App.tsx tab; deskPack from GET /api/config, else 'clinic')
 *   '#/packs'     → #/packs/<deskPack>
 *   '#/desk/call/:id/live' → #/desk/call/:id (an earlier workspace address)
 */
export function redirectFor(rawHash: string, deskPack = 'clinic'): string | null {
  const h = rawHash.replace(/^#/, '');
  if (h === '' || h === '/') return href.desk();
  if (h === 'packs' || h.startsWith('packs?') || h === '/packs' || h === '/packs/') return href.pack(deskPack);
  const live = /^\/desk\/call\/([^/?]+)\/live\/?(?:\?.*)?$/.exec(h);
  if (live?.[1]) return `#/desk/call/${live[1]}`;
  return null;
}

/** The matched route for the current hash (null when nothing matches: render NotFound). */
export function useRoute(): MatchedRoute | null {
  return matchRoute(useHashRoute());
}

const e = encodeURIComponent;

/** Typed link builders. Use these, never hand-written hashes. */
export const href = {
  signIn: () => '#/sign-in',
  desk: (q: { preview?: string; filter?: 'all' | 'waiting' | 'mine' | 'outbound' } = {}) => buildHash('/desk', q),
  /** The queue with that call's preview open (S02). */
  callPreview: (id: string) => buildHash('/desk', { preview: id }),
  /** The live workspace (S04). */
  liveCall: (id: string) => `#/desk/call/${e(id)}`,
  wrapUp: (id: string) => `#/desk/call/${e(id)}/wrap-up`,
  /** An in-person tablet session: full screen, two push-to-talk buttons (docs/in-person.md). */
  inPerson: () => '#/in-person',
  history: (q: Record<string, string | number | undefined> = {}) => buildHash('/history', q),
  historyCall: (callId: string, tab?: HistoryTab) => buildHash(`/history/${e(callId)}`, { tab }),
  callbacks: (q: { status?: 'open' | 'done' } = {}) => buildHash('/callbacks', q),
  outbound: (q: { job?: string } = {}) => buildHash('/outbound', q),
  /** Prefill for the new-call form (label and language only: a phone is never carried in a link). */
  outboundNew: (q: { label?: string; language?: Lang } = {}) => buildHash('/outbound/new', q),
  outboundJob: (jobId: string) => `#/outbound/${e(jobId)}`,
  pack: (id: string) => `#/packs/${e(id)}`,
  packVersions: (id: string) => `#/packs/${e(id)}/versions`,
  packVersion: (id: string, version: number) => `#/packs/${e(id)}/versions/${version}`,
  packEdit: (id: string, section: PackSection = 'identity') => `#/packs/${e(id)}/edit/${section}`,
  packReview: (id: string) => `#/packs/${e(id)}/review`,
  packCompare: (id: string, from: number, to: number) => buildHash(`/packs/${e(id)}/compare`, { from, to }),
  packTools: (id: string) => `#/packs/${e(id)}/tools`,
  packTool: (id: string, name: string) => `#/packs/${e(id)}/tools/${e(name)}`,
  secrets: () => '#/secrets',
  ops: () => '#/ops',
  opsWorkers: () => '#/ops/workers',
  opsQuality: () => '#/ops/quality',
  opsBilling: () => '#/ops/billing',
  settings: () => '#/settings',
} as const;
