/**
 * S15: the tools list and the tool editor. Built-ins keep a locked contract (BUILTIN_CONTRACTS);
 * webhooks are explicit recipients of patient data, with the host shown large, the allowlist status,
 * a secret picked by name only, and an acknowledgement before one is added or enabled. Every change
 * here is a draft change, published from Review.
 */
import { BUILTIN_CONTRACTS } from '@desk/packs';
import { useEffect, useId, useState } from 'react';
import {
  Band,
  Button,
  Checkbox,
  Chip,
  ConfirmDialog,
  DataTable,
  Dialog,
  EmptyState,
  FieldIssue,
  Icon,
  IconButton,
  LinkButton,
  Mono,
  OnCallLockNote,
  Page,
  PageHeader,
  Panel,
  PlannedState,
  RadioGroup,
  Select,
  Switch,
  TextArea,
  TextField,
  type Column,
} from '../../components/index.ts';
import { listSecrets } from '../../lib/api.ts';
import { useConfig } from '../../lib/config.tsx';
import { shortDate } from '../../lib/format.ts';
import { navigate } from '../../lib/router.ts';
import { href, type MatchedRoute } from '../../lib/routes.ts';
import { SECRET_NAME } from '../../lib/secretName.ts';
import type { SecretInfo, ToolSpec } from '../../lib/types.ts';
import { usePackData } from './data.tsx';
import { useStableKeys } from './stableKeys.ts';
import { EFFECT_WORDS, GUARDED_TOOLS, hostOf, isDevUrl, LIMITS, PHASE_WORDS, recipientHosts, toolEnabled } from './model.ts';
import { ConflictBanner, DraftFooter, PackSubnav } from './parts.tsx';
import { useWorking } from './working.tsx';

const DEFAULT_TIMEOUT_MS = 5000; // packages/tools/src/index.ts
type SecretsState = { status: 'loading' } | { status: 'ok'; list: SecretInfo[] } | { status: 'unavailable'; error: string } | { status: 'error'; error: string };

function useSecrets(): SecretsState {
  const [s, setS] = useState<SecretsState>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    void listSecrets().then((r) => {
      if (!live) return;
      if (r.ok) setS({ status: 'ok', list: r.data });
      else if (r.status === 503) setS({ status: 'unavailable', error: r.error });
      else setS({ status: 'error', error: r.error });
    });
    return () => {
      live = false;
    };
  }, []);
  return s;
}

/** Hosts allowed by WEBHOOK_ALLOWED_HOSTS, when GET /api/config reports them. */
function useAllowlist(): Set<string> | null {
  const { config } = useConfig();
  return config ? new Set(config.webhookHosts.map((h) => h.toLowerCase())) : null;
}

function AllowlistStatus({ host }: { host: string | null }) {
  const allow = useAllowlist();
  if (!host) return null;
  if (!allow)
    return (
      <span className="pk-host-status muted">
        <Icon name="lock" size={14} /> This API does not report its allowed hosts (<code className="mono">GET /api/config</code>). Check tells you.
      </span>
    );
  return allow.has(host.toLowerCase()) ? (
    <span className="pk-host-status tone-live">
      <Icon name="ok" size={14} /> Allowed host (in <code className="mono">WEBHOOK_ALLOWED_HOSTS</code>)
    </span>
  ) : (
    <span className="pk-host-status tone-held">
      <Icon name="gateBlocked" size={14} /> Not in <code className="mono">WEBHOOK_ALLOWED_HOSTS</code>: Check refuses it and workers will not call it
    </span>
  );
}

/** Asks before a host becomes a recipient of what callers say. */
function AckDialog({ host, open, onCancel, onConfirm, confirmLabel }: { host: string; open: boolean; onCancel: () => void; onConfirm: () => void; confirmLabel: string }) {
  const [ticked, setTicked] = useState(false);
  useEffect(() => {
    if (open) setTicked(false);
  }, [open]);
  return (
    <ConfirmDialog
      open={open}
      onCancel={onCancel}
      title="Send call content to this host?"
      confirmLabel={confirmLabel}
      confirmVariant="primary"
      confirmDisabled={!ticked}
      confirmDisabledReason="Tick the box first."
      onConfirm={() => {
        onConfirm();
        return null;
      }}
    >
      <p className="pk-host-large mono">{host}</p>
      <Checkbox
        checked={ticked}
        onChange={setTicked}
        label={
          <>
            <span className="mono">{host}</span> will receive what callers say (health information).
          </>
        }
        help="The AI sends the tool's arguments, which can carry the caller's words, with the call id and language. This is a draft change until you publish."
      />
    </ConfirmDialog>
  );
}

