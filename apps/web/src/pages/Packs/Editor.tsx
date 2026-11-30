/**
 * S13: the structured pack editor. Section nav (with issue counts) on the left, the form in the
 * centre, every caller-facing string rendered through @desk/packs render on the right, and the draft
 * footer (Check with Ctrl/Cmd+S, Review and publish). Advanced is the raw JSON escape hatch.
 */
import { languagesOf, renderOpening, renderPreamble } from '@desk/packs';
import { type JSX, useEffect, useId, useMemo, useState } from 'react';
import { Band, Button, Checkbox, Chip, CountBadge, FieldIssue, Icon, InlineError, LanguageChip, OnCallLockNote, Page, PageHeader, Panel, Select, StatusLine, TextArea, TextField } from '../../components/index.ts';
import { storageAvailable } from '../../lib/storage.ts';
import { href, type MatchedRoute, PACK_SECTIONS, type PackSection } from '../../lib/routes.ts';
import type { PackBody } from '../../lib/types.ts';
import { usePackData } from './data.tsx';
import { GlossaryTable, GreetingPartsEditor, PlaceholderChips, ReasonsEditor } from './fields.tsx';
import { isSafetyRule, LANG_OPTIONS, type Lang, langName, LIMITS, packLangs, SAMPLE_LABEL, SECTION_LABELS, shapeIssues, structuralIssues, toolMentions, voicemailWarnings } from './model.ts';
import { ConflictBanner, DraftFooter, PackSubnav, SpokenText } from './parts.tsx';
import { useWorking } from './working.tsx';

const err = (list: string[]) => (list.length ? list.join(' ') : null);

function IdentitySection() {
  const w = useWorking();
  return (
    <>
      <TextField label="Name" help="Said in the greeting and shown in the desk header." value={w.body.name} maxLength={LIMITS.name} showCount onChange={(e) => w.edit((b) => void (b.name = e.target.value))} error={err(w.issuesUnder('name'))} />
      <LanguagesField />
      <fieldset className="pk-fieldset">
        <legend className="field-label">Voices</legend>
        <p className="field-help">The text-to-speech voice for each language, by its name at the speech provider.</p>
        <div className="pk-two">
          {packLangs(w.body).map((l) => (
            <TextField key={l} label={`${langName(l)} voice`} value={w.body.voices[l] ?? ''} onChange={(e) => w.edit((b) => void (b.voices[l] = e.target.value))} error={err(w.issuesUnder(`voices.${l}`))} />
          ))}
        </div>
      </fieldset>
    </>
  );
}

/** The staff's language and the callers'. Each language added asks for its own voice and lines. */
function LanguagesField() {
  const w = useWorking();
  const { staff, callers } = languagesOf(w.body);
  const setLangs = (next: { staff: Lang; callers: Lang[] }) => w.edit((b) => void (b.languages = next));
  return (
    <fieldset className="pk-fieldset">
      <legend className="field-label">Languages</legend>
      <p className="field-help">Staff read and speak one language; the AI and the interpreter serve callers in the ones ticked. Only languages the guard can read numbers in are offered.</p>
      <Select id="pk-staff-lang" label="Staff language" value={staff} onChange={(e) => setLangs({ staff: e.target.value as Lang, callers })} options={LANG_OPTIONS} disabled={w.locked} />
      <div className="pk-two">
        {LANG_OPTIONS.map((o) => (
          <Checkbox
            key={o.value}
            id={`pk-caller-${o.value}`}
            label={`Callers may speak ${o.label}`}
            checked={callers.includes(o.value)}
            disabled={w.locked || (callers.length === 1 && callers.includes(o.value))}
            onChange={(on) => setLangs({ staff, callers: on ? [...callers, o.value] : callers.filter((c) => c !== o.value) })}
          />
        ))}
      </div>
      {err(w.issuesUnder('languages')) && <FieldIssue>{err(w.issuesUnder('languages'))}</FieldIssue>}
    </fieldset>
  );
}

