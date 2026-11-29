/**
 * Add or replace a secret. The value is a password field with no reveal, autocomplete off, kept only in
 * this component's state until it is sent and cleared the moment it is sent, whatever the answer.
 * A new name is sent with If-None-Match: * (create only), an existing one with If-Match: * (replace
 * only) after a confirm that lists who uses it, so neither can silently do the other.
 */
import { type FormEvent, useEffect, useState } from 'react';
import { Button, ConfirmDialog, Icon, InlineError, Panel, StatusLine, TextField } from '../../components/index.ts';
import { putSecret } from '../../lib/api.ts';
import { SECRET_NAME } from '../../lib/secretName.ts';
import type { SecretInfo } from '../../lib/types.ts';
import type { ReferenceState } from './references.ts';
import { ReferenceList } from './ReferenceList.tsx';

const MAX_VALUE = 4096;
export const VALUE_FIELD_ID = 'secret-value';
export const NAME_FIELD_ID = 'secret-name';

/** The name mask: lowercase, spaces and underscores become dashes, anything else is dropped. */
export const maskName = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 64);

export function nameProblem(name: string): string | null {
  if (!name) return 'Give it a name.';
  if (!/^[a-z]/.test(name)) return 'Start with a letter.';
  if (name.length < 3) return 'Use at least 3 characters.';
  if (!SECRET_NAME.test(name)) return 'Use lowercase letters, digits and dashes only.';
  return null;
}

export type SaveOutcome = { kind: 'saved'; name: string; mode: 'create' | 'replace' };

interface Props {
  secrets: SecretInfo[] | null;
  refs: ReferenceState;
  /** false: SECRETS_KEY is not set, so nothing can be stored. */
  canStore: boolean;
  cannotStoreReason: string | null;
  /** Set by 'Replace value' on a row or 'Add' on a missing name: fills the name and focuses the value. */
  prefill: { name: string; n: number } | null;
  onSaved(outcome: SaveOutcome): void;
  /** The list moved under us (412): reload it. */
  onListStale(): void;
  /** The API answered 503: SECRETS_KEY is not set. */
  onStoreUnavailable(): void;
}

