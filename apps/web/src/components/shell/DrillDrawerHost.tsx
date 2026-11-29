/**
 * The DrillDrawer on any page: a call id in a table links to the current address plus ?call=:id, and
 * this host (in the shell) opens the 480 px drawer for it over the page. The call comes from the event
 * stream when this tab has it (open or recently ended), else from GET /api/calls/:id. The drawer module
 * lives with History (pages/History/DrillDrawer.tsx) and is loaded on first use.
 * The history list keeps its own ?open=:id drawer, which steps through its rows.
 */
import { lazy, type ReactNode, Suspense, useEffect, useState } from 'react';
import { getCall } from '../../lib/api.ts';
import { buildHash, setHashQuery, useHashRoute } from '../../lib/router.ts';
import { useStreamCall } from '../../lib/stream.tsx';
import type { CallSummary } from '../../lib/types.ts';
import { Button } from '../Button.tsx';
import { Icon } from '../icons.tsx';

const DrillDrawer = lazy(() => import('../../pages/History/DrillDrawer.tsx'));

const DRILL_KEY = 'call';

/** The current address with ?call=:id added (filters and other drawers stay). */
export function useDrillHref(): (callId: string) => string {
  const loc = useHashRoute();
  return (callId: string) => buildHash(loc.path, { ...loc.query, [DRILL_KEY]: callId });
}

/** A call-id link that opens the DrillDrawer on this page. */
export function CallLink({ callId, children, className, title, 'aria-label': ariaLabel }: { callId: string; children: ReactNode; className?: string; title?: string; 'aria-label'?: string }) {
  const drillHref = useDrillHref();
  return (
    <a href={drillHref(callId)} className={className} title={title} aria-label={ariaLabel}>
      {children}
    </a>
  );
}

type Fetched = { id: string; call: CallSummary | null; error: string | null };

export function DrillDrawerHost() {
  const loc = useHashRoute();
  const id = loc.query[DRILL_KEY] || null;
  const streamed = useStreamCall(id);
  const [fetched, setFetched] = useState<Fetched | null>(null);

  useEffect(() => {
    if (!id || streamed) return;
    let live = true;
    void getCall(id).then((r) => {
      if (live) setFetched({ id, call: r.ok ? r.data : null, error: r.ok ? null : r.error });
    });
    return () => {
      live = false;
    };
  }, [id, streamed]);

  if (!id) return null;
  const close = () => setHashQuery({ [DRILL_KEY]: null });
  const mine = fetched?.id === id ? fetched : null;
  const call = streamed ?? mine?.call ?? null;
  if (call)
    return (
      <Suspense fallback={null}>
        <DrillDrawer call={call} onClose={close} />
      </Suspense>
    );
  if (mine?.error)
    return (
      <p className="hx-drawer-miss drill-miss" role="status">
        <Icon name="advisory" size={16} /> The call in this link could not be opened: {mine.error}{' '}
        <Button variant="link" onClick={close}>
          Dismiss
        </Button>
      </p>
    );
  return null;
}