function InstructionRules({ text }: { text: string }) {
  const w = useWorking();
  const lines = text.split('\n').filter((l) => l.trim());
  const rules = lines.filter(isSafetyRule);
  const mentions = toolMentions(text, w.body.tools);
  return (
    <div className="pk-rules">
      {mentions.map((m) => (
        <p key={m.name} className="pk-warn">
          <Icon name="alert" size={16} />
          <span>
            These instructions name <span className="mono">{m.name}</span>, which {m.problem === 'disabled' ? 'is disabled' : 'is not one of this pack’s tools'}. The AI cannot call it.{' '}
            <a href={href.packTools(w.id)}>Open tools</a>
          </span>
        </p>
      ))}
      <details>
        <summary>
          {rules.length} {rules.length === 1 ? 'line is' : 'lines are'} tagged Safety rule
        </summary>
        <ul className="pk-rule-list">
          {rules.map((r, i) => (
            <li key={i}>
              <Chip tone="held" icon="lock">
                Safety rule
              </Chip>
              <span>{r.trim().replace(/^[-*]\s*/, '')}</span>
            </li>
          ))}
        </ul>
        <p className="field-help">Review shows a warning when a safety rule is removed.</p>
      </details>
    </div>
  );
}

function IntakeSection() {
  const w = useWorking();
  const i = w.body.intake;
  return (
    <>
      <GreetingPartsEditor />
      <div>
        <TextArea label="Intake instructions" help="What the AI does on an inbound call. Not spoken." value={i.instructions} rows={16} maxLength={LIMITS.instructions} onChange={(e) => w.edit((b) => void (b.intake.instructions = e.target.value))} error={err(w.issuesUnder('intake.instructions'))} />
        <InstructionRules text={i.instructions} />
      </div>
      <div>
        <TextArea label="While waiting for a person" help="Added to the instructions once a person has been asked for. Not spoken." value={i.waiting} rows={5} maxLength={LIMITS.waiting} onChange={(e) => w.edit((b) => void (b.intake.waiting = e.target.value))} error={err(w.issuesUnder('intake.waiting'))} />
        <InstructionRules text={i.waiting} />
      </div>
      <fieldset className="pk-fieldset">
        <legend className="field-label">Bridging line</legend>
        <p className="field-help">Spoken to the caller as the person from the desk joins.</p>
        <div className="pk-two">
          {packLangs(w.body).map((l) => (
            <TextArea key={l} label={`Bridging line, ${langName(l)}`} value={i.bridging[l] ?? ''} rows={2} lang={l} onChange={(e) => w.edit((b) => void (b.intake.bridging[l] = e.target.value))} error={err(w.issuesUnder(`intake.bridging.${l}`))} />
          ))}
        </div>
      </fieldset>
    </>
  );
}

function InterpretationSection() {
  const w = useWorking();
  const r = w.body.interpretation;
  const set = (k: keyof PackBody['interpretation']) => (e: { target: { value: string } }) => w.edit((b) => void (b.interpretation[k] = e.target.value));
  return (
    <>
      <TextArea label="Setting" help="Tells the interpreter what kind of call this is." value={r.setting} rows={3} maxLength={LIMITS.setting} onChange={set('setting')} error={err(w.issuesUnder('interpretation.setting'))} />
      <fieldset className="pk-fieldset">
        <legend className="field-label">Roles</legend>
        <p className="field-help">How the interpreter refers to each side of the call.</p>
        <div className="pk-two">
          <TextField label="The caller" value={r.caller} maxLength={LIMITS.role} showCount onChange={set('caller')} error={err(w.issuesUnder('interpretation.caller'))} />
          <TextField label="The person at the desk" value={r.staff} maxLength={LIMITS.role} showCount onChange={set('staff')} error={err(w.issuesUnder('interpretation.staff'))} />
        </div>
        <TextField label="The caller, when it is not clear who is speaking" value={r.callerUnsure} maxLength={LIMITS.callerUnsure} showCount onChange={set('callerUnsure')} error={err(w.issuesUnder('interpretation.callerUnsure'))} help="Used on outbound calls before the person confirms who they are." />
      </fieldset>
    </>
  );
}

