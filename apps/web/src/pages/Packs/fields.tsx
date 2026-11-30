/** Editor building blocks: placeholder chips that insert at the cursor, greeting parts, glossary table. */
import { useId, useRef, useState } from 'react';
import { formsIn } from '@desk/domain';
import { Button, FieldIssue, Icon, IconButton, LanguageChip, Select, TextArea, TextField } from '../../components/index.ts';
import type { PackBody } from '../../lib/types.ts';
import { DOSE_CHECK_DISCLAIMER } from '../../lib/derive.ts';
import { LANG_OPTIONS, LIMITS, type Lang, langName, packLangs } from './model.ts';
import { useStableKeys } from './stableKeys.ts';
import { useWorking } from './working.tsx';

/** Inserts `token` into the text control `id` at its cursor (or the end), then puts the cursor after it. */
export function insertAtCursor(id: string, current: string, token: string, set: (v: string) => void) {
  const el = document.getElementById(id) as HTMLTextAreaElement | HTMLInputElement | null;
  const start = el?.selectionStart ?? current.length;
  const end = el?.selectionEnd ?? current.length;
  const next = current.slice(0, start) + token + current.slice(end);
  set(next);
  requestAnimationFrame(() => {
    if (!el) return;
    el.focus();
    const at = start + token.length;
    el.setSelectionRange(at, at);
  });
}

export function PlaceholderChips({ target, value, onChange, tokens, disabled }: { target: string; value: string; onChange: (v: string) => void; tokens: Array<{ token: string; help: string }>; disabled?: boolean }) {
  return (
    <div className="pk-chips" role="group" aria-label="Insert a placeholder">
      <span className="muted pk-chips-label">Insert:</span>
      {tokens.map((t) => (
        <button key={t.token} type="button" className="pk-ph-chip mono" onClick={() => insertAtCursor(target, value, t.token, onChange)} disabled={disabled} title={t.help} aria-label={`Insert ${t.token}: ${t.help}`}>
          {t.token}
        </button>
      ))}
    </div>
  );
}

/** Ordered greeting parts with a language each; Alt+Up/Down reorders; at least one. */
export function GreetingPartsEditor() {
  const w = useWorking();
  const parts = w.body.intake.greeting;
  const base = useId();
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= parts.length) return;
    w.edit((b) => {
      const g = b.intake.greeting;
      [g[i], g[j]] = [g[j]!, g[i]!];
    });
    requestAnimationFrame(() => document.getElementById(`${base}-text-${j}`)?.focus());
  };
  const groupIssues = (w.issues['intake.greeting'] ?? []).concat(w.issues['intake'] ?? []);
  return (
    <fieldset className="pk-fieldset">
      <legend className="field-label">Greeting</legend>
      <p className="field-help">
        Spoken in order when the AI answers. Each part is read in its own language. Alt+Up and Alt+Down move the part you are in.
      </p>
      <ol className="pk-parts">
        {parts.map((p, i) => (
          <li
            key={i}
            className="pk-part"
            onKeyDown={(e) => {
              if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                e.preventDefault();
                move(i, e.key === 'ArrowUp' ? -1 : 1);
              }
            }}
          >
            <span className="pk-part-n mono" aria-hidden="true">
              {i + 1}
            </span>
            <div className="pk-part-fields">
              <TextArea
                id={`${base}-text-${i}`}
                label={`Part ${i + 1} text`}
                value={p.text}
                rows={2}
                maxLength={LIMITS.greetingPart}
                onChange={(e) => w.edit((b) => void (b.intake.greeting[i]!.text = e.target.value))}
                error={w.issuesUnder(`intake.greeting.${i}.text`).join(' ') || null}
                lang={p.language}
              />
              <Select
                label={`Part ${i + 1} language`}
                value={p.language}
                options={[...LANG_OPTIONS]}
                onChange={(e) => w.edit((b) => void (b.intake.greeting[i]!.language = e.target.value as Lang))}
                error={w.issuesUnder(`intake.greeting.${i}.language`).join(' ') || null}
              />
            </div>
            <div className="pk-part-actions">
              <IconButton icon="chevronLeft" className="pk-rot-up" label={`Move part ${i + 1} up`} onClick={() => move(i, -1)} disabled={i === 0} />
              <IconButton icon="chevronRight" className="pk-rot-down" label={`Move part ${i + 1} down`} onClick={() => move(i, 1)} disabled={i === parts.length - 1} />
              <IconButton
                icon="close"
                label={parts.length === 1 ? 'The greeting needs at least one part' : `Remove part ${i + 1}`}
                onClick={() => w.edit((b) => void b.intake.greeting.splice(i, 1))}
                disabled={parts.length === 1}
              />
            </div>
          </li>
        ))}
      </ol>
      {groupIssues.map((m) => (
        <FieldIssue key={m}>{m}</FieldIssue>
      ))}
      <div>
        <Button
          icon="check"
          onClick={() => {
            w.edit((b) => void b.intake.greeting.push({ text: '', language: 'en' }));
            requestAnimationFrame(() => document.getElementById(`${base}-text-${parts.length}`)?.focus());
          }}
        >
          Add a part
        </Button>
      </div>
    </fieldset>
  );
}

