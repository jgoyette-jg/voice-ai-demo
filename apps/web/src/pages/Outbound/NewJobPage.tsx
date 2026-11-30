/**
 * S11 New outbound call: queue a call with explicit consent and a predictable gate outcome. The preview
 * is an Estimate from gate.ts; the API checks again when the call is due. The phone is held only in this
 * form's state, sent once, cleared after submit and never echoed.
 */
import { isLang, type Lang, languageName, LANGS } from '@desk/domain';
import { type FormEvent, type KeyboardEvent, useEffect, useMemo, useState } from 'react';
import { languagesOf, renderOpening } from '@desk/packs';
import {
  Button,
  Checkbox,
  ConfigMissingState,
  Icon,
  InlineError,
  LinkButton,
  OnCallLockNote,
  Page,
  PageHeader,
  Panel,
  RadioGroup,
  Segmented,
  Select,
  SimModeChip,
  StatusLine,
  TextField,
  issuesByPath,
  useToast,
} from '../../components/index.ts';
import { getActivePack, listPacks, queueOutbound } from '../../lib/api.ts';
import { useOnCallLock } from '../../lib/callSession.tsx';
import { useConfig } from '../../lib/config.tsx';
import { OUTBOUND_REASON_WORDS } from '../../lib/derive.ts';
import { href, useRoute } from '../../lib/routes.ts';
import { serverNow, useNow } from '../../lib/time.ts';
import type { OutboundReason, Pack, PackSummary } from '../../lib/types.ts';
import { estimateGate, PHONE_PATTERN, STATE_NAMES, STATE_OPTIONS } from './callingWindow.ts';
import { DNC_NOTE } from './JobDetail.tsx';
import { GATE_ORDER, GateRuleRow } from './status.tsx';

const LABEL_MAX = 80;
const PHONE_HELP_SIM = 'Only allowlisted numbers can ring. Simulated dialing is on: 212-555-0100 to 212-555-0199 are on the allowlist.';
const PHONE_HELP = 'Only allowlisted numbers can ring. The number is sent once and cleared from this page after you queue the call.';

interface FormState {
  label: string;
  phone: string;
  language: Lang;
  usState: string;
  reason: OutboundReason;
  consent: boolean;
  doNotCall: boolean;
  /** The pack the call speaks for; '' is the desk's. */
  packId: string;
}

const PRISTINE: FormState = { label: '', phone: '', language: 'es', usState: '', reason: '', consent: false, doNotCall: false, packId: '' };

/** The packs a job may name: those that take calls. */
function useEnabledPacks(): PackSummary[] {
  const [list, setList] = useState<PackSummary[]>([]);
  useEffect(() => {
    let live = true;
    void listPacks().then((r) => live && r.ok && setList(r.data.filter((p) => p.enabled !== false)));
    return () => {
      live = false;
    };
  }, []);
  return list;
}

/** A reason key in words: the desk's wording when it has one, else the key itself. */
const reasonLabel = (key: string) => OUTBOUND_REASON_WORDS[key] ?? `${key[0]?.toUpperCase() ?? ''}${key.slice(1).replace(/_/g, ' ')}`;

type Submit =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'queued'; jobId: string; label: string }
  | { kind: 'not_configured' }
  | { kind: 'error'; reason: string };

/** Zod issue messages in plain words, per field. */
function friendly(path: string, msg: string): string {
  if (path === 'phone') return 'Enter the number as 10 to 20 digits, for example 212-555-0142.';
  if (path === 'label') return 'Enter a label of 1 to 80 characters.';
  if (path === 'usState') return 'Choose a state, or leave it to the area code.';
  return msg;
}

/** The pack's opening and voicemail, rendered as the AI will say them. */
function useDeskPack(id: string): { pack: Pack | null; error: string | null } {
  const [pack, setPack] = useState<Pack | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void getActivePack(id).then((r) => {
      if (!live) return;
      if (r.ok) {
        setPack(r.data);
        setError(null);
      } else setError(r.error);
    });
    return () => {
      live = false;
    };
  }, [id]);
  return { pack, error };
}