function OutboundSection() {
  const w = useWorking();
  const o = w.body.outbound;
  const pre = useId();
  const open = useId();
  return (
    <>
      <p className="pk-privacy">
        <Chip tone="held" icon="piiMasked">
          Privacy-sensitive
        </Chip>
        <span>The desk calls people who may not be the patient. Nothing here may reveal a name or a reason before the person confirms who they are.</span>
      </p>
      <div>
        <TextArea
          id={pre}
          label="Preamble (instructions to the AI)"
          help={
            <>
              Not spoken. Must name the person with <code className="mono">{'{label}'}</code>; <code className="mono">{'{why}'}</code> is the reason below.
            </>
          }
          value={o.preamble}
          rows={10}
          maxLength={LIMITS.preamble}
          onChange={(e) => w.edit((b) => void (b.outbound.preamble = e.target.value))}
          error={err(w.issuesUnder('outbound.preamble'))}
        />
        <PlaceholderChips
          target={pre}
          value={o.preamble}
          onChange={(v) => w.edit((b) => void (b.outbound.preamble = v))}
          disabled={w.locked}
          tokens={[
            { token: '{label}', help: 'the name the desk typed for the person' },
            { token: '{why}', help: 'the reason for the call' },
          ]}
        />
        <InstructionRules text={o.preamble} />
      </div>
      <ReasonsEditor />
      <TextArea label="Default reason" help="Used when a call is queued with a reason this pack does not list." value={o.defaultReason} rows={2} maxLength={LIMITS.reason} onChange={(e) => w.edit((b) => void (b.outbound.defaultReason = e.target.value))} error={err(w.issuesUnder('outbound.defaultReason'))} />
      <fieldset className="pk-fieldset">
        <legend className="field-label">Opening</legend>
        <p className="field-help">
          The first thing the person hears. Only <code className="mono">{'{label}'}</code> is filled here.
        </p>
        {packLangs(w.body).map((l) => (
          <div key={l}>
            <TextArea id={`${open}-${l}`} label={`Opening, ${langName(l)}`} value={o.opening[l] ?? ''} rows={2} lang={l} onChange={(e) => w.edit((b) => void (b.outbound.opening[l] = e.target.value))} error={err(w.issuesUnder(`outbound.opening.${l}`))} />
            <PlaceholderChips target={`${open}-${l}`} value={o.opening[l] ?? ''} onChange={(v) => w.edit((b) => void (b.outbound.opening[l] = v))} disabled={w.locked} tokens={[{ token: '{label}', help: 'the name the desk typed for the person' }]} />
          </div>
        ))}
      </fieldset>
      <fieldset className="pk-fieldset">
        <legend className="field-label">Voicemail</legend>
        <p className="field-help pk-warn-inline">
          <Icon name="alert" size={14} /> Voicemail plays to anyone: no names, no reasons. Placeholders are not filled.
        </p>
        {packLangs(w.body).map((l) => {
          const warnings = voicemailWarnings(o.voicemail[l] ?? '');
          return (
            <div key={l}>
              <TextArea label={`Voicemail, ${langName(l)}`} value={o.voicemail[l] ?? ''} rows={3} lang={l} onChange={(e) => w.edit((b) => void (b.outbound.voicemail[l] = e.target.value))} error={err(w.issuesUnder(`outbound.voicemail.${l}`))} />
              {warnings.map((m) => (
                <p key={m} className="pk-warn">
                  <Icon name="alert" size={16} />
                  <span>{m}</span>
                </p>
              ))}
            </div>
          );
        })}
      </fieldset>
    </>
  );
}