export function SecretForm({ secrets, refs, canStore, cannotStoreReason, prefill, onSaved, onListStale, onStoreUnavailable }: Props) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [tried, setTried] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmFor, setConfirmFor] = useState<string | null>(null);

  useEffect(() => {
    if (!prefill) return;
    setName(prefill.name);
    setNameTouched(true);
    setError(null);
    const el = document.getElementById(VALUE_FIELD_ID);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el?.focus({ preventScroll: true });
  }, [prefill]);

  const exists = !!secrets?.some((s) => s.name === name);
  const problem = nameProblem(name);
  const showNameProblem = (nameTouched || tried) && problem;
  const valueProblem = !value ? 'Type or paste the value.' : value.length > MAX_VALUE ? `Too long: at most ${MAX_VALUE} characters.` : null;
  const disabled = !canStore;

  const send = async (target: string, mode: 'create' | 'replace') => {
    const v = value;
    setValue(''); // cleared on send, whatever happens next
    setPending(true);
    setError(null);
    const r = await putSecret(target, v, mode);
    setPending(false);
    if (r.ok) {
      setName('');
      setNameTouched(false);
      setTried(false);
      onSaved({ kind: 'saved', name: target, mode });
      return;
    }
    const cleared = 'The value was cleared; type it again to retry.';
    if (r.status === 412) {
      onListStale();
      setError(
        mode === 'create'
          ? `A secret named ${target} already exists: it was stored after this list loaded. Nothing was saved. ${cleared} Sending again replaces its value, after a confirm.`
          : `${target} no longer exists: it was removed after this list loaded. Nothing was saved. ${cleared} Sending again stores it as a new secret.`,
      );
    } else if (r.status === 503) {
      onStoreUnavailable();
      setError(`The API cannot store secrets: SECRETS_KEY is not set. Nothing was saved. ${cleared}`);
    } else if (r.status === 0) {
      setError(`Could not reach the API. Nothing was saved. ${cleared}`);
    } else {
      setError(`Not saved: ${r.error}. ${cleared}`);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (disabled || pending || problem || valueProblem) {
      if (!problem && valueProblem) document.getElementById(VALUE_FIELD_ID)?.focus();
      else if (problem) document.getElementById(NAME_FIELD_ID)?.focus();
      return;
    }
    if (exists) setConfirmFor(name);
    else void send(name, 'create');
  };

  const users = confirmFor ? (refs.bySecret.get(confirmFor) ?? []) : [];

  return (
    <Panel title={exists ? 'Replace a value' : 'Add a secret'} className="secret-form-panel">
      <form className="secret-form" onSubmit={submit} noValidate autoComplete="off">
        <fieldset disabled={disabled} className="secret-form-fields">
          <legend className="visually-hidden">{exists ? `Replace the value of ${name}` : 'Add a secret'}</legend>
          <TextField
            id={NAME_FIELD_ID}
            label="Name"
            mono
            value={name}
            onChange={(e) => {
              setName(maskName(e.target.value));
              setError(null);
            }}
            onBlur={() => setNameTouched(true)}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            inputMode="text"
            placeholder="claims-hook"
            help="Lowercase letters, digits and dashes, 3 to 64 characters, starting with a letter. A webhook tool names it in its handler."
            error={showNameProblem || null}
          />
          {exists && !problem && (
            <div className="secret-exists" role="status">
              <Icon name="alert" size={16} />
              <div>
                <p>
                  <span className="mono">{name}</span> already exists. Sending replaces its value.
                </p>
                <div className="secret-exists-users">
                  <span className="muted">Used by: </span>
                  <ReferenceList refs={refs.bySecret.get(name)} state={refs} compact />
                </div>
              </div>
            </div>
          )}
          <TextField
            id={VALUE_FIELD_ID}
            label="Value"
            type="password"
            mono
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            data-1p-ignore=""
            data-lpignore="true"
            help="Shown as dots and never shown again. It is cleared from this page as soon as you send it."
            error={tried && valueProblem ? valueProblem : null}
          />
          <div className="secret-form-actions">
            <Button type="submit" variant="primary" icon="secrets" pending={pending} pendingLabel={exists ? 'Replacing…' : 'Storing…'}>
              {exists && !problem ? `Replace value of ${name}…` : 'Store secret'}
            </Button>
            {(name || value) && !pending && (
              <Button
                variant="ghost"
                onClick={() => {
                  setName('');
                  setValue('');
                  setTried(false);
                  setNameTouched(false);
                  setError(null);
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </fieldset>
        {disabled && cannotStoreReason && (
          <p className="lock-note" role="note">
            <Icon name="lock" size={16} />
            <span>{cannotStoreReason}</span>
          </p>
        )}
        {error && <InlineError>{error}</InlineError>}
        {pending && <StatusLine>Sending. The value is no longer on this page.</StatusLine>}
      </form>

      <ConfirmDialog
        open={confirmFor !== null}
        onCancel={() => setConfirmFor(null)}
        title={<>Replace the value of {confirmFor}?</>}
        confirmLabel={`Replace value of ${confirmFor ?? ''}`}
        pendingLabel="Replacing…"
        confirmVariant="primary"
        onConfirm={async () => {
          const target = confirmFor;
          if (!target) return null;
          await send(target, 'replace');
          setConfirmFor(null);
          return null;
        }}
      >
        <div className="secret-dialog">
          <p>The old value stops working. Every tool that names it uses the new value on its next call.</p>
          {refs.status === 'loading' ? (
            <p className="muted">Checking which tools name it…</p>
          ) : users.length ? (
            <>
              <p className="section-label">Used by</p>
              <ul className="secret-dialog-list">
                {users.map((r) => (
                  <li key={`${r.packId}@${r.version}`}>
                    <span className="mono">{r.tools.map((t) => t.name).join(', ')}</span> in <span className="mono">{r.packId} v{r.version}</span>
                    {r.live ? ' (live)' : ''}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="muted">{refs.status === 'error' ? 'Which tools name it could not be checked.' : 'No pack version names it.'}</p>
          )}
          <p className="muted">Workers drop the old value when the API announces the change. A worker that misses the announcement keeps it for up to 5 minutes.</p>
        </div>
      </ConfirmDialog>
    </Panel>
  );
}