/** A term's entry as per-language lists, converting an old any-language list in place. */
function byLanguage(b: PackBody, term: string): Partial<Record<Lang, string[]>> {
  const e = b.glossary[term]!;
  if (!Array.isArray(e)) return e;
  const out = Object.fromEntries(packLangs(b).map((l) => [l, [...e]]));
  b.glossary[term] = out;
  return out;
}

/** The forms of a term in a language, for display: the list itself for an old any-language entry. */
const formsFor = (b: PackBody, term: string, lang: Lang): string[] => formsIn(b.glossary[term]!, lang);

function FormsCell({ term, lang, forms }: { term: string; lang: Lang; forms: string[] }) {
  const w = useWorking();
  const [adding, setAdding] = useState('');
  const id = useId();
  const list = useRef<HTMLUListElement>(null);
  /** After removing chip `i`, focus the chip now in its place (or the one before), else 'Add a form'. */
  const removeAt = (i: number) => {
    w.edit((b) => void byLanguage(b, term)[lang]!.splice(i, 1));
    requestAnimationFrame(() => {
      const xs = [...(list.current?.querySelectorAll<HTMLButtonElement>('.pk-chip-x:not(:disabled)') ?? [])];
      (xs[Math.min(i, xs.length - 1)] ?? document.getElementById(id))?.focus();
    });
  };
  const add = () => {
    const f = adding.trim();
    if (!f || forms.includes(f)) return setAdding('');
    w.edit((b) => void (byLanguage(b, term)[lang] ??= []).push(f));
    setAdding('');
  };
  return (
    <div className="pk-forms">
      <LanguageChip code={lang} />
      <ul ref={list} className="pk-form-chips" aria-label={`Forms of ${term} in ${langName(lang)}`}>
        {forms.map((f, i) => (
          <li key={`${f}-${i}`} className="pk-form-chip">
            <span>{f}</span>
            <button
              type="button"
              className="pk-chip-x"
              aria-label={forms.length === 1 ? `${f}: a term needs a form in each language` : `Remove the form ${f}`}
              title={forms.length === 1 ? 'A term needs a form in each language' : `Remove ${f}`}
              disabled={forms.length === 1}
              onClick={() => removeAt(i)}
            >
              <Icon name="close" size={14} />
            </button>
          </li>
        ))}
      </ul>
      <div className="pk-form-add">
        <label htmlFor={id} className="visually-hidden">
          Add a {langName(lang)} form of {term}
        </label>
        <input
          id={id}
          className="input pk-input-small"
          value={adding}
          placeholder="Add a form"
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button size="small" onClick={add} disabled={!adding.trim()}>
          Add
        </Button>
      </div>
    </div>
  );
}

function renameKey<T>(rec: Record<string, T>, from: string, to: string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(rec)) out[k === from ? to : k] = v;
  return out;
}