export function NewJobPage() {
  const { config, deskPack } = useConfig();
  const lock = useOnCallLock();
  const toast = useToast();
  // Prefill from the link (#/outbound/new?label=&language=, e.g. a callback request's reminder). Never a phone.
  const query = useRoute()?.query ?? {};
  const [f, setF] = useState<FormState>(() => ({
    ...PRISTINE,
    label: (query.label ?? '').slice(0, LABEL_MAX),
    language: isLang(query.language) ? query.language : PRISTINE.language,
  }));
  const [submit, setSubmit] = useState<Submit>({ kind: 'idle' });
  const [issues, setIssues] = useState<Record<string, string>>({});
  const packs = useEnabledPacks();
  const { pack, error: packError } = useDeskPack(f.packId || deskPack);
  const reasons = pack ? Object.keys(pack.body.outbound.reasons) : [];
  // The pack's caller languages: the call is placed in one of them.
  const callerLangs = pack ? languagesOf(pack.body).callers : LANGS;
  useEffect(() => {
    if (!callerLangs.includes(f.language)) setF((s) => ({ ...s, language: callerLangs[0]! }));
  }, [callerLangs.join('|'), f.language]);
  // A pack's reasons are its own: when the pack changes, start from its first one.
  useEffect(() => {
    if (reasons.length && !reasons.includes(f.reason)) setF((s) => ({ ...s, reason: reasons[0]! }));
  }, [reasons.join('|'), f.reason]);
  const now = useNow(15_000);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setF((s) => ({ ...s, [k]: v }));
    if (issues[k]) setIssues(({ [k]: _drop, ...rest }) => rest);
    if (submit.kind === 'queued' || submit.kind === 'error') setSubmit({ kind: 'idle' });
  };

  const simDial = config?.simDial ?? null;
  const estimate = useMemo(
    () => estimateGate({ phone: f.phone, usState: f.usState || null, consent: f.consent, doNotCall: f.doNotCall, simDial, policy: pack?.body.outbound.policy }, new Date(now || serverNow())),
    [f.phone, f.usState, f.consent, f.doNotCall, simDial, now, pack],
  );

  const notConfigured = config?.outboundConfigured === false || submit.kind === 'not_configured';
  const disabledReason = lock.locked
    ? lock.reason
    : notConfigured
      ? 'Outbound calling is not set up on this API.'
      : !f.consent
        ? 'Tick consent first: without it the call is blocked and never dialed.'
        : null;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabledReason || submit.kind === 'submitting') return;
    const local: Record<string, string> = {};
    const label = f.label.trim();
    if (!label || label.length > LABEL_MAX) local.label = friendly('label', '');
    if (!PHONE_PATTERN.test(f.phone.trim())) local.phone = friendly('phone', '');
    if (Object.keys(local).length) {
      setIssues(local);
      document.getElementById(`ob-${Object.keys(local)[0]}`)?.focus();
      return;
    }
    setSubmit({ kind: 'submitting' });
    const r = await queueOutbound({
      label,
      phone: f.phone.trim(),
      language: f.language,
      usState: f.usState || null,
      consent: f.consent,
      doNotCall: f.doNotCall,
      reason: f.reason,
      ...(f.packId && f.packId !== deskPack ? { packId: f.packId } : {}),
    });
    if (r.ok) {
      // The phone goes now: it is never kept, shown or sent again.
      setF((s) => ({ ...PRISTINE, language: s.language, reason: s.reason, packId: s.packId }));
      setIssues({});
      setSubmit({ kind: 'queued', jobId: r.data.jobId, label });
      toast.show(`Queued the call to ${label}.`, { tone: 'live', action: { label: 'Open job', href: href.outbound({ job: r.data.jobId }) } });
      return;
    }
    if (r.status === 400 && r.body?.issues) {
      const by = issuesByPath(r.body.issues);
      const mapped: Record<string, string> = {};
      const other: string[] = [];
      for (const [path, msgs] of Object.entries(by)) {
        const field = path.split('.')[0] ?? '';
        if (field && field in PRISTINE) mapped[field] = friendly(field, msgs[0] ?? '');
        else other.push(...msgs);
      }
      setIssues(mapped);
      setSubmit(other.length ? { kind: 'error', reason: other.join(' ') } : { kind: 'idle' });
      return;
    }
    if (r.status === 500) {
      setSubmit({ kind: 'not_configured' });
      return;
    }
    setSubmit({ kind: 'error', reason: r.status === 0 ? `No answer from the API: ${r.error}` : r.error });
  };

  /** Enter submits from the button only, never from a text field. */
  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    const t = e.target as HTMLElement;
    if (e.key === 'Enter' && t.tagName === 'INPUT' && (t as HTMLInputElement).type !== 'checkbox' && (t as HTMLInputElement).type !== 'radio') e.preventDefault();
  };

  const callerRole = pack?.body.interpretation.caller ?? 'person';
  const labelForPreview = f.label.trim() || `(${callerRole} label)`;
  const opening = pack ? renderOpening(pack.body, f.language, labelForPreview) : null;
  const voicemail = pack ? pack.body.outbound.voicemail[f.language] : null;
  const w = estimate.window;

  return (
    <Page className="ob-page">
      <PageHeader
        title="New outbound call"
        subtitle="Queue a call for one of the pack's reasons. The gate decides whether and when it rings."
        back={{ href: href.outbound(), label: 'Outbound jobs' }}
        actions={<SimModeChip simDial={simDial} />}
      />

      {lock.locked && <OnCallLockNote reason={lock.reason} />}
      {notConfigured && (
        <ConfigMissingState title="Outbound calling is not set up on this API.">
          <p>The API was started without the outbound queue, so it cannot queue a call. Jobs stay empty until it is.</p>
        </ConfigMissingState>
      )}

      <div className="ob-new">
        <form className="ob-form" onSubmit={onSubmit} onKeyDown={onKeyDown} noValidate aria-describedby="ob-form-note">
          <TextField
            id="ob-label"
            label={`${callerRole[0]!.toUpperCase()}${callerRole.slice(1)} label`}
            help="Use synthetic names. The AI says this name before anything else."
            value={f.label}
            onChange={(e) => set('label', e.target.value)}
            maxLength={LABEL_MAX}
            showCount
            autoComplete="off"
            error={issues.label ?? null}
          />
          <TextField
            id="ob-phone"
            label="Phone"
            type="tel"
            inputMode="tel"
            autoComplete="off"
            mono
            help={simDial ? PHONE_HELP_SIM : PHONE_HELP}
            value={f.phone}
            onChange={(e) => set('phone', e.target.value)}
            error={issues.phone ?? null}
          />
          <Segmented<Lang>
            legend="Language"
            value={f.language}
            onChange={(v) => set('language', v)}
            options={callerLangs.map((l) => ({ value: l, label: `${l.toUpperCase()} ${languageName(l)}` }))}
          />
          <Select
            id="ob-usState"
            label="US state, for the calling window"
            help="If empty we guess from the area code; unknown means blocked."
            value={f.usState}
            onChange={(e) => set('usState', e.target.value)}
            options={[{ value: '', label: 'Guess from the area code' }, ...STATE_OPTIONS.map((s) => ({ value: s.code, label: `${s.name} (${s.code})` }))]}
            error={issues.usState ?? null}
          />
          {packs.length > 1 && (
            <Select
              id="ob-packId"
              label="Calling for"
              help="Only packs whose eval has passed can place calls."
              value={f.packId || deskPack}
              onChange={(e) => set('packId', e.target.value === deskPack ? '' : e.target.value)}
              options={packs.map((p) => ({ value: p.id, label: p.id === deskPack ? `${p.name} (the desk's pack)` : p.name }))}
            />
          )}
          <RadioGroup<OutboundReason>
            legend="Reason"
            value={f.reason}
            onChange={(v) => set('reason', v)}
            options={reasons.map((k) => ({ value: k, label: reasonLabel(k) }))}
            error={issues.reason ?? null}
          />
          <Checkbox
            id="ob-consent"
            label={`The ${callerRole} agreed to be called by ${pack?.body.name ?? 'us'}`}
            help="Unchecked by default. Without consent the call is blocked and never dialed."
            checked={f.consent}
            onChange={(v) => set('consent', v)}
            error={issues.consent ?? null}
          />
          <Checkbox
            id="ob-dnc"
            label="Do not call this number"
            help={DNC_NOTE}
            checked={f.doNotCall}
            onChange={(v) => set('doNotCall', v)}
          />

          {submit.kind === 'error' && <InlineError>Not queued: {submit.reason}</InlineError>}
          {submit.kind === 'queued' && (
            <div className="ob-queued" role="status">
              <StatusLine tone="live">Queued the call to {submit.label}. The phone number was cleared from this page.</StatusLine>
              <LinkButton href={href.outbound({ job: submit.jobId })} icon="chevronRight">
                Open the job
              </LinkButton>
            </div>
          )}

          <div className="ob-form-actions">
            <Button type="submit" variant="primary" icon="outbound" pending={submit.kind === 'submitting'} pendingLabel="Queueing…" disabled={!!disabledReason} disabledReason={disabledReason}>
              Queue call
            </Button>
          </div>
          <p id="ob-form-note" className="field-help">
            Enter in a text field does not submit. Use the Queue call button.
          </p>
        </form>

        <aside className="ob-preview" aria-label="What will happen">
          <Panel title="Estimate">
            <p className="ob-preview-lede">The gate checks again when the call is due.</p>
            <p className={`ob-verdict tone-${estimate.tone}`} role="status" aria-live="polite">
              <Icon name={estimate.tone === 'blocked' ? 'gateBlocked' : estimate.tone === 'check' ? 'deferred' : estimate.tone === 'live' ? 'ok' : 'clock'} size={18} />
              <span>{estimate.headline}</span>
            </p>
            <div className="ob-window">
              <h3 className="section-label">Calling window</h3>
              {w ? (
                <>
                  <p>
                    {w.sentence} {w.stateRule && <span className="muted">(a state rule ends calls at {String(w.endHour).padStart(2, '0')}:00)</span>}
                  </p>
                  <p className={w.openNow ? 'tone-live ob-open' : 'tone-check ob-open'}>
                    <Icon name={w.openNow ? 'ok' : 'deferred'} size={16} />
                    <span>{w.status}</span>
                  </p>
                  <p className="muted">
                    Now there: <span className="mono">{w.zones.map((z) => `${z.localTime} ${z.label}`).join(' · ')}</span>
                  </p>
                  {estimate.guessed && <p className="muted">Guessed from the area code: {STATE_NAMES[w.state] ?? w.state}.</p>}
                </>
              ) : (
                <p className="muted">{f.usState ? 'This state is not in the gate tables.' : f.phone ? 'The area code is not one the gate knows: choose a state.' : 'Choose a state, or enter a number with a known area code.'}</p>
              )}
            </div>
            <ol className="ob-rules" aria-label="Gate rules, estimated">
              {GATE_ORDER.map((r) => (
                <GateRuleRow key={r} rule={r} verdict={estimate.rules[r]} {...(r === 'timezone' && w && estimate.rules[r] === 'pass' ? { detail: `${w.stateName}${estimate.guessed ? ', guessed from the area code' : ''}.` } : {})} />
              ))}
            </ol>
          </Panel>

          <Panel title="What the AI says first">
            {opening ? (
              <>
                <blockquote className="ob-quote" lang={f.language}>
                  {opening}
                </blockquote>
                <p className="field-help">Nothing about the reason is said until they confirm who they are.</p>
              </>
            ) : packError ? (
              <p className="muted">Could not load the {deskPack} pack, so the opening is not shown: {packError}</p>
            ) : (
              <p className="muted">Loading the opening…</p>
            )}
          </Panel>

          <Panel title="Voicemail">
            {voicemail ? (
              <>
                <blockquote className="ob-quote" lang={f.language}>
                  {voicemail}
                </blockquote>
                <p className="field-help">Plays to anyone: no name or reason.</p>
              </>
            ) : (
              <p className="muted">{packError ? 'Not shown: the pack did not load.' : 'Loading the voicemail…'}</p>
            )}
          </Panel>
        </aside>
      </div>
    </Page>
  );
}