/** Toggling a tool: disabling a guarded one or enabling a webhook asks first. */
function useToggle() {
  const w = useWorking();
  const { active } = usePackData();
  const [pending, setPending] = useState<{ kind: 'guard' | 'ack'; index: number; host?: string } | null>(null);
  const liveHosts = new Set(active ? recipientHosts(active.body) : []);
  const apply = (index: number, on: boolean) => w.edit((b) => void (b.tools[index]!.enabled = on));
  const request = (index: number, on: boolean) => {
    const t = w.body.tools[index];
    if (!t) return;
    if (!on && GUARDED_TOOLS[t.name]) return setPending({ kind: 'guard', index });
    if (on && t.handler.kind === 'webhook') {
      const host = hostOf(t.handler.url);
      if (host && !liveHosts.has(host) && !w.draft?.acknowledged.includes(host)) return setPending({ kind: 'ack', index, host });
    }
    apply(index, on);
  };
  const t = pending ? w.body.tools[pending.index] : undefined;
  const dialogs = (
    <>
      <ConfirmDialog
        open={pending?.kind === 'guard'}
        onCancel={() => setPending(null)}
        title={`Disable ${t?.name ?? ''}?`}
        confirmLabel={`Disable ${t?.name ?? ''}`}
        variant="destructive"
        onConfirm={() => {
          if (pending) apply(pending.index, false);
          setPending(null);
          return null;
        }}
      >
        <p>{t ? GUARDED_TOOLS[t.name] : ''}</p>
        <p className="muted">This is a draft change. Review shows it first, before anything else.</p>
      </ConfirmDialog>
      {pending?.kind === 'ack' && pending.host && (
        <AckDialog
          host={pending.host}
          open
          confirmLabel={`Enable ${t?.name ?? 'tool'}`}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            w.acknowledge(pending.host!);
            apply(pending.index, true);
            setPending(null);
          }}
        />
      )}
    </>
  );
  return { request, dialogs };
}

function KindChip({ t }: { t: ToolSpec }) {
  return t.handler.kind === 'webhook' ? (
    <Chip tone="service" icon="webhook">
      Webhook
    </Chip>
  ) : (
    <Chip icon="lock">Built-in</Chip>
  );
}

function PhaseChips({ t }: { t: ToolSpec }) {
  return (
    <span className="pk-chip-row">
      {t.phases.map((p) => (
        <Chip key={p}>{PHASE_WORDS[p]}</Chip>
      ))}
    </span>
  );
}

function AddWebhookDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const w = useWorking();
  const secrets = useSecrets();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('https://');
  const [ticked, setTicked] = useState(false);
  useEffect(() => {
    if (open) {
      setName('');
      setUrl('https://');
      setTicked(false);
    }
  }, [open]);
  const host = hostOf(url);
  const taken = w.body.tools.some((t) => t.name === name);
  const nameOk = /^[a-z][a-z0-9_]{0,63}$/.test(name) && !taken;
  const ok = nameOk && !!host && ticked;
  const add = () => {
    const firstSecret = secrets.status === 'ok' ? secrets.list[0]?.name : undefined;
    w.edit((b) =>
      void b.tools.push({
        name,
        description: '',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
        phases: ['intake'],
        effect: 'read',
        enabled: true,
        handler: { kind: 'webhook', url, secret: firstSecret ?? `${name.replace(/_/g, '-').slice(0, 58)}-hook`.replace(/^[^a-z]+/, 'x'), auth: 'hmac' },
      }),
    );
    if (host) w.acknowledge(host);
    onClose();
    navigate(href.packTool(w.id, name));
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add a webhook tool"
      footer={
        <>
          <Button size="large" onClick={onClose} autoFocus>
            Cancel
          </Button>
          <Button size="large" variant="primary" onClick={add} disabled={!ok} disabledReason={!ok ? (!nameOk ? 'Give it an unused snake_case name.' : !host ? 'Enter a full URL.' : 'Tick the box first.') : null}>
            Add tool
          </Button>
        </>
      }
    >
      <div className="pk-dialog-stack">
        <TextField label="Name" value={name} mono help="snake_case. The AI sees this name." onChange={(e) => setName(maskName(e.target.value))} error={taken ? 'A tool with this name already exists.' : null} />
        <TextField label="Endpoint URL" value={url} mono type="url" onChange={(e) => setUrl(e.target.value.trim())} help="https only; plain http only for localhost, during development." />
        {host && (
          <div className="pk-host-box">
            <span className="pk-host-large mono">{host}</span>
            <AllowlistStatus host={host} />
            {isDevUrl(url) && <DevChip />}
          </div>
        )}
        {host && (
          <Checkbox
            checked={ticked}
            onChange={setTicked}
            label={
              <>
                <span className="mono">{host}</span> will receive what callers say (health information).
              </>
            }
          />
        )}
        <p className="muted">It starts as a draft change, signed with HMAC. Set its description, parameters and secret next.</p>
      </div>
    </Dialog>
  );
}