export function GlossaryTable() {
  const w = useWorking();
  const entries = Object.entries(w.body.glossary);
  const [newTerm, setNewTerm] = useState('');
  const [renaming, setRenaming] = useState<Record<string, string>>({});
  const newId = useId();
  // Rows keep their key through a rename, so focus stays in the renamed row.
  const rowKeys = useStableKeys();
  const exists = (t: string) => Object.prototype.hasOwnProperty.call(w.body.glossary, t);
  const addTerm = () => {
    const t = newTerm.trim();
    if (!t || exists(t)) return;
    w.edit((b) => void (b.glossary[t] = Object.fromEntries(packLangs(b).map((l) => [l, [t]]))));
    setNewTerm('');
  };
  return (
    <div className="pk-gloss">
      <p className="pk-note" role="note">
        <span className="pk-note-strong">Each term is prompted to speech-to-text and the translator, and checked by the guard: a sentence whose translation drops or changes it is not spoken. Its forms are per language, so a term left untranslated counts as missing.</span>{' '}
        <span className="muted">{DOSE_CHECK_DISCLAIMER}</span>
      </p>
      {entries.length === 0 ? (
        <p className="muted">No terms yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="table pk-gloss-table">
            <caption className="visually-hidden">Glossary terms and the forms they are spoken in</caption>
            <thead>
              <tr>
                <th scope="col" style={{ width: 220 }}>
                  Term (kept exactly in translation)
                </th>
                <th scope="col">Forms, per language</th>
                <th scope="col" style={{ width: 56 }}>
                  <span className="visually-hidden">Remove</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map(([term]) => {
                const draftName = renaming[term] ?? term;
                const clash = draftName.trim() !== term && exists(draftName.trim());
                const commit = () => {
                  const to = draftName.trim();
                  setRenaming((r) => {
                    const n = { ...r };
                    delete n[term];
                    return n;
                  });
                  if (!to || to === term || exists(to)) return;
                  rowKeys.move(term, to);
                  w.edit((b) => void (b.glossary = renameKey(b.glossary, term, to)));
                };
                return (
                  <tr key={rowKeys.keyOf(term)}>
                    <td>
                      <label className="visually-hidden" htmlFor={`${newId}-${term}`}>
                        Term {term}
                      </label>
                      <input
                        id={`${newId}-${term}`}
                        className="input mono pk-input-small"
                        value={draftName}
                        onChange={(e) => setRenaming((r) => ({ ...r, [term]: e.target.value }))}
                        onBlur={commit}
                        onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), commit())}
                        aria-invalid={clash || undefined}
                      />
                      {clash && <FieldIssue>That term is already in the glossary.</FieldIssue>}
                      {w.issuesUnder(`glossary.${term}`).map((m) => (
                        <FieldIssue key={m}>{m}</FieldIssue>
                      ))}
                    </td>
                    <td>
                      {packLangs(w.body).map((l) => (
                        <FormsCell key={l} term={term} lang={l} forms={formsFor(w.body, term, l)} />
                      ))}
                    </td>
                    <td>
                      <IconButton icon="close" label={`Remove the term ${term}`} onClick={() => w.edit((b) => void delete b.glossary[term])} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="pk-inline-add">
        <TextField
          id={newId}
          label="New term"
          value={newTerm}
          onChange={(e) => setNewTerm(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addTerm())}
          error={newTerm.trim() && exists(newTerm.trim()) ? 'That term is already in the glossary.' : null}
          mono
        />
        <Button onClick={addTerm} disabled={!newTerm.trim() || exists(newTerm.trim())}>
          Add term
        </Button>
      </div>
    </div>
  );
}

/** A key → text map editor (outbound reasons). */
export function ReasonsEditor() {
  const w = useWorking();
  const reasons = w.body.outbound.reasons;
  const [newKey, setNewKey] = useState('');
  const keyOk = /^[a-z][a-z0-9_]*$/.test(newKey);
  const add = () => {
    if (!keyOk || newKey in reasons) return;
    w.edit((b) => void (b.outbound.reasons[newKey] = ''));
    setNewKey('');
  };
  return (
    <fieldset className="pk-fieldset">
      <legend className="field-label">Reasons for calling</legend>
      <p className="field-help">
        The desk picks one when it queues a call; it fills <code className="mono">{'{why}'}</code> in the preamble. Only said once the person confirms who they are.
      </p>
      {Object.entries(reasons).map(([k, v]) => (
        <div key={k} className="pk-reason">
          <TextArea
            label={
              <>
                Reason <span className="mono">{k}</span>
              </>
            }
            value={v}
            rows={2}
            maxLength={LIMITS.reason}
            onChange={(e) => w.edit((b) => void (b.outbound.reasons[k] = e.target.value))}
            error={w.issuesUnder(`outbound.reasons.${k}`).join(' ') || null}
          />
          <IconButton icon="close" label={`Remove the reason ${k}`} onClick={() => w.edit((b) => void delete b.outbound.reasons[k])} />
        </div>
      ))}
      <div className="pk-inline-add">
        <TextField
          label="New reason key"
          value={newKey}
          mono
          placeholder="prescription_ready"
          onChange={(e) => setNewKey(e.target.value.toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, ''))}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), add())}
          help="snake_case, as the outbound form sends it"
          error={newKey && newKey in reasons ? 'That reason already exists.' : null}
        />
        <Button onClick={add} disabled={!keyOk || newKey in reasons}>
          Add reason
        </Button>
      </div>
    </fieldset>
  );
}

