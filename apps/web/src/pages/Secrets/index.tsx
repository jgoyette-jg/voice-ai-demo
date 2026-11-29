/**
 * S16 Secrets (#/secrets): store, replace and remove webhook secrets without ever showing a value.
 * Names, dates and counts only; no key fingerprint. Which tools name each secret is computed here over
 * every pack version (see references.ts). Writes are disabled while joined (useOnCallLock) and set /
 * replace are disabled when the API has no SECRETS_KEY (config.secretsStoreReady false, or a 503).
 *
 * Demo: ?demo&secrets=nokey#/secrets shows the store-not-configured state.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  ConfigMissingState,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Icon,
  OnCallLockNote,
  Page,
  PageHeader,
  Panel,
  StatusLine,
  TextField,
  type Column,
} from '../../components/index.ts';
import { deleteSecret, listSecrets } from '../../lib/api.ts';
import { useOnCallLock } from '../../lib/callSession.tsx';
import { useConfig } from '../../lib/config.tsx';
import { DEMO } from '../../lib/demo/mode.ts';
import { ageWords, count, shortDate, timeOfDay } from '../../lib/format.ts';
import type { ApiResult } from '../../lib/http.ts';
import { useRoute } from '../../lib/routes.ts';
import { serverNow, useNow } from '../../lib/time.ts';
import type { SecretInfo } from '../../lib/types.ts';
import { liveRefs, type ReferenceState, type SecretRef, useSecretReferences } from './references.ts';
import { ReferenceList } from './ReferenceList.tsx';
import { SecretForm, type SaveOutcome } from './SecretForm.tsx';
import './secrets.css';

const DEMO_NO_KEY = (() => {
  if (!DEMO) return false;
  try {
    return new URLSearchParams(window.location.search).get('secrets') === 'nokey';
  } catch {
    return false;
  }
})();

const NO_KEY_REASON = 'SECRETS_KEY is not set on the API, so values cannot be stored.';

type ListError = Pick<Extract<ApiResult<unknown>, { ok: false }>, 'error' | 'missing' | 'status'>;

function useSecretList(nonce: number) {
  const [rows, setRows] = useState<SecretInfo[] | null>(null);
  const [error, setError] = useState<ListError | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    setLoading(true);
    void listSecrets().then((r) => {
      if (!live) return;
      setLoading(false);
      if (r.ok) {
        setRows([...r.data].sort((a, b) => a.name.localeCompare(b.name)));
        setError(null);
        setCheckedAt(serverNow());
      } else setError({ error: r.error, missing: r.missing, status: r.status });
    });
    return () => {
      live = false;
    };
  }, [nonce]);
  return { rows, error, loading, checkedAt };
}

function When({ iso, now }: { iso: string; now: number }) {
  const t = new Date(iso).getTime();
  return (
    <span className="secret-when">
      <time dateTime={iso} className="mono">
        {shortDate(iso, { time: true })}
      </time>
      {!Number.isNaN(t) && <span className="muted"> {ageWords(now - t)} ago</span>}
    </span>
  );
}

const replaced = (s: SecretInfo) => Math.abs(new Date(s.rotatedAt).getTime() - new Date(s.createdAt).getTime()) > 1000;

export default function SecretsPage() {
  useRoute();
  const { locked, reason: lockReason } = useOnCallLock();
  const config = useConfig();
  const now = useNow(30_000);
  const [listNonce, setListNonce] = useState(0);
  const [refNonce, setRefNonce] = useState(0);
  const list = useSecretList(listNonce);
  const refs = useSecretReferences(refNonce);
  const [store503, setStore503] = useState(false);
  const [status, setStatus] = useState<{ tone: 'live' | 'neutral' | 'check'; text: string } | null>(null);
  const [prefill, setPrefill] = useState<{ name: string; n: number } | null>(null);
  const [removing, setRemoving] = useState<SecretInfo | null>(null);

  const storeReady: boolean | null = DEMO_NO_KEY || store503 ? false : config.status === 'ok' && config.config ? config.config.secretsStoreReady : null;
  const canStore = !locked && storeReady !== false;
  const cannotStoreReason = locked ? lockReason : storeReady === false ? NO_KEY_REASON : null;

  const reloadList = useCallback(() => setListNonce((n) => n + 1), []);
  const refresh = () => {
    setListNonce((n) => n + 1);
    setRefNonce((n) => n + 1);
  };

  const fill = (name: string) => setPrefill((p) => ({ name, n: (p?.n ?? 0) + 1 }));

  const onSaved = (o: SaveOutcome) => {
    setStatus({ tone: 'live', text: `${o.mode === 'replace' ? 'Replaced the value of' : 'Stored'} ${o.name}. Tools pick it up on their next call.` });
    reloadList();
  };

  // Names a pack version uses that are not stored: those tools fail. Live first.
  const missing = useMemo(() => {
    if (!list.rows || refs.status === 'loading') return [];
    const have = new Set(list.rows.map((s) => s.name));
    return [...refs.bySecret.entries()]
      .filter(([name]) => !have.has(name))
      .map(([name, r]) => ({ name, refs: r, live: liveRefs(r).length > 0 }))
      .sort((a, b) => Number(b.live) - Number(a.live) || a.name.localeCompare(b.name));
  }, [list.rows, refs]);

  const totalUses = list.rows?.reduce((n, s) => n + s.recentUses, 0) ?? 0;

  const columns: Column<SecretInfo>[] = [
    { key: 'name', header: 'Name', cell: (s) => <span className="mono secret-name">{s.name}</span> },
    {
      key: 'set',
      header: 'Last set',
      cell: (s) => (
        <div className="secret-set">
          <When iso={s.rotatedAt} now={now} />
          <span className="muted secret-set-note">{replaced(s) ? <>Created <span className="mono">{shortDate(s.createdAt)}</span></> : 'Created, not replaced'}</span>
        </div>
      ),
    },
    {
      key: 'uses',
      header: 'Uses, last 24 h',
      align: 'right',
      cell: (s) => (
        <span className="secret-uses">
          <span className="mono">{count(s.recentUses)}</span>
          <span className="visually-hidden"> {s.recentUses === 1 ? 'retrieval' : 'retrievals'} in the last 24 hours</span>
        </span>
      ),
    },
    { key: 'refs', header: 'Used by', cell: (s) => <ReferenceList refs={refs.bySecret.get(s.name)} state={refs} /> },
    {
      key: 'actions',
      header: <span className="visually-hidden">Actions</span>,
      align: 'right',
      cell: (s) => (
        <div className="secret-actions">
          <Button size="small" variant="outline" icon="retry" disabled={!canStore} title={cannotStoreReason ?? undefined} aria-label={`Replace value of ${s.name}`} onClick={() => fill(s.name)}>
            Replace value
          </Button>
          <Button size="small" variant="ghost" icon="close" disabled={locked} title={locked ? lockReason : undefined} aria-label={`Remove ${s.name}`} onClick={() => setRemoving(s)}>
            Remove
          </Button>
        </div>
      ),
    },
  ];

  return (
    <Page className="secrets-page">
      <PageHeader
        title="Secrets"
        subtitle="Webhook tools sign or authorise their requests with these. A value is never shown again once it is sent."
        actions={
          <Button icon="retry" onClick={refresh} pending={list.loading && list.rows !== null} pendingLabel="Refreshing…">
            Refresh
          </Button>
        }
      />

      {locked && <OnCallLockNote reason={lockReason} />}

      <StoreCard ready={storeReady} configStatus={config.status} />

      <div className="secrets-layout">
        <div className="secrets-main">
          <Panel
            title="Stored secrets"
            actions={
              list.checkedAt !== null && (
                <span className="muted secrets-checked">
                  Checked <span className="mono">{timeOfDay(list.checkedAt)}</span>
                </span>
              )
            }
          >
            {status && (
              <div className="secrets-status">
                <StatusLine tone={status.tone}>{status.text}</StatusLine>
                <Button size="small" variant="ghost" onClick={() => setStatus(null)} aria-label="Dismiss message">
                  Dismiss
                </Button>
              </div>
            )}
            {list.error && list.rows && (
              <p className="lock-note" role="alert">
                <Icon name="error" size={16} />
                <span>Could not refresh the list: {list.error.error}. Showing the last one loaded.</span>
              </p>
            )}
            <DataTable
              label="Stored secrets"
              columns={columns}
              rows={list.rows}
              rowKey={(s) => s.name}
              loading={list.loading}
              error={list.error}
              missingRoute="GET /api/secrets"
              missingWhat="Secrets cannot be listed on this API."
              onRetry={reloadList}
              keyboard={false}
              empty={
                <EmptyState icon="secrets" title="No secrets yet.">
                  Webhook tools name one to sign their requests. Add one with the form{storeReady === false ? ' once SECRETS_KEY is set' : ''}.
                </EmptyState>
              }
              footer={
                list.rows && list.rows.length > 0 ? (
                  <p className="muted secrets-foot">
                    {count(list.rows.length)} {list.rows.length === 1 ? 'secret' : 'secrets'}, used <span className="mono">{count(totalUses)}</span>{' '}
                    {totalUses === 1 ? 'time' : 'times'} in the last 24 h. Uses count retrievals by workers; workers cache values for 5 min, so real use may be higher.
                  </p>
                ) : undefined
              }
            />
            {refs.status === 'partial' && refs.error && (
              <p className="lock-note" role="note">
                <Icon name="alert" size={16} />
                <span>{refs.error} Used-by lists may be incomplete.</span>
              </p>
            )}
            {refs.status === 'error' && refs.error && (
              <p className="lock-note" role="note">
                <Icon name="alert" size={16} />
                <span>{refs.error} Which tools name each secret is not known.</span>
                <Button size="small" variant="link" onClick={() => setRefNonce((n) => n + 1)}>
                  Check again
                </Button>
              </p>
            )}
          </Panel>

          {missing.length > 0 && (
            <Panel title="Named by tools but not stored" className="secrets-missing">
              <p className="muted">A live tool that names a missing secret fails on every call until it is stored. Older versions need it only if one is made live again.</p>
              <ul className="secrets-missing-list">
                {missing.map((m) => (
                  <li key={m.name}>
                    <div>
                      <Badge tone={m.live ? 'held' : 'neutral'} icon={m.live ? 'error' : 'dot'} outline={!m.live} filled={false}>
                        {m.live ? 'Missing, live version' : 'Missing, older version only'}
                      </Badge>{' '}
                      <span className="mono secret-name">{m.name}</span>
                      <div className="secrets-missing-refs">
                        <ReferenceList refs={m.refs} state={refs} compact />
                      </div>
                    </div>
                    <Button size="small" variant="outline" icon="secrets" disabled={!canStore} title={cannotStoreReason ?? undefined} aria-label={`Add ${m.name}`} onClick={() => fill(m.name)}>
                      Add
                    </Button>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </div>

        <aside className="secrets-side" aria-label="Add or replace a secret">
          <SecretForm
            secrets={list.rows}
            refs={refs}
            canStore={canStore}
            cannotStoreReason={cannotStoreReason}
            prefill={prefill}
            onSaved={onSaved}
            onListStale={reloadList}
            onStoreUnavailable={() => setStore503(true)}
          />
        </aside>
      </div>

      <RemoveDialog
        secret={removing}
        refs={removing ? refs.bySecret.get(removing.name) : undefined}
        refState={refs}
        onCancel={() => setRemoving(null)}
        onDone={(text, tone) => {
          setRemoving(null);
          setStatus({ tone, text });
          reloadList();
        }}
      />
    </Page>
  );
}

function StoreCard({ ready, configStatus }: { ready: boolean | null; configStatus: string }) {
  if (ready === true)
    return (
      <div className="secrets-store is-ready" role="status">
        <Icon name="ok" size={20} />
        <div>
          <p className="secrets-store-title">Encrypted store ready</p>
          <p className="muted">Values are encrypted on the API and only workers can read them, for a call. Nobody can read one back here.</p>
        </div>
      </div>
    );
  if (ready === false)
    return (
      <ConfigMissingState title="SECRETS_KEY is not set on the API: secrets cannot be stored or read. Set it and restart the API.">
        Names already stored are listed below. Adding and replacing are off until then; removing still works.
      </ConfigMissingState>
    );
  return (
    <div className="secrets-store is-unknown" role="status">
      <Icon name="dot" size={20} />
      <div>
        <p className="secrets-store-title">Store status not known</p>
        <p className="muted">
          {configStatus === 'loading' ? (
            'Checking GET /api/config…'
          ) : (
            <>
              <code className="mono">GET /api/config</code> did not answer, so this page cannot tell whether <code className="mono">SECRETS_KEY</code> is set. If it is not, storing a value
              fails and says so.
            </>
          )}
        </p>
      </div>
    </div>
  );
}

function RemoveDialog({
  secret,
  refs,
  refState,
  onCancel,
  onDone,
}: {
  secret: SecretInfo | null;
  refs: SecretRef[] | undefined;
  refState: ReferenceState;
  onCancel(): void;
  onDone(text: string, tone: 'live' | 'neutral' | 'check'): void;
}) {
  const [typed, setTyped] = useState('');
  useEffect(() => setTyped(''), [secret]);
  const name = secret?.name ?? '';
  const live = liveRefs(refs);
  const older = (refs ?? []).filter((r) => !r.live);
  const unknown = refState.status === 'loading' || refState.status === 'error';
  // Typed confirm when a live version names it, or when we cannot tell.
  const mustType = live.length > 0 || unknown;
  const typedOk = typed.trim() === name;

  return (
    <ConfirmDialog
      open={secret !== null}
      onCancel={onCancel}
      variant="destructive"
      title={<>Remove {name}?</>}
      confirmLabel={`Remove ${name}`}
      pendingLabel="Removing…"
      confirmDisabled={mustType && !typedOk}
      confirmDisabledReason="Type the name to confirm."
      onConfirm={async () => {
        const r = await deleteSecret(name);
        if (r.ok) {
          onDone(live.length ? `Removed ${name}. Tools that name it stop working on their next call.` : `Removed ${name}.`, 'neutral');
          return null;
        }
        if (r.status === 404) {
          onDone(`${name} was already removed, so there was nothing to remove.`, 'check');
          return null;
        }
        if (r.status === 0) return 'Could not reach the API. Nothing was removed; try again.';
        return `Not removed: ${r.error}.`;
      }}
    >
      <div className="secret-dialog">
        <p>The value is deleted on the API and cannot be recovered. To use this name again, store a new value.</p>
        {live.length > 0 && (
          <div className="secret-dialog-warn">
            <Icon name="alert" size={16} />
            <div>
              <p>
                <strong>Tools that name it stop working on their next call.</strong>
              </p>
              <ul className="secret-dialog-list">
                {live.map((r) => (
                  <li key={`${r.packId}@${r.version}`}>
                    <span className="mono">{r.tools.map((t) => t.name).join(', ')}</span> in <span className="mono">{r.packId} v{r.version}</span> (live)
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
        {older.length > 0 && (
          <p className="muted">
            Also named by {older.length === 1 ? 'older version' : 'older versions'}{' '}
            <span className="mono">{older.map((r) => `${r.packId} v${r.version}`).join(', ')}</span>. Making one live again would need this secret.
          </p>
        )}
        {!unknown && live.length === 0 && older.length === 0 && <p className="muted">No pack version names it.</p>}
        {unknown && <p className="muted">Which tools name it could not be checked, so confirm by typing its name.</p>}
        {mustType && (
          <TextField
            label={
              <>
                Type <span className="mono">{name}</span> to confirm
              </>
            }
            mono
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
          />
        )}
      </div>
    </ConfirmDialog>
  );
}