const maskName = (v: string) =>
  v
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 64);

function DevChip() {
  return (
    <Chip tone="check" icon="alert">
      Development only: http://localhost
    </Chip>
  );
}

export function ToolsPage({ route }: { route: MatchedRoute }) {
  const { id, active } = usePackData();
  const w = useWorking();
  const { request, dialogs } = useToggle();
  const [adding, setAdding] = useState(false);
  const allow = useAllowlist();
  if (!active) return null;
  const columns: Column<ToolSpec>[] = [
    {
      key: 'name',
      header: 'Tool',
      cell: (t) => (
        <a href={href.packTool(id, t.name)} className="mono pk-tool-link">
          {t.name}
        </a>
      ),
    },
    { key: 'kind', header: 'Kind', width: 130, cell: (t) => <KindChip t={t} /> },
    { key: 'phases', header: 'When', width: 170, cell: (t) => <PhaseChips t={t} /> },
    { key: 'effect', header: 'Effect', width: 110, cell: (t) => EFFECT_WORDS[t.effect] },
    {
      key: 'host',
      header: 'Sends to',
      cell: (t) => {
        if (t.handler.kind !== 'webhook') return <span className="muted">Stays in the desk</span>;
        const h = hostOf(t.handler.url);
        return (
          <span className="pk-host-cell">
            <span className="mono">{h ?? t.handler.url}</span>
            {isDevUrl(t.handler.url) && <DevChip />}
            {h && allow && !allow.has(h.toLowerCase()) && (
              <Chip tone="held" icon="gateBlocked">
                Host not allowed
              </Chip>
            )}
          </span>
        );
      },
    },
    {
      key: 'issues',
      header: 'Check',
      width: 120,
      cell: (t) => {
        const i = w.body.tools.indexOf(t);
        const n = w.issuesUnder(`tools.${i}`).length;
        if (!w.draft?.check) return <span className="muted">Not checked</span>;
        return n ? (
          <span className="tone-held pk-inline">
            <Icon name="error" size={14} /> {n} {n === 1 ? 'problem' : 'problems'}
          </span>
        ) : (
          <span className="muted pk-inline">
            <Icon name="ok" size={14} /> No problems
          </span>
        );
      },
    },
    {
      key: 'enabled',
      header: 'Enabled',
      width: 140,
      cell: (t) => (
        <Switch
          label={<span className="visually-hidden">{t.name} enabled</span>}
          checked={toolEnabled(t)}
          disabled={w.locked}
          onChange={(on) => request(w.body.tools.indexOf(t), on)}
        />
      ),
    },
  ];
  return (
    <Page className="pk-editor-page">
      <PageHeader
        title={`Tools: ${active.body.name}`}
        subtitle="What the AI can do on a call. Changes here are part of your draft: nothing changes for callers until you publish."
        actions={
          <Button icon="webhook" variant="primary" onClick={() => setAdding(true)} disabled={w.locked} disabledReason={w.locked ? w.lockReason : null}>
            Add webhook tool
          </Button>
        }
      />
      <PackSubnav route={route} />
      {w.locked && <OnCallLockNote reason={w.lockReason} />}
      <ConflictBanner />
      <DataTable label="Tools" columns={columns} rows={w.body.tools} rowKey={(t) => t.name} onOpen={(t) => navigate(href.packTool(id, t.name))} empty={<EmptyState title="This pack has no tools." />} />
      <p className="muted">Built-in tools run inside the desk and keep a fixed contract. Webhook tools send the AI's arguments to an outside host, signed with a stored secret.</p>
      {dialogs}
      <AddWebhookDialog open={adding} onClose={() => setAdding(false)} />
      <DraftFooter />
    </Page>
  );
}