function AdvancedSection() {
  const w = useWorking();
  const current = useMemo(() => JSON.stringify(w.body, null, 2), [w.body]);
  const [text, setText] = useState(current);
  const [touched, setTouched] = useState(false);
  const [problem, setProblem] = useState<{ title: string; list: string[] } | null>(null);
  const [applied, setApplied] = useState(false);
  useEffect(() => {
    if (!touched) setText(current);
  }, [current, touched]);
  const apply = () => {
    setApplied(false);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return setProblem({ title: 'This is not valid JSON, so nothing was applied.', list: [e instanceof Error ? e.message : String(e)] });
    }
    const structural = structuralIssues(parsed);
    if (structural.length) return setProblem({ title: 'Fix the shape first: more checks run after. Nothing was applied.', list: structural });
    setProblem(null);
    w.replaceBody(parsed as PackBody);
    setTouched(false);
    setApplied(true);
  };
  const remaining = shapeIssues(w.body);
  return (
    <>
      <p className="field-help">
        The whole draft as JSON, for changes the forms do not cover. Applying replaces the draft; it does not publish. Use Check afterwards.
      </p>
      <TextArea
        label="Draft as JSON"
        value={text}
        rows={28}
        mono
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          setTouched(true);
          setApplied(false);
        }}
      />
      <div className="pk-actions-row">
        <Button variant="primary" onClick={apply} disabled={!touched}>
          Apply to draft
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            setText(current);
            setTouched(false);
            setProblem(null);
          }}
          disabled={!touched}
        >
          Undo JSON edits
        </Button>
        {applied && <StatusLine tone="live">Applied to the draft. Run Check before publishing.</StatusLine>}
      </div>
      {problem && (
        <div className="pk-problems" role="alert">
          <InlineError>{problem.title}</InlineError>
          <ul className="pk-issue-list">
            {problem.list.map((m) => (
              <li key={m} className="mono">
                {m}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!problem && remaining.length > 0 && (
        <div className="pk-problems">
          <p className="pk-problems-title">The draft has the pack's shape, but these values are out of range:</p>
          <ul className="pk-issue-list">
            {remaining.map((m) => (
              <li key={m} className="mono">
                {m}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function Preview() {
  const w = useWorking();
  const b = w.body;
  const [label, setLabel] = useState(SAMPLE_LABEL);
  const reasons = Object.keys(b.outbound.reasons);
  const [reason, setReason] = useState(reasons[0] ?? '');
  const safe = <T,>(f: () => T, fallback: T) => {
    try {
      return f();
    } catch {
      return fallback;
    }
  };
  return (
    <aside className="pk-preview" aria-label="Preview">
      <h2 className="section-label">What callers hear</h2>
      <p className="muted pk-small">Rendered the way the call desk renders it. Anything in braces that is not filled is spoken literally.</p>
      <section className="pk-prev-block">
        <h3 className="pk-prev-title">Inbound greeting</h3>
        <ol className="pk-prev-list">
          {b.intake.greeting.map((g, i) => (
            <li key={i}>
              <LanguageChip code={g.language} />
              {g.text ? <SpokenText text={g.text} lang={g.language} /> : <span className="muted">(empty)</span>}
            </li>
          ))}
        </ol>
      </section>
      <section className="pk-prev-block">
        <h3 className="pk-prev-title">As a person joins</h3>
        {packLangs(b).map((l) => (
          <p key={l} className="pk-prev-line">
            <LanguageChip code={l} /> <SpokenText text={b.intake.bridging[l] ?? ''} lang={l} />
          </p>
        ))}
      </section>
      <section className="pk-prev-block">
        <h3 className="pk-prev-title">Outbound opening</h3>
        <TextField label="Sample name for the preview" value={label} onChange={(e) => setLabel(e.target.value)} help="Synthetic. Not saved." />
        {packLangs(b).map((l) => (
          <p key={l} className="pk-prev-line">
            <LanguageChip code={l} /> <SpokenText text={safe(() => renderOpening(b, l, label), b.outbound.opening[l] ?? '')} lang={l} />
          </p>
        ))}
      </section>
      <section className="pk-prev-block">
        <h3 className="pk-prev-title">Voicemail</h3>
        {packLangs(b).map((l) => (
          <p key={l} className="pk-prev-line">
            <LanguageChip code={l} /> <SpokenText text={b.outbound.voicemail[l] ?? ''} lang={l} />
          </p>
        ))}
      </section>
      <details className="pk-prev-block">
        <summary className="pk-prev-title">Outbound preamble (instructions to the AI, not spoken)</summary>
        {reasons.length > 0 && <Select label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} options={[...reasons.map((r) => ({ value: r, label: r })), { value: '__other', label: 'A reason not listed (default)' }]} />}
        <pre className="pk-pre">
          <SpokenText text={safe(() => renderPreamble(b, { label, reason }), b.outbound.preamble).trim()} />
        </pre>
      </details>
    </aside>
  );
}

const SECTIONS: Record<PackSection, () => JSX.Element> = {
  identity: IdentitySection,
  intake: IntakeSection,
  interpretation: InterpretationSection,
  glossary: () => <GlossaryTable />,
  outbound: OutboundSection,
  advanced: AdvancedSection,
};

export function EditorPage({ route }: { route: MatchedRoute }) {
  const { id, active, nextVersion } = usePackData();
  const w = useWorking();
  const section = (PACK_SECTIONS as readonly string[]).includes(route.params.section ?? '') ? (route.params.section as PackSection) : null;

  // Leave guard: only when the draft cannot be kept in this browser.
  useEffect(() => {
    if (!w.dirty || storageAvailable()) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [w.dirty]);

  if (!active) return null;
  if (!section)
    return (
      <Page>
        <PageHeader title="There is no such editor section." back={{ href: href.packEdit(id), label: 'Editor' }} />
      </Page>
    );
  const Section = SECTIONS[section];
  const other = w.issues[''] ?? [];
  const shape = shapeIssues(w.body);
  const fromOld = w.sourceVersion !== active.version;

  return (
    <Page className="pk-editor-page">
      <PageHeader
        title={active.body.name}
        subtitle={
          <>
            {w.dirty ? 'Editing a draft' : 'No changes yet'} based on <span className="mono">v{w.sourceVersion}</span> · <span className="mono">v{active.version}</span> is live
          </>
        }
      />
      <PackSubnav route={route} />
      {w.locked && <OnCallLockNote reason={w.lockReason} />}
      <ConflictBanner />
      {fromOld && nextVersion !== null && (
        <Band
          tone="neutral"
          icon="history"
          title={
            <>
              Publishing creates <span className="mono">v{nextVersion}</span> from <span className="mono">v{w.sourceVersion}</span>'s content.
            </>
          }
          detail={`Review compares it with v${active.version}, which is live now, so you see everything callers would notice.`}
        />
      )}
      {!w.checkStale && w.draft?.check && shape.length > 0 && (
        <StatusLine tone="check">Fix the shape first: more checks run after.</StatusLine>
      )}
      <div className="pk-editor">
        <nav className="pk-sections" aria-label="Editor sections">
          <ul>
            {PACK_SECTIONS.map((s) => {
              const n = w.sectionCounts[s] ?? 0;
              return (
                <li key={s}>
                  <a href={href.packEdit(id, s)} className={['pk-section-link', s === section && 'is-on'].filter(Boolean).join(' ')} aria-current={s === section ? 'page' : undefined}>
                    <span>{SECTION_LABELS[s]}</span>
                    {n > 0 && (
                      <span className="pk-issue-count">
                        <Icon name="error" size={14} />
                        <CountBadge n={n} tone="held" label={n === 1 ? 'problem' : 'problems'} />
                      </span>
                    )}
                  </a>
                </li>
              );
            })}
            <li>
              <a href={href.packTools(id)} className="pk-section-link">
                <span>Tools</span>
                {(w.sectionCounts.tools ?? 0) > 0 && (
                  <span className="pk-issue-count">
                    <Icon name="error" size={14} />
                    <CountBadge n={w.sectionCounts.tools ?? 0} tone="held" label="problems" />
                  </span>
                )}
              </a>
            </li>
          </ul>
        </nav>
        <div className="pk-form">
          <Panel title={SECTION_LABELS[section]}>
            {other.length > 0 && (
              <div className="pk-problems">
                <p className="pk-problems-title">Problems with the pack as a whole:</p>
                {other.map((m) => (
                  <FieldIssue key={m}>{m}</FieldIssue>
                ))}
              </div>
            )}
            <fieldset className="pk-lock-fieldset" disabled={w.locked}>
              <legend className="visually-hidden">{SECTION_LABELS[section]}</legend>
              <div className="pk-form-stack">
                <Section />
              </div>
            </fieldset>
          </Panel>
        </div>
        <Preview />
      </div>
      <DraftFooter />
    </Page>
  );
}
