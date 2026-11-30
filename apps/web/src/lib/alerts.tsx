/**
 * Desk-wide alerts (DeskAlertBanner): each appears only when a signal exists.
 *   - credits used up: GET /api/config `inference` (public: workers and preflight report refusals, so an
 *     operator without the admin token sees it too), GET /admin/health `inference`, or a POST
 *     /admin/preflight 'models' check that blocks. Silent without any of them.
 *   - translation service failing: 3 no-translation items in 60 s on the joined call (client-derived)
 *   - dev switch on: a preflight 'switches' check that blocks
 * Admin routes need ADMIN_TOKEN (setAdminToken in lib/api.ts); without it they answer 401/503 and the
 * alerts that depend on them stay silent.
 */
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { getAdminHealth, getConfig, runPreflight } from './api.ts';
import { useCallSession } from './callSession.tsx';
import { translationFailing } from './derive.ts';
import { timeOfDay } from './format.ts';
import { href } from './routes.ts';
import { useNow } from './time.ts';
import type { AdminHealth, DeskConfig, PreflightResult } from './types.ts';

export type DeskAlertKind = 'credits' | 'translation_failing' | 'dev_switch';
export interface DeskAlert {
  kind: DeskAlertKind;
  text: string;
  /** A route to act on it, when there is one. */
  href?: string;
  linkText?: string;
}

type FetchStatus = 'loading' | 'ok' | 'missing' | 'unauthorized' | 'error';

interface AlertsState {
  alerts: DeskAlert[];
  health: AdminHealth | null;
  healthStatus: FetchStatus;
  preflight: PreflightResult | null;
  /** Ask again now (after setAdminToken, say). */
  refresh(): void;
}

const AlertsContext = createContext<AlertsState | null>(null);
const HEALTH_MS = 60_000;
const PREFLIGHT_MS = 5 * 60_000;
/** Public, cheap, and the one an operator mid-call depends on: polled more often. */
const INFERENCE_MS = 30_000;

const statusOf = (r: { ok: boolean; missing?: boolean; status: number }): FetchStatus =>
  r.ok ? 'ok' : r.missing ? 'missing' : r.status === 401 || r.status === 503 ? 'unauthorized' : 'error';

export function DeskAlertsProvider({ children }: { children: ReactNode }) {
  const { room } = useCallSession();
  const [health, setHealth] = useState<AdminHealth | null>(null);
  const [healthStatus, setHealthStatus] = useState<FetchStatus>('loading');
  const [preflight, setPreflight] = useState<PreflightResult | null>(null);
  const [nonce, setNonce] = useState(0);
  const [reported, setReported] = useState<DeskConfig['inference']>(null);
  const now = useNow(5000);

  useEffect(() => {
    let live = true;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const pollHealth = async () => {
      const r = await getAdminHealth();
      if (!live) return;
      setHealthStatus(statusOf(r));
      if (r.ok) setHealth(r.data);
      if (r.ok || (!r.missing && r.status !== 401 && r.status !== 503)) timers.push(setTimeout(() => void pollHealth(), HEALTH_MS));
    };
    const pollPreflight = async () => {
      const r = await runPreflight();
      if (!live) return;
      if (r.ok) {
        setPreflight(r.data);
        timers.push(setTimeout(() => void pollPreflight(), PREFLIGHT_MS));
      }
    };
    const pollInference = async () => {
      const r = await getConfig();
      if (!live) return;
      if (r.ok) setReported(r.data.inference ?? null);
      if (r.ok || !r.missing) timers.push(setTimeout(() => void pollInference(), INFERENCE_MS));
    };
    void pollHealth();
    void pollPreflight();
    void pollInference();
    return () => {
      live = false;
      timers.forEach(clearTimeout);
    };
  }, [nonce]);

  const noTranslationTimes = useMemo(() => room.attention.filter((a) => a.kind === 'no_translation').map((a) => a.at), [room.attention]);

  const alerts = useMemo(() => {
    const out: DeskAlert[] = [];
    const inference = preflight?.checks.find((c) => c.group === 'models' && c.name === 'inference');
    if (reported?.status === 'credits_exhausted') {
      const by = reported.source === 'preflight' ? 'preflight probe' : 'a worker';
      out.push({ kind: 'credits', text: `A model provider is out of credits or quota: calls cannot be interpreted. Reported by ${by} at ${timeOfDay(reported.at)}.`, href: href.ops(), linkText: 'Open health' });
    } else if (health?.inference?.status === 'credits_exhausted') {
      const i = health.inference;
      const probe = i.lastProbeAt ? ` Last probe ${timeOfDay(i.lastProbeAt)}${i.lastResult ? `, "${i.lastResult}"` : ''}.` : '';
      out.push({ kind: 'credits', text: `A model provider is out of credits or quota: calls cannot be interpreted.${probe}`, href: href.ops(), linkText: 'Open health' });
    } else if (inference?.status === 'block') {
      out.push({ kind: 'credits', text: `Calls cannot be interpreted: ${inference.message}.`, href: href.ops(), linkText: 'Open health' });
    }
    if (translationFailing(noTranslationTimes, Date.now()))
      out.push({ kind: 'translation_failing', text: 'Translation service failing: 3 sentences in the last minute got no translation. Ask callers to repeat them.' });
    const devOn = preflight?.checks.filter((c) => c.group === 'switches' && c.status === 'block') ?? [];
    if (devOn.length) out.push({ kind: 'dev_switch', text: `Development switch on: ${devOn.map((c) => c.name).join(', ')}. Not safe for real callers.`, href: href.ops(), linkText: 'Open health' });
    return out;
    // `now` re-evaluates the 60 s window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [health, preflight, reported, noTranslationTimes, now]);

  // Tell the call room: with models refusing, the caller's own voice is all the operator can follow.
  const refusing = alerts.some((a) => a.kind === 'credits');
  const { setModelsRefusing } = useCallSession();
  useEffect(() => setModelsRefusing(refusing), [refusing, setModelsRefusing]);

  const value = useMemo(() => ({ alerts, health, healthStatus, preflight, refresh: () => setNonce((n) => n + 1) }), [alerts, health, healthStatus, preflight]);
  return <AlertsContext.Provider value={value}>{children}</AlertsContext.Provider>;
}

export function useDeskAlerts(): AlertsState {
  const v = useContext(AlertsContext);
  if (!v) throw new Error('useDeskAlerts needs DeskAlertsProvider');
  return v;
}
