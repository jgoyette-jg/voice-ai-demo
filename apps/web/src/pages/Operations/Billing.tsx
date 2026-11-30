/**
 * #/ops/billing, behind ADMIN_TOKEN: one org's usage for a month, rated by its price book, updating as
 * usage is recorded; the latest usage events as they arrive; the price book; and the org's operator
 * accounts (its seats). Codes, quantities, ids and money only: never call content.
 */
import { formatMoney, periodOf } from '@desk/domain';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, InlineError, Mono, OnCallLockNote, Page, PageHeader, Panel, Select, ShortId, StatusLine, TextField, useToast } from '../../components/index.ts';
import {
  addOperator,
  downloadLedger,
  getPrices,
  getRecentUsage,
  getStatement,
  listAllOperators,
  listBillingOrgs,
  type PriceRow,
  setOperatorDisabled,
  setPrice,
  type StatementLine,
  streamUsage,
  type UsageEventRow,
} from '../../lib/api.ts';
import { useOnCallLock } from '../../lib/callSession.tsx';
import { timeOfDay } from '../../lib/format.ts';
import { AdminAccessState, ForgetTokenButton, OpsNav } from './parts.tsx';
import { isAccessFailure, useAdminResource } from './useAdmin.ts';

/** This month and the five before it, newest first. */
function recentPeriods(now = new Date()): string[] {
  return Array.from({ length: 6 }, (_, i) => periodOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
}

/** A quantity in its unit: seconds as minutes and seconds, the rest as counts. */
export function quantityWords(q: number, unit: string): string {
  if (unit !== 'second') return `${Number(q.toFixed(2))} ${unit === 'seat-month' ? (q === 1 ? 'seat' : 'seats') : unit === 'call' ? (q === 1 ? 'dial' : 'dials') : q === 1 ? 'request' : 'requests'}`;
  const m = Math.floor(q / 60);
  const s = Math.round(q - m * 60);
  return m ? `${m} min ${s} s` : `${s} s`;
}

/** '$0.06 per 60 s, each call rounded up'. */
export function priceWords(p: { unitMicros: number; per: number; rounding: string }, unit: string): string {
  const per = unit === 'second' ? (p.per === 60 ? 'minute' : `${p.per} s`) : p.per === 1 ? unit.replace('seat-month', 'seat a month') : `${p.per} ${unit}s`;
  return p.unitMicros === 0 ? 'No charge (tracked)' : `${formatMoney(p.unitMicros)} per ${per}${p.rounding === 'call' ? ', each call rounded up' : ''}`;
}

export default function BillingView() {
  const orgs = useAdminResource(listBillingOrgs, null);
  const [org, setOrg] = useState<string | null>(null);
  const periods = useMemo(() => recentPeriods(), []);
  const [period, setPeriod] = useState(periods[0]!);
  const access = isAccessFailure(orgs.failure) ? orgs.failure : null;
  useEffect(() => {
    if (!org && orgs.data?.length) setOrg(orgs.data[0]!.id);
  }, [orgs.data, org]);

  return (
    <Page className="ops-page">
      <PageHeader
        title="Billing"
        subtitle="Usage per org as it is recorded, priced by its price book. Codes, quantities and money only."
        actions={<ForgetTokenButton onForget={() => void orgs.reload()} />}
      />
      <OpsNav current="ops.billing" />
      {access ? (
        <AdminAccessState failure={access} route="GET /admin/billing/orgs" onRetry={orgs.reload} />
      ) : (
        <>
          <div className="bill-pickers">
            <Select
              id="bill-org"
              label="Org"
              value={org ?? ''}
              onChange={(e) => setOrg(e.target.value)}
              options={(orgs.data ?? []).map((o) => ({ value: o.id, label: `${o.name} (${o.packs.join(', ') || 'no packs'})` }))}
            />
            <Select id="bill-period" label="Month (UTC)" value={period} onChange={(e) => setPeriod(e.target.value)} options={periods.map((p) => ({ value: p, label: p }))} />
          </div>
          {org && <OrgBilling key={`${org}:${period}`} org={org} period={period} current={period === periods[0]} />}
        </>
      )}
    </Page>
  );
}

function OrgBilling({ org, period, current }: { org: string; period: string; current: boolean }) {
  const statement = useAdminResource(useCallback(() => getStatement(org, period), [org, period]), null);
  const recent = useAdminResource(useCallback(() => getRecentUsage(org), [org]), null);
  const [events, setEvents] = useState<UsageEventRow[]>([]);
  const [live, setLive] = useState(false);
  const toast = useToast();
  const reloadSoon = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => setEvents(recent.data ?? []), [recent.data]);
  // Live: each usage event shows at once, and the statement re-rates shortly after (one reload per burst).
  useEffect(() => {
    const stop = streamUsage(
      org,
      (e) => {
        setEvents((list) => [e, ...list.filter((x) => x.eventId !== e.eventId)].slice(0, 40));
        if (!current) return;
        if (reloadSoon.current) clearTimeout(reloadSoon.current);
        reloadSoon.current = setTimeout(() => void statement.reload(), 400);
      },
      setLive,
    );
    return () => {
      stop();
      if (reloadSoon.current) clearTimeout(reloadSoon.current);
    };
  }, [org, current]);

  const s = statement.data;
  const exportCsv = async () => {
    const r = await downloadLedger(org, period);
    if (!r.ok) return toast.show(`Export failed: ${r.error}`, { tone: 'check' });
    const url = URL.createObjectURL(r.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `usage-${org}-${period}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <Panel
        title={`Statement, ${period}`}
        actions={
          <>
            {current && (
              <Badge tone={live ? 'live' : 'stale'} icon={live ? 'live' : 'disconnected'}>
                {live ? 'Live' : 'Not live'}
              </Badge>
            )}
            <Button size="small" variant="outline" onClick={() => void exportCsv()}>
              Export CSV
            </Button>
          </>
        }
      >
        {statement.failure && <StatusLine tone="check">Not updated: {statement.failure.error}</StatusLine>}
        {!s ? (
          <p className="muted">Loading…</p>
        ) : (
          <table className="bill-table">
            <thead>
              <tr>
                <th>Item code</th>
                <th>Item</th>
                <th className="num">Usage</th>
                <th className="num">Billed</th>
                <th>Price</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {s.lines.map((l) => (
                <tr key={l.code} className={l.events === 0 ? 'is-empty' : undefined}>
                  <td>
                    <Mono>{l.code}</Mono>
                  </td>
                  <td>{l.name}</td>
                  <td className="num mono">{quantityWords(l.quantity, l.unit)}</td>
                  <td className="num mono">{billedWords(l)}</td>
                  <td>{l.unitMicros === null ? (l.events ? <span className="muted">More than one price this month</span> : <span className="muted">-</span>) : priceWords({ unitMicros: l.unitMicros, per: l.per ?? 1, rounding: 'exact' }, l.unit)}</td>
                  <td className="num mono">{formatMoney(l.amountMicros)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={5}>
                  Total, <span className="mono">{s.events}</span> usage events
                </td>
                <td className="num mono">{formatMoney(s.totalMicros)}</td>
              </tr>
            </tfoot>
          </table>
        )}
        <p className="muted">Every item is tracked, priced or not: a line at $0.00 is usage the price book does not charge for.</p>
      </Panel>

      <Panel title="Latest usage">
        {events.length === 0 ? (
          <p className="muted">No usage recorded for this org yet.</p>
        ) : (
          <ol className="bill-feed">
            {events.map((e) => (
              <li key={e.eventId}>
                <span className="mono">{timeOfDay(e.occurredAt)}</span> <Mono>{e.code}</Mono> <span className="mono">{e.quantity}</span>
                {e.callId && (
                  <>
                    {' '}
                    call <ShortId id={e.callId} />
                  </>
                )}
                {e.operatorId && (
                  <>
                    {' '}
                    operator <Mono>{e.operatorId}</Mono>
                  </>
                )}
                {typeof e.detail.tool === 'string' && (
                  <>
                    {' '}
                    tool <Mono>{e.detail.tool}</Mono>
                  </>
                )}
                {typeof e.detail.state === 'string' && <span className="muted"> while {e.detail.state.replace('_', ' ')}</span>}
              </li>
            ))}
          </ol>
        )}
      </Panel>

      <PriceBook org={org} onChanged={() => void statement.reload()} />
      <Accounts org={org} />
    </>
  );
}

const billedWords = (l: StatementLine) => (l.unit === 'second' && l.per === 60 ? `${l.billedUnits} min` : l.events ? String(l.billedUnits) : '-');

function PriceBook({ org, onChanged }: { org: string; onChanged: () => void }) {
  const prices = useAdminResource(useCallback(() => getPrices(org), [org]), null);
  const lock = useOnCallLock();
  const [editing, setEditing] = useState<string | null>(null);
  const current = prices.data?.current ?? [];
  return (
    <Panel title="Price book">
      {lock.locked && <OnCallLockNote reason={`${lock.reason} Prices stay as they are until then.`} />}
      <p className="muted">A new price applies from the moment it is saved. Usage already recorded keeps the price it had.</p>
      <table className="bill-table">
        <thead>
          <tr>
            <th>Item code</th>
            <th>Price</th>
            <th>Since</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {current.map((p) => (
            <tr key={p.code}>
              <td>
                <Mono>{p.code}</Mono>
              </td>
              <td>{editing === p.code ? <PriceForm org={org} price={p} onDone={(saved) => (setEditing(null), saved && (void prices.reload(), onChanged()))} /> : priceWords(p, p.code.endsWith('-SEC') ? 'second' : unitOfCode(p.code))}</td>
              <td className="mono">{new Date(p.effectiveFrom).getTime() > 0 ? new Date(p.effectiveFrom).toISOString().slice(0, 16).replace('T', ' ') : 'from the start'}</td>
              <td>
                {editing !== p.code && (
                  <Button size="small" variant="ghost" disabled={lock.locked} title={lock.locked ? lock.reason : undefined} onClick={() => setEditing(p.code)}>
                    Change
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

const unitOfCode = (code: string) => (code.startsWith('SEAT') ? 'seat-month' : code === 'CALL-OUTBOUND-ATTEMPT' ? 'call' : 'request');

function PriceForm({ org, price, onDone }: { org: string; price: PriceRow; onDone: (saved: boolean) => void }) {
  const [dollars, setDollars] = useState(String(price.unitMicros / 1e6));
  const [per, setPer] = useState(String(price.per));
  const [rounding, setRounding] = useState(price.rounding);
  const [error, setError] = useState<string | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const amount = Number(dollars);
    const unitsPer = Number(per);
    if (!Number.isFinite(amount) || amount < 0) return setError('Enter an amount of $0 or more.');
    if (!Number.isFinite(unitsPer) || unitsPer <= 0) return setError('"Per" must be more than 0.');
    const r = await setPrice(org, price.code, { unitMicros: Math.round(amount * 1e6), per: unitsPer, rounding });
    if (!r.ok) return setError(r.error);
    onDone(true);
  };
  return (
    <form className="bill-price-form" onSubmit={(e) => void save(e)}>
      <TextField label="Price ($)" value={dollars} onChange={(e) => setDollars(e.target.value)} inputMode="decimal" mono />
      <TextField label={price.code.endsWith('-SEC') ? 'Per seconds' : 'Per units'} value={per} onChange={(e) => setPer(e.target.value)} inputMode="decimal" mono />
      <Select
        id={`round-${price.code}`}
        label="Rounding"
        value={rounding}
        onChange={(e) => setRounding(e.target.value as 'exact' | 'call')}
        options={[
          { value: 'call', label: 'Each call rounded up' },
          { value: 'exact', label: 'Exact' },
        ]}
      />
      <Button type="submit" size="small" variant="primary">
        Save
      </Button>
      <Button type="button" size="small" variant="ghost" onClick={() => onDone(false)}>
        Cancel
      </Button>
      {error && <InlineError>{error}</InlineError>}
    </form>
  );
}

function Accounts({ org }: { org: string }) {
  const all = useAdminResource(listAllOperators, null);
  const lock = useOnCallLock();
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const mine = (all.data ?? []).filter((o) => o.orgId === org);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const r = await addOperator({ id: id.trim(), orgId: org, name: name.trim() });
    if (!r.ok) return setError(r.error);
    setId('');
    setName('');
    await all.reload();
  };
  const toggle = async (opId: string, disabled: boolean) => {
    const r = await setOperatorDisabled(opId, disabled);
    if (!r.ok) setError(r.error);
    await all.reload();
  };
  return (
    <Panel title="Operator accounts">
      <p className="muted">
        Each enabled account is a provisioned seat each month (<Mono>SEAT-PROVISIONED</Mono>); one that signs in or takes a call that month is also an active seat (<Mono>SEAT-ACTIVE</Mono>). People sign in with Descope:
        an admin adds them there, as a user of the org's tenant with the role operator or admin, and each appears here on first sign-in.
      </p>
      <ul className="hx-list">
        {mine.map((o) => (
          <li key={o.id}>
            <Mono>{o.id}</Mono> {o.name}{' '}
            {o.disabledAt ? (
              <Badge tone="stale" outline>
                Disabled
              </Badge>
            ) : null}{' '}
            <Button size="small" variant="ghost" disabled={lock.locked} onClick={() => void toggle(o.id, !o.disabledAt)}>
              {o.disabledAt ? 'Enable' : 'Disable'}
            </Button>
          </li>
        ))}
      </ul>
      <form className="bill-price-form" onSubmit={(e) => void add(e)}>
        <TextField label="Account id" value={id} onChange={(e) => setId(e.target.value)} help="Lower case, like ana.demo" mono />
        <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <Button type="submit" variant="outline" disabled={lock.locked || !id.trim() || !name.trim()}>
          Add account
        </Button>
      </form>
      {error && <InlineError>{error}</InlineError>}
    </Panel>
  );
}
