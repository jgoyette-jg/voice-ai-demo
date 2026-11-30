/**
 * Whether a pack takes calls, and which of our numbers it answers. A pack is enabled only after the
 * latest eval of its live version passed (`pnpm eval:pack <id>`); a number is routed only to an enabled
 * pack. Numbers show as their last 4 digits: the full number is typed once and never comes back.
 */
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { Badge, Button, InlineError, Mono, Panel, TextField } from '../../components/index.ts';
import { deletePackRoute, disablePack, enablePack, listPackEvals, listPackRoutes, type PackEvalRun, type PackRoute, setPackRoute } from '../../lib/api.ts';
import { useOnCallLock } from '../../lib/callSession.tsx';
import { useConfig } from '../../lib/config.tsx';
import { shortDate } from '../../lib/format.ts';
import { usePackData } from './data.tsx';

export function TakingCallsPanel() {
  const { id, packs, active, reload } = usePackData();
  const { deskPack } = useConfig();
  const { locked } = useOnCallLock();
  const [evals, setEvals] = useState<PackEvalRun[] | null>(null);
  const [routes, setRoutes] = useState<PackRoute[] | null>(null);
  const [number, setNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [e, r] = await Promise.all([listPackEvals(id), listPackRoutes()]);
    if (e.ok) setEvals(e.data);
    if (r.ok) setRoutes(r.data.filter((x) => x.packId === id));
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  const summary = packs?.find((p) => p.id === id);
  const enabled = summary?.enabled !== false;
  const isDesk = id === deskPack;
  const latest = evals?.find((e) => e.version === active?.version) ?? null;
  const offLock = locked ? 'You are on a call. Finish it to change settings.' : undefined;

  const act = async (run: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true);
    setError(null);
    const r = await run();
    setBusy(false);
    if (!r.ok) setError(r.error);
    await Promise.all([reload(), load()]);
    return r.ok;
  };
  const route = async (e: FormEvent) => {
    e.preventDefault();
    if (await act(() => setPackRoute(number.trim(), id))) setNumber('');
  };

  return (
    <Panel
      title="Taking calls"
      actions={
        isDesk ? null : enabled ? (
          <Button size="small" variant="outline" disabled={busy || locked} title={offLock} onClick={() => void act(() => disablePack(id))}>
            Take off calls
          </Button>
        ) : (
          <Button size="small" variant="primary" disabled={busy || locked} title={offLock} onClick={() => void act(() => enablePack(id))}>
            Enable
          </Button>
        )
      }
    >
      <p>
        {enabled ? (
          <Badge tone="live" icon="ok">
            Enabled
          </Badge>
        ) : (
          <Badge tone="stale" icon="gateBlocked" outline>
            Not enabled
          </Badge>
        )}{' '}
        {isDesk
          ? 'The desk pack: it answers every number without a route of its own.'
          : enabled
            ? 'Calls to its numbers below, and outbound jobs that name it, use this pack.'
            : 'No number can be routed to it and no outbound job can name it until its eval passes.'}
      </p>
      <h3 className="section-label">Eval of the live version</h3>
      {!latest ? (
        <p className="muted">
          No eval of <span className="mono">v{active?.version ?? '?'}</span> yet. Run <Mono>pnpm eval:pack {id}</Mono>: it translates the pack&apos;s eval sentences with the
          live models and checks each against the guard.
        </p>
      ) : (
        <>
          <p>
            <Badge tone={latest.passed ? 'live' : 'check'} icon={latest.passed ? 'ok' : 'alert'}>
              {latest.passed ? 'Passed' : 'Failed'}
            </Badge>{' '}
            <span className="mono">
              {latest.cases - latest.failures}/{latest.cases}
            </span>{' '}
            sentences intact, <span className="mono">{shortDate(latest.createdAt, { time: true })}</span>
          </p>
          {latest.report.some((c) => !c.passed) && (
            <ul className="hx-list">
              {latest.report
                .filter((c) => !c.passed)
                .slice(0, 5)
                .map((c) => (
                  <li key={c.id}>
                    <Mono>{c.id}</Mono>: {c.why ?? 'failed'}
                  </li>
                ))}
            </ul>
          )}
        </>
      )}
      <h3 className="section-label">Numbers</h3>
      {routes && routes.length > 0 ? (
        <ul className="hx-list">
          {routes.map((r) => (
            <li key={r.last4}>
              ending <Mono>{r.last4}</Mono>{' '}
              <Button size="small" variant="ghost" disabled={busy || locked} title={offLock} onClick={() => void act(() => deletePackRoute(r.last4))}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">{isDesk ? 'None needed.' : 'No number is routed to this pack.'}</p>
      )}
      {enabled && !isDesk && (
        <form onSubmit={(e) => void route(e)} className="pk-route-form">
          <TextField
            label="Route one of our numbers here"
            help="A number the desk answers. Shown afterwards as its last 4 digits only."
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            inputMode="tel"
            autoComplete="off"
            mono
          />
          <Button type="submit" variant="outline" disabled={busy || locked || number.trim().length < 10} title={offLock}>
            Route
          </Button>
        </form>
      )}
      {error && <InlineError>{error}</InlineError>}
    </Panel>
  );
}
