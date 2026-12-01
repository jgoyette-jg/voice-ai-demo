/**
 * S12: what is live, which open calls are on which version, the versions, and a read-only view of one
 * version with Compare, Make live (validated) and Edit from this version.
 */
import { useEffect, useState } from 'react';
import { Badge, Band, Button, Chip, ConfirmDialog, DataTable, EmptyState, ErrorState, LanguageChip, LinkButton, LoadingState, Mono, OnCallLockNote, Page, PageHeader, Panel, StatusLine, type Column } from '../../components/index.ts';
import { getPackVersion } from '../../lib/api.ts';
import { useOnCallLock } from '../../lib/callSession.tsx';
import { shortDate } from '../../lib/format.ts';
import { navigate } from '../../lib/router.ts';
import { href, type MatchedRoute } from '../../lib/routes.ts';
import type { Pack, PackBody, PackVersionInfo } from '../../lib/types.ts';
import { usePackData } from './data.tsx';
import { isDirty, startDraft, useDraft } from './draft.ts';
import { MakeLiveDialog } from './MakeLive.tsx';
import { EFFECT_WORDS, hostOf, packLangs, isDevUrl, PHASE_WORDS, recipientHosts, toolEnabled } from './model.ts';
import { PackSubnav } from './parts.tsx';
import { TakingCallsPanel } from './Routing.tsx';

export function OpenCallsLine() {
  const { openByVersion } = usePackData();
  if (!openByVersion.length) return <p className="muted">No open calls on this pack right now.</p>;
  return (
    <p>
      Open calls:{' '}
      {openByVersion.map((o, i) => (
        <span key={o.version}>
          {i > 0 && ', '}
          <span className="mono">{o.count}</span> on <span className="mono">v{o.version}</span>
        </span>
      ))}
    </p>
  );
}