// ---- Tool editor ----

type Prop = { type?: string; description?: string; enum?: unknown[]; items?: unknown; [k: string]: unknown };
const PARAM_TYPES = ['string', 'number', 'integer', 'boolean', 'array'] as const;

function ParametersTable({ index }: { index: number }) {
  const w = useWorking();
  const t = w.body.tools[index]!;
  const props = ((t.parameters as { properties?: Record<string, Prop> }).properties ?? {}) as Record<string, Prop>;
  const required = new Set(((t.parameters as { required?: string[] }).required ?? []) as string[]);
  const contract = t.handler.kind === 'builtin' ? (BUILTIN_CONTRACTS[t.handler.name] ?? {}) : {};
  const [newName, setNewName] = useState('');
  const [renames, setRenames] = useState<Record<string, string>>({});
  // Rows keep their key through a rename, so focus stays in the renamed row.
  const rowKeys = useStableKeys();
  const base = useId();

  const setParams = (fn: (p: { properties: Record<string, Prop>; required: string[] }) => void) =>
    w.edit((b) => {
      const params = b.tools[index]!.parameters as { type: 'object'; properties?: Record<string, Prop>; required?: string[] };
      const p = { properties: { ...(params.properties ?? {}) }, required: [...(params.required ?? [])] };
      fn(p);
      params.properties = p.properties;
      params.required = p.required;
    });
  const rename = (from: string, to: string) =>
    setParams((p) => {
      const out: Record<string, Prop> = {};
      for (const [k, v] of Object.entries(p.properties)) out[k === from ? to : k] = v;
      p.properties = out;
      p.required = p.required.map((r) => (r === from ? to : r));
    });
  const issues = w.issuesUnder(`tools.${index}.parameters`);
  const entries = Object.entries(props);
  const addName = maskName(newName);
  return (
    <fieldset className="pk-fieldset">
      <legend className="field-label">Parameters</legend>
      <p className="field-help">What the AI must give when it calls this tool. Descriptions tell it what to put in each one.</p>
      {entries.length === 0 ? (
        <p className="muted">No parameters.</p>
      ) : (
        <div className="table-wrap">
          <table className="table pk-param-table">
            <caption className="visually-hidden">Parameters of {t.name}</caption>
            <thead>
              <tr>
                <th scope="col" style={{ width: 200 }}>
                  Name
                </th>
                <th scope="col" style={{ width: 130 }}>
                  Type
                </th>
                <th scope="col">Description for the AI</th>
                <th scope="col" style={{ width: 100 }}>
                  Required
                </th>
                <th scope="col" style={{ width: 56 }}>
                  <span className="visually-hidden">Remove</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map(([k, p]) => {
                const locked = k in contract;
                const shown = renames[k] ?? k;
                const commit = () => {
                  const to = maskName(shown);
                  setRenames((r) => {
                    const n = { ...r };
                    delete n[k];
                    return n;
                  });
                  if (to && to !== k && !(to in props)) {
                    rowKeys.move(k, to);
                    rename(k, to);
                  }
                };
                return (
                  <tr key={rowKeys.keyOf(k)} className={locked ? 'pk-locked-row' : undefined}>
                    <td>
                      {locked ? (
                        <span className="pk-locked-name">
                          <Icon name="lock" size={14} label="Locked" /> <Mono>{k}</Mono>
                        </span>
                      ) : (
                        <>
                          <label className="visually-hidden" htmlFor={`${base}-n-${k}`}>
                            Parameter name {k}
                          </label>
                          <input id={`${base}-n-${k}`} className="input mono pk-input-small" value={shown} onChange={(e) => setRenames((r) => ({ ...r, [k]: e.target.value }))} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), commit())} />
                        </>
                      )}
                      {locked && <span className="pk-locked-note">Required by the built-in handler</span>}
                    </td>
                    <td>
                      {locked ? (
                        <Mono>{contract[k]}</Mono>
                      ) : (
                        <>
                          <label className="visually-hidden" htmlFor={`${base}-t-${k}`}>
                            Type of {k}
                          </label>
                          <select
                            id={`${base}-t-${k}`}
                            className="input select pk-input-small"
                            value={p.type ?? 'string'}
                            onChange={(e) =>
                              setParams((x) => {
                                const next: Prop = { ...x.properties[k], type: e.target.value };
                                if (e.target.value === 'array') next.items ??= { type: 'string' };
                                else delete next.items;
                                x.properties[k] = next;
                              })
                            }
                          >
                            {PARAM_TYPES.map((ty) => (
                              <option key={ty} value={ty}>
                                {ty}
                              </option>
                            ))}
                          </select>
                        </>
                      )}
                      {Array.isArray(p.enum) && <span className="pk-locked-note">One of: {p.enum.map(String).join(', ')}</span>}
                    </td>
                    <td>
                      <label className="visually-hidden" htmlFor={`${base}-d-${k}`}>
                        Description of {k}
                      </label>
                      <textarea id={`${base}-d-${k}`} className="input textarea pk-input-small" rows={2} value={p.description ?? ''} onChange={(e) => setParams((x) => void (x.properties[k] = { ...x.properties[k], description: e.target.value || undefined }))} />
                    </td>
                    <td>
                      <label className="pk-req">
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={required.has(k)}
                          disabled={locked}
                          onChange={(e) => setParams((x) => void (x.required = e.target.checked ? [...new Set([...x.required, k])] : x.required.filter((r) => r !== k)))}
                        />
                        <span>{locked ? 'Always' : 'Required'}</span>
                      </label>
                    </td>
                    <td>
                      {!locked && (
                        <IconButton
                          icon="close"
                          label={`Remove the parameter ${k}`}
                          onClick={() =>
                            setParams((x) => {
                              delete x.properties[k];
                              x.required = x.required.filter((r) => r !== k);
                            })
                          }
                        />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {Object.keys(contract).length > 0 && (
        <p className="field-help">
          <Icon name="lock" size={14} /> The <Mono>{t.handler.kind === 'builtin' ? t.handler.name : ''}</Mono> handler needs {Object.entries(contract).map(([k, ty]) => `${k} (${ty})`).join(', ')}. You can change their descriptions, not their names or types.
        </p>
      )}
      {issues.map((m) => (
        <FieldIssue key={m}>{m}</FieldIssue>
      ))}
      <div className="pk-inline-add">
        <TextField label="New parameter" value={newName} mono onChange={(e) => setNewName(e.target.value)} error={addName && addName in props ? 'That parameter already exists.' : null} />
        <Button
          disabled={!addName || addName in props}
          onClick={() => {
            setParams((x) => void (x.properties[addName] = { type: 'string' }));
            setNewName('');
          }}
        >
          Add parameter
        </Button>
      </div>
    </fieldset>
  );
}

function SecretPicker({ index }: { index: number }) {
  const w = useWorking();
  const secrets = useSecrets();
  const t = w.body.tools[index]!;
  if (t.handler.kind !== 'webhook') return null;
  const current = t.handler.secret;
  const issues = w.issuesUnder(`tools.${index}.handler.secret`);
  const set = (v: string) => w.edit((b) => void ((b.tools[index]!.handler as { secret: string }).secret = v));
  if (secrets.status === 'loading') return <p className="muted">Loading the stored secret names…</p>;
  if (secrets.status === 'unavailable' || secrets.status === 'error')
    return (
      <div className="pk-fieldset">
        <TextField label="Secret (by name)" value={current} mono onChange={(e) => set(e.target.value.toLowerCase())} error={issues.join(' ') || null} help="Only the name is stored in the pack, never the value." />
        <p className="pk-warn">
          <Icon name="lock" size={16} />
          <span>{secrets.status === 'unavailable' ? `The secrets store is unavailable (${secrets.error}). Its names cannot be listed, so whether ${current} exists is unknown.` : `Could not list secrets: ${secrets.error}`}</span>
        </p>
      </div>
    );
  const names = secrets.list.map((s) => s.name);
  const exists = names.includes(current);
  const info = secrets.list.find((s) => s.name === current);
  const options = [...(exists || !current ? [] : [{ value: current, label: `${current} (not stored)` }]), ...names.map((n) => ({ value: n, label: n }))];
  return (
    <div className="pk-fieldset">
      {options.length ? (
        <Select label="Secret (by name)" value={current} options={options} onChange={(e) => set(e.target.value)} error={issues.join(' ') || null} help="Only the name is stored in the pack. The value stays in the secrets store; workers fetch it when the tool runs." />
      ) : (
        <p className="muted">No secrets are stored yet.</p>
      )}
      {exists && info ? (
        <p className="pk-inline tone-live">
          <Icon name="ok" size={16} /> <Mono>{current}</Mono>&nbsp;exists · last set {shortDate(info.rotatedAt)} · used {info.recentUses} {info.recentUses === 1 ? 'time' : 'times'} in 24 h
        </p>
      ) : (
        current && (
          <p className="pk-inline tone-held">
            <Icon name="error" size={16} /> Add <Mono>{current}</Mono>&nbsp;under Secrets before publishing.{' '}
            <a href={href.secrets()}>Open Secrets</a>
          </p>
        )
      )}
      {!SECRET_NAME.test(current) && <FieldIssue>A secret name is 3 to 64 lowercase letters, digits and dashes, starting with a letter.</FieldIssue>}
    </div>
  );
}

function EndpointReceives({ t }: { t: ToolSpec & { handler: { kind: 'webhook' } } }) {
  const props = Object.keys(((t.parameters as { properties?: object }).properties ?? {}) as object);
  const args = Object.fromEntries(props.map((p) => [p, `<${p}>`]));
  const payload = { tool: t.name, arguments: args, call: { id: '<call id>', language: '<en|es>', phase: '<intake|waiting>' }, pack: { id: '<pack id>', version: '<version>' } };
  const headers =
    t.handler.auth === 'bearer'
      ? ['content-type: application/json', 'authorization: Bearer <the secret itself>']
      : ['content-type: application/json', 'x-desk-timestamp: <unix seconds>', 'x-desk-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>" with the secret>'];
  return (
    <Panel title="What your endpoint receives">
      <p className="muted pk-small">Placeholders only. Argument values come from the AI and can carry what the caller said.</p>
      <pre className="pk-pre mono">{`POST ${t.handler.url}\n${headers.join('\n')}\n\n${JSON.stringify(payload, null, 2)}`}</pre>
      <p className="muted pk-small">
        It must answer within the timeout with a JSON object of at most 16 KB. Redirects are refused. {t.handler.auth === 'hmac' ? 'Reject a timestamp more than a few minutes old so a captured request cannot be replayed.' : ''}
      </p>
    </Panel>
  );
}

export function ToolEditorPage({ route }: { route: MatchedRoute }) {
  const { id, active } = usePackData();
  const w = useWorking();
  const name = route.params.name ?? '';
  const [index, setIndex] = useState(() => w.body.tools.findIndex((t) => t.name === name));
  const [removing, setRemoving] = useState(false);
  const { request, dialogs } = useToggle();
  const [urlAck, setUrlAck] = useState<string | null>(null);

  useEffect(() => {
    if (w.body.tools[index]?.name !== name) setIndex(w.body.tools.findIndex((t) => t.name === name));
  }, [name, w.body.tools, index]);

  if (!active) return null;
  const t = w.body.tools[index];
  if (!t)
    return (
      <Page>
        <PageHeader title="Tool not found" back={{ href: href.packTools(id), label: 'All tools' }} />
        <EmptyState icon="tools" title={`There is no tool called ${name} in this ${w.draft ? 'draft' : 'pack'}.`} action={<LinkButton href={href.packTools(id)}>All tools</LinkButton>} />
      </Page>
    );

  const at = `tools.${index}`;
  const err = (p: string) => w.issuesUnder(`${at}.${p}`).join(' ') || null;
  const edit = (fn: (x: ToolSpec) => void) => w.edit((b) => fn(b.tools[index]!));
  const contract = t.handler.kind === 'builtin' ? BUILTIN_CONTRACTS[t.handler.name] : undefined;
  const host = t.handler.kind === 'webhook' ? hostOf(t.handler.url) : null;
  const ownIssues = w.issues[at] ?? [];
  const descLen = t.description.length;

  const rename = (v: string) => {
    const next = maskName(v);
    edit((x) => void (x.name = next));
    if (next) navigate(href.packTool(id, next), { replace: true });
  };

  // A changed URL that points at a new host needs the same acknowledgement as enabling.
  const liveHosts = new Set(recipientHosts(active.body));
  const needsAck = !!host && toolEnabled(t) && t.handler.kind === 'webhook' && !liveHosts.has(host) && !w.draft?.acknowledged.includes(host);

  return (
    <Page className="pk-editor-page">
      <PageHeader
        title={<Mono>{t.name || '(no name)'}</Mono>}
        subtitle={
          <span className="pk-chip-row">
            <KindChip t={t} /> <PhaseChips t={t} /> <span>{EFFECT_WORDS[t.effect]}</span>
          </span>
        }
        back={{ href: href.packTools(id), label: 'All tools' }}
        actions={<Switch label="Enabled" checked={toolEnabled(t)} disabled={w.locked} onChange={(on) => request(index, on)} />}
      />
      <PackSubnav route={route} />
      {w.locked && <OnCallLockNote reason={w.lockReason} />}
      <ConflictBanner />
      {ownIssues.map((m) => (
        <FieldIssue key={m}>{m}</FieldIssue>
      ))}
      {needsAck && (
        <Band
          tone="held"
          icon="webhook"
          title={
            <>
              Adds a recipient of patient data: <span className="mono">{host}</span>
            </>
          }
          detail="Confirm it here or in Review before publishing."
          actions={
            <Button variant="outline" onClick={() => setUrlAck(host)} disabled={w.locked}>
              Confirm recipient
            </Button>
          }
        />
      )}
      <div className="pk-tool-grid">
        <fieldset className="pk-lock-fieldset" disabled={w.locked}>
          <legend className="visually-hidden">Tool {t.name}</legend>
          <div className="pk-form-stack">
            <Panel title="What the AI sees">
              <TextField label="Name" value={t.name} mono onChange={(e) => rename(e.target.value)} error={err('name')} help="snake_case. Instructions that name this tool must use the same name." />
              <TextArea
                label="Description"
                value={t.description}
                rows={4}
                maxLength={LIMITS.description}
                onChange={(e) => edit((x) => void (x.description = e.target.value))}
                help={descLen < 20 ? `The AI chooses tools by this text. At least 20 characters (${20 - descLen} more).` : 'The AI chooses tools by this text.'}
                error={err('description')}
              />
              <fieldset className="pk-fieldset">
                <legend className="field-label">When the AI can use it</legend>
                {(['intake', 'waiting'] as const).map((p) => {
                  const on = t.phases.includes(p);
                  const last = on && t.phases.length === 1;
                  return (
                    <Checkbox
                      key={p}
                      label={p === 'intake' ? 'Intake: before a person is asked for' : 'Waiting: while the caller waits for a person'}
                      checked={on}
                      disabled={last}
                      {...(last ? { help: 'A tool needs at least one phase.' } : {})}
                      onChange={(v) => edit((x) => void (x.phases = v ? (['intake', 'waiting'] as const).filter((q) => q === p || x.phases.includes(q)) : x.phases.filter((q) => q !== p)))}
                    />
                  );
                })}
                {err('phases') && <FieldIssue>{err('phases')}</FieldIssue>}
              </fieldset>
              <RadioGroup
                legend="Effect"
                value={t.effect}
                onChange={(v) => edit((x) => void (x.effect = v))}
                error={err('effect')}
                options={[
                  { value: 'read', label: 'Reads', help: 'looks something up; changes nothing' },
                  { value: 'write', label: 'Changes', help: 'records or changes something' },
                  { value: 'handoff', label: 'Hands off', help: 'passes the call on' },
                ]}
              />
              <TextField
                label="Timeout (ms)"
                type="number"
                min={100}
                max={30000}
                step={100}
                mono
                value={t.timeoutMs ?? ''}
                placeholder={`${DEFAULT_TIMEOUT_MS} (default)`}
                onChange={(e) => edit((x) => {
                  const n = e.target.value === '' ? undefined : Math.round(Number(e.target.value));
                  if (n === undefined || Number.isNaN(n)) delete x.timeoutMs;
                  else x.timeoutMs = n;
                })}
                help={`100 to 30000. Empty uses the default, ${DEFAULT_TIMEOUT_MS} ms.`}
                error={err('timeoutMs') ?? ((t.timeoutMs ?? 0) !== 0 && ((t.timeoutMs ?? 0) < 100 || (t.timeoutMs ?? 0) > 30000) ? 'Between 100 and 30000 ms.' : null)}
              />
              {(t.timeoutMs ?? DEFAULT_TIMEOUT_MS) > 8000 && (
                <p className="pk-warn">
                  <Icon name="alert" size={16} />
                  <span>The caller hears silence that long.</span>
                </p>
              )}
              <ParametersTable index={index} />
            </Panel>

            {t.handler.kind === 'builtin' ? (
              <Panel title="Handler">
                <p>
                  <Icon name="lock" size={16} /> Built into the desk: <Mono>{t.handler.name}</Mono>. Its code cannot be changed from a pack; its wording can.
                </p>
                {contract ? (
                  Object.keys(contract).length ? (
                    <dl className="pk-dl">
                      {Object.entries(contract).map(([k, ty]) => (
                        <div key={k} className="pk-dl-row">
                          <dt className="mono">{k}</dt>
                          <dd>
                            required {ty} <span className="muted">· Required by the built-in handler</span>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p className="muted">This handler takes no arguments.</p>
                  )
                ) : (
                  <FieldIssue>There is no built-in handler called {t.handler.name}.</FieldIssue>
                )}
                {err('handler') && <FieldIssue>{err('handler')}</FieldIssue>}
              </Panel>
            ) : (
              <Panel title="Webhook">
                <TextField label="Endpoint URL" type="url" mono value={t.handler.url} onChange={(e) => edit((x) => void ((x.handler as { url: string }).url = e.target.value.trim()))} error={err('handler.url')} help="https only. Plain http only for localhost, during development." />
                <div className="pk-host-box">
                  {host ? <span className="pk-host-large mono">{host}</span> : <span className="muted">Enter a full URL to see its host.</span>}
                  <AllowlistStatus host={host} />
                  {isDevUrl(t.handler.url) && <DevChip />}
                </div>
                <RadioGroup
                  legend="How requests are signed"
                  value={t.handler.auth}
                  onChange={(v) => edit((x) => void ((x.handler as { auth: 'hmac' | 'bearer' }).auth = v))}
                  error={err('handler.auth') ?? err('handler')}
                  options={[
                    { value: 'hmac', label: 'HMAC signature (recommended)', help: 'signs each request with the secret; the secret never travels' },
                    { value: 'bearer', label: 'Bearer token', help: 'sends the secret itself in every request' },
                  ]}
                />
                <SecretPicker index={index} />
              </Panel>
            )}
          </div>
        </fieldset>
        <div className="pk-form-stack">
          {t.handler.kind === 'webhook' && <EndpointReceives t={t as ToolSpec & { handler: { kind: 'webhook' } }} />}
          <Panel title="Health">
            <PlannedState title="Tool history appears once tool-call history is available." route="GET /api/calls/:id/tool-calls (per tool)" />
            <Button disabled disabledReason="Planned: test requests are not available yet." icon="external">
              Send a test request
            </Button>
          </Panel>
          {t.handler.kind === 'webhook' && (
            <Panel title="Remove">
              <p className="muted">Removes the tool from the draft. The live version keeps it until you publish.</p>
              <Button variant="danger" onClick={() => setRemoving(true)} disabled={w.locked}>
                Remove {t.name}
              </Button>
            </Panel>
          )}
        </div>
      </div>
      {dialogs}
      {urlAck && (
        <AckDialog
          host={urlAck}
          open
          confirmLabel="Confirm recipient"
          onCancel={() => setUrlAck(null)}
          onConfirm={() => {
            w.acknowledge(urlAck);
            setUrlAck(null);
          }}
        />
      )}
      <ConfirmDialog
        open={removing}
        onCancel={() => setRemoving(false)}
        title={`Remove ${t.name}?`}
        confirmLabel="Remove tool"
        variant="destructive"
        onConfirm={() => {
          setRemoving(false);
          w.edit((b) => void b.tools.splice(index, 1));
          navigate(href.packTools(id), { replace: true });
          return null;
        }}
      >
        <p>The AI loses this tool on new calls once you publish. Instructions that name it should be changed too.</p>
      </ConfirmDialog>
      <DraftFooter />
    </Page>
  );
}