/** The cards that summarise one version's body. */
export function PackCards({ body }: { body: PackBody }) {
  const hosts = recipientHosts(body);
  const enabled = body.tools.filter(toolEnabled);
  const disabled = body.tools.filter((t) => !toolEnabled(t));
  return (
    <div className="pk-cards">
      <Panel title="Greeting" className="pk-card">
        <ol className="pk-greeting-list">
          {body.intake.greeting.map((g, i) => (
            <li key={i}>
              <LanguageChip code={g.language} />
              <span lang={g.language}>{g.text}</span>
            </li>
          ))}
        </ol>
      </Panel>
      <Panel title="Voices" className="pk-card">
        <dl className="pk-dl">
          {packLangs(body).map((l) => (
            <div key={l} className="pk-dl-row">
              <dt><LanguageChip code={l} /></dt>
              <dd>{body.voices[l]}</dd>
            </div>
          ))}
        </dl>
      </Panel>
      <Panel title={`Tools (${enabled.length} on, ${disabled.length} off)`} className="pk-card">
        <ul className="pk-tool-mini">
          {body.tools.map((t) => (
            <li key={t.name}>
              <Mono>{t.name}</Mono>
              <Chip tone={t.handler.kind === 'webhook' ? 'service' : 'neutral'} {...(t.handler.kind === 'webhook' ? { icon: 'webhook' as const } : {})}>
                {t.handler.kind === 'webhook' ? 'Webhook' : 'Built-in'}
              </Chip>
              {toolEnabled(t) ? (
                <Badge tone="live" icon="ok">
                  On
                </Badge>
              ) : (
                <Badge tone="stale" icon="gateBlocked" outline>
                  Off
                </Badge>
              )}
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title="Webhook recipients" className="pk-card">
        {hosts.length === 0 ? (
          <p className="muted">None. No enabled tool sends call content outside the desk.</p>
        ) : (
          <>
            <p className="muted">These hosts receive what callers say (health information) when their tool runs.</p>
            <ul className="pk-hosts">
              {hosts.map((h) => {
                const dev = body.tools.some((t) => t.handler.kind === 'webhook' && toolEnabled(t) && hostOf(t.handler.url) === h && isDevUrl(t.handler.url));
                return (
                  <li key={h}>
                    <span className="pk-host mono">{h}</span>
                    {dev && (
                      <Chip tone="check" icon="alert">
                        Development only
                      </Chip>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </Panel>
    </div>
  );
}

function versionColumns(id: string, live: number | null, openOn: Map<number, number>, onMakeLive: (v: number) => void, locked: boolean): Column<PackVersionInfo>[] {
  return [
    {
      key: 'version',
      header: 'Version',
      width: 140,
      cell: (v) => (
        <span className="pk-version-cell">
          <a href={href.packVersion(id, v.version)} className="mono">
            v{v.version}
          </a>
          {(v.live ?? v.active) && (
            <Badge tone="live" icon="live" filled>
              Live
            </Badge>
          )}
          {v.active && v.live === false && (
            <Badge tone="check" icon="clock" outline title="The newest version. New calls get it once its eval passes.">
              Awaiting eval
            </Badge>
          )}
        </span>
      ),
    },
    { key: 'note', header: 'Note', cell: (v) => (v.note ? v.note : <span className="muted">No note</span>) },
    { key: 'created', header: 'Created', width: 140, className: 'mono', cell: (v) => shortDate(v.createdAt, { time: true }) },
    { key: 'open', header: 'Open calls', width: 110, align: 'right', className: 'mono', cell: (v) => openOn.get(v.version) ?? 0 },
    {
      key: 'actions',
      header: <span className="visually-hidden">Actions</span>,
      width: 340,
      cell: (v) => (
        <span className="pk-row-actions">
          <LinkButton size="small" variant="ghost" href={href.packVersion(id, v.version)}>
            View
          </LinkButton>
          {!v.active && live !== null && (
            <LinkButton size="small" variant="ghost" href={href.packCompare(id, live, v.version)}>
              Compare with live
            </LinkButton>
          )}
          {!v.active && (
            <Button size="small" variant="outline" onClick={() => onMakeLive(v.version)} disabled={locked} title={locked ? 'You are on a call. Finish it to change settings.' : undefined}>
              Make live
            </Button>
          )}
        </span>
      ),
    },
  ];
}

export function VersionsTable({ limit }: { limit?: number }) {
  const { id, versions, active } = usePackData();
  const { locked } = useOnCallLock();
  const { openByVersion } = usePackData();
  const [target, setTarget] = useState<number | null>(null);
  const rows = versions ? (limit ? versions.slice(0, limit) : versions) : null;
  const openOn = new Map(openByVersion.map((o) => [o.version, o.count]));
  return (
    <>
      <DataTable
        label="Versions"
        columns={versionColumns(id, active?.version ?? null, openOn, setTarget, locked)}
        rows={rows}
        rowKey={(v) => String(v.version)}
        onOpen={(v) => navigate(href.packVersion(id, v.version))}
        keyboard={!limit}
      />
      {versions && versions.length === 1 && (
        <p className="muted">Only the built-in version exists. Publishing from the editor creates v2; you can always make v1 live again.</p>
      )}
      <MakeLiveDialog version={target} open={target !== null} onClose={() => setTarget(null)} />
    </>
  );
}

function DraftNotice() {
  const { id } = usePackData();
  const draft = useDraft(id);
  if (!isDirty(draft)) return null;
  return (
    <Band
      tone="neutral"
      icon="dot"
      title={
        <>
          You have an unsent draft based on <span className="mono">v{draft!.sourceVersion}</span>.
        </>
      }
      detail="It is kept in this browser only. Nothing changes for callers until you publish it."
      actions={
        <>
          <LinkButton href={href.packEdit(id)} variant="outline">
            Open the editor
          </LinkButton>
          <LinkButton href={href.packReview(id)} variant="outline">
            Review and publish
          </LinkButton>
        </>
      }
    />
  );
}

export function OverviewPage({ route }: { route: MatchedRoute }) {
  const { id, active, versions, failure } = usePackData();
  const { locked, reason } = useOnCallLock();
  if (!active || !versions) return null;
  const live = versions.find((v) => v.live ?? v.active);
  return (
    <Page>
      <PageHeader
        title={active.body.name}
        subtitle={
          <>
            <Mono>{id}</Mono> · {live ? <><span className="mono">v{live.version}</span> live</> : 'not live'}
            {live && live.version !== active.version && <> · <span className="mono">v{active.version}</span> awaiting eval</>}
          </>
        }
        actions={
          <>
            <LinkButton href={href.packTools(id)} icon="tools">
              Tools
            </LinkButton>
            <LinkButton href={href.packEdit(id)} variant="primary">
              Edit
            </LinkButton>
          </>
        }
      />
      <PackSubnav route={route} />
      {locked && <OnCallLockNote reason={reason} />}
      {failure && <StatusLine tone="check">Could not refresh: {failure.error} Showing what was loaded before.</StatusLine>}
      <DraftNotice />
      <Panel title="Calls on this pack">
        <OpenCallsLine />
        <p className="muted">Each call keeps the version it started on. Counted from the live call list.</p>
      </Panel>
      <TakingCallsPanel />
      <PackCards body={active.body} />
      <Panel title="Recent versions" actions={<LinkButton href={href.packVersions(id)} variant="link">All versions</LinkButton>}>
        <VersionsTable limit={5} />
      </Panel>
    </Page>
  );
}

export function VersionsPage({ route }: { route: MatchedRoute }) {
  const { id, active, failure } = usePackData();
  const { locked, reason } = useOnCallLock();
  if (!active) return null;
  return (
    <Page>
      <PageHeader title={`${active.body.name}: versions`} subtitle={<>Every version is kept and never changes. Making one live affects new calls only.</>} back={{ href: href.pack(id), label: 'Pack overview' }} />
      <PackSubnav route={route} />
      {locked && <OnCallLockNote reason={reason} />}
      {failure && <StatusLine tone="check">Could not refresh: {failure.error}</StatusLine>}
      <Panel>
        <OpenCallsLine />
      </Panel>
      <VersionsTable />
    </Page>
  );
}

function VersionDetails({ body }: { body: PackBody }) {
  return (
    <div className="pk-readonly">
      <Panel title="Intake instructions">
        <pre className="pk-pre">{body.intake.instructions}</pre>
      </Panel>
      <Panel title="While waiting for a person">
        <pre className="pk-pre">{body.intake.waiting.trim()}</pre>
      </Panel>
      <Panel title="Bridging line">
        <dl className="pk-dl">
          {packLangs(body).map((l) => (
            <div key={l} className="pk-dl-row">
              <dt>
                <LanguageChip code={l} />
              </dt>
              <dd lang={l}>{body.intake.bridging[l]}</dd>
            </div>
          ))}
        </dl>
      </Panel>
      <Panel title="Interpretation">
        <dl className="pk-dl">
          <div className="pk-dl-row">
            <dt>Setting</dt>
            <dd>{body.interpretation.setting}</dd>
          </div>
          <div className="pk-dl-row">
            <dt>Caller</dt>
            <dd>{body.interpretation.caller}</dd>
          </div>
          <div className="pk-dl-row">
            <dt>Staff</dt>
            <dd>{body.interpretation.staff}</dd>
          </div>
          <div className="pk-dl-row">
            <dt>Caller, when unsure</dt>
            <dd>{body.interpretation.callerUnsure}</dd>
          </div>
        </dl>
      </Panel>
      <Panel title={`Glossary (${Object.keys(body.glossary).length} terms)`}>
        <ul className="pk-gloss-mini">
          {Object.entries(body.glossary).map(([k, entry]) => (
            <li key={k}>
              <Mono>{k}</Mono>: {Array.isArray(entry) ? `${entry.join(', ')} (any language)` : packLangs(body).map((l) => `${l.toUpperCase()} ${(entry[l] ?? []).join(', ') || '(none)'}`).join('; ')}
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title="Outbound">
        <dl className="pk-dl">
          {packLangs(body).map((l) => (
            <div key={`opening-${l}`} className="pk-dl-row">
              <dt>Opening {l.toUpperCase()}</dt>
              <dd lang={l}>{body.outbound.opening[l]}</dd>
            </div>
          ))}
          {packLangs(body).map((l) => (
            <div key={`voicemail-${l}`} className="pk-dl-row">
              <dt>Voicemail {l.toUpperCase()}</dt>
              <dd lang={l}>{body.outbound.voicemail[l]}</dd>
            </div>
          ))}
          {Object.entries(body.outbound.reasons).map(([k, v]) => (
            <div key={k} className="pk-dl-row">
              <dt className="mono">{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
          <div className="pk-dl-row">
            <dt>Default reason</dt>
            <dd>{body.outbound.defaultReason}</dd>
          </div>
        </dl>
        <details>
          <summary>Preamble (instructions to the AI)</summary>
          <pre className="pk-pre">{body.outbound.preamble.trim()}</pre>
        </details>
      </Panel>
      <Panel title="Tools">
        <ul className="pk-tool-mini">
          {body.tools.map((t) => (
            <li key={t.name}>
              <Mono>{t.name}</Mono>
              <span className="muted">
                {t.handler.kind === 'webhook' ? `Webhook to ${hostOf(t.handler.url) ?? t.handler.url}` : 'Built-in'} · {t.phases.map((p) => PHASE_WORDS[p]).join(' + ')} · {EFFECT_WORDS[t.effect]} · {toolEnabled(t) ? 'On' : 'Off'}
              </span>
            </li>
          ))}
        </ul>
      </Panel>
      <details className="pk-json-details">
        <summary>All of this version as JSON</summary>
        <pre className="pk-pre mono">{JSON.stringify(body, null, 2)}</pre>
      </details>
    </div>
  );
}

export function VersionPage({ route }: { route: MatchedRoute }) {
  const { id, active, versions } = usePackData();
  const { locked, reason } = useOnCallLock();
  const draft = useDraft(id);
  const v = Number(route.params.version);
  const [pack, setPack] = useState<{ status: 'loading' } | { status: 'ok'; pack: Pack } | { status: 'error'; error: string; notFound: boolean }>({ status: 'loading' });
  const [makeLive, setMakeLive] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!Number.isInteger(v) || v < 1) return setPack({ status: 'error', error: 'That is not a version number.', notFound: true });
    let live = true;
    setPack({ status: 'loading' });
    void getPackVersion(id, v).then((r) => {
      if (!live) return;
      setPack(r.ok ? { status: 'ok', pack: r.data } : { status: 'error', error: r.error, notFound: r.status === 404 });
    });
    return () => {
      live = false;
    };
  }, [id, v, nonce]);

  if (!active) return null;
  const info = versions?.find((x) => x.version === v);
  const isLive = active.version === v;

  const editFrom = () => {
    if (pack.status !== 'ok') return;
    startDraft(id, { version: v, body: pack.pack.body }, active.version);
    navigate(href.packEdit(id));
  };

  return (
    <Page>
      <PageHeader
        title={
          <>
            {active.body.name}: <span className="mono">v{v}</span>
          </>
        }
        subtitle={info ? `${info.note ?? 'No note'} · created ${shortDate(info.createdAt, { time: true })}` : undefined}
        back={{ href: href.packVersions(id), label: 'All versions' }}
        actions={
          pack.status === 'ok' ? (
            <>
              {!isLive && (
                <LinkButton href={href.packCompare(id, active.version, v)} icon="handover">
                  Compare with live
                </LinkButton>
              )}
              <Button onClick={() => (isDirty(draft) ? setConfirmReplace(true) : editFrom())} disabled={locked}>
                Edit from this version
              </Button>
              {!isLive && (
                <Button variant="primary" onClick={() => setMakeLive(true)} disabled={locked} disabledReason={locked ? reason : null}>
                  Make live
                </Button>
              )}
            </>
          ) : undefined
        }
      />
      <PackSubnav route={route} />
      {locked && <OnCallLockNote reason={reason} />}
      {isLive ? (
        <StatusLine tone="live">
          This is the live version. New calls use it.
        </StatusLine>
      ) : (
        <Band
          tone="neutral"
          icon="history"
          title={
            <>
              Viewing <span className="mono">v{v}</span>. <span className="mono">v{active.version}</span> is live.
            </>
          }
          detail="This is a read-only view. Edit from this version to start a draft with its content."
        />
      )}
      {pack.status === 'loading' && <LoadingState rows={4} label={`Loading v${v}`} />}
      {pack.status === 'error' &&
        (pack.notFound ? (
          <EmptyState icon="alert" title={`There is no v${v} of this pack.`} action={<LinkButton href={href.packVersions(id)}>All versions</LinkButton>} />
        ) : (
          <ErrorState title={`Could not load v${v}.`} reason={pack.error} onRetry={() => setNonce((n) => n + 1)} />
        ))}
      {pack.status === 'ok' && (
        <>
          <PackCards body={pack.pack.body} />
          <VersionDetails body={pack.pack.body} />
        </>
      )}
      <MakeLiveDialog version={v} open={makeLive} onClose={() => setMakeLive(false)} />
      <ConfirmDialog
        open={confirmReplace}
        onCancel={() => setConfirmReplace(false)}
        title="Replace your draft?"
        confirmLabel={`Start from v${v}`}
        variant="destructive"
        onConfirm={() => {
          setConfirmReplace(false);
          editFrom();
          return null;
        }}
      >
        <p>
          You have unsent changes based on <span className="mono">v{draft?.sourceVersion}</span>. Starting from <span className="mono">v{v}</span> removes them from this browser.
        </p>
      </ConfirmDialog>
    </Page>
  );
}
