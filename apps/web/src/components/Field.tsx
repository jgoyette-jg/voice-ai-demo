/**
 * Form fields. Every control has a visible label; help and errors are linked with aria-describedby.
 * Inputs have line-strong borders (>= 3:1). CharCounter turns held-colored, with words, over the limit.
 */
import { type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, useId } from 'react';
import { Icon } from './icons.tsx';

interface FieldFrame {
  label: ReactNode;
  help?: ReactNode;
  /** Error text from validation or a 400/422 issue mapped to this field. */
  error?: ReactNode | null;
  /** Shows a CharCounter when set. */
  maxLength?: number;
  length?: number;
  /** Visually hidden label (still announced). */
  hideLabel?: boolean;
  className?: string;
  /** Extra content right of the label (chips like 'Privacy-sensitive'). */
  aside?: ReactNode;
}

function Frame({ id, label, help, error, maxLength, length, hideLabel, className, aside, children }: FieldFrame & { id: string; children: ReactNode }) {
  return (
    <div className={['field', error && 'has-error', className].filter(Boolean).join(' ')}>
      <div className="field-label-row">
        <label htmlFor={id} className={hideLabel ? 'visually-hidden' : 'field-label'}>
          {label}
        </label>
        {aside}
        {maxLength !== undefined && length !== undefined && <CharCounter length={length} max={maxLength} />}
      </div>
      {children}
      {help && (
        <p id={`${id}-help`} className="field-help">
          {help}
        </p>
      )}
      {error && <FieldIssue id={`${id}-error`}>{error}</FieldIssue>}
    </div>
  );
}

const describedBy = (id: string, help: unknown, error: unknown) => [help ? `${id}-help` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;

export function TextField({ label, help, error, maxLength, hideLabel, className, aside, mono, showCount, id: given, ...input }: FieldFrame & Omit<InputHTMLAttributes<HTMLInputElement>, 'maxLength'> & { mono?: boolean; showCount?: boolean }) {
  const auto = useId();
  const id = given ?? auto;
  const length = typeof input.value === 'string' ? input.value.length : undefined;
  return (
    <Frame id={id} label={label} help={help} error={error} {...(showCount && maxLength !== undefined && length !== undefined ? { maxLength, length } : {})} {...(hideLabel ? { hideLabel } : {})} {...(className ? { className } : {})} aside={aside}>
      <input id={id} className={['input', mono && 'mono'].filter(Boolean).join(' ')} aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, help, error)} {...input} />
    </Frame>
  );
}

export function TextArea({ label, help, error, maxLength, hideLabel, className, aside, mono, id: given, ...input }: FieldFrame & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'maxLength'> & { mono?: boolean }) {
  const auto = useId();
  const id = given ?? auto;
  const length = typeof input.value === 'string' ? input.value.length : undefined;
  return (
    <Frame id={id} label={label} help={help} error={error} {...(maxLength !== undefined && length !== undefined ? { maxLength, length } : {})} {...(hideLabel ? { hideLabel } : {})} {...(className ? { className } : {})} aside={aside}>
      <textarea id={id} className={['input', 'textarea', mono && 'mono'].filter(Boolean).join(' ')} aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, help, error)} {...input} />
    </Frame>
  );
}

export function Select({ label, help, error, hideLabel, className, aside, options, id: given, ...select }: FieldFrame & SelectHTMLAttributes<HTMLSelectElement> & { options: Array<{ value: string; label: string; disabled?: boolean }> }) {
  const auto = useId();
  const id = given ?? auto;
  return (
    <Frame id={id} label={label} help={help} error={error} {...(hideLabel ? { hideLabel } : {})} {...(className ? { className } : {})} aside={aside}>
      <select id={id} className="input select" aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, help, error)} {...select}>
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
    </Frame>
  );
}

export function Checkbox({ label, help, error, checked, onChange, disabled, id: given }: { label: ReactNode; help?: ReactNode; error?: ReactNode | null; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; id?: string }) {
  const auto = useId();
  const id = given ?? auto;
  return (
    <div className={['check-field', error && 'has-error'].filter(Boolean).join(' ')}>
      <input id={id} type="checkbox" className="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-describedby={describedBy(id, help, error)} aria-invalid={error ? true : undefined} />
      <label htmlFor={id}>{label}</label>
      {help && (
        <p id={`${id}-help`} className="field-help">
          {help}
        </p>
      )}
      {error && <FieldIssue id={`${id}-error`}>{error}</FieldIssue>}
    </div>
  );
}

/** An on/off switch (role=switch) with a visible label and state word. */
export function Switch({ label, checked, onChange, disabled, help }: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; help?: ReactNode }) {
  const id = useId();
  return (
    <div className="switch-field">
      <button id={id} type="button" role="switch" aria-checked={checked} className={['switch', checked && 'is-on'].filter(Boolean).join(' ')} disabled={disabled} onClick={() => onChange(!checked)} aria-describedby={help ? `${id}-help` : undefined}>
        <span className="switch-knob" aria-hidden="true" />
      </button>
      <label htmlFor={id}>{label}</label>
      <span className="switch-word">{checked ? 'On' : 'Off'}</span>
      {help && (
        <p id={`${id}-help`} className="field-help">
          {help}
        </p>
      )}
    </div>
  );
}

/** Radio group in a fieldset with a legend. */
export function RadioGroup<V extends string>({ legend, value, onChange, options, help, error, disabled, name }: { legend: ReactNode; value: V; onChange: (v: V) => void; options: Array<{ value: V; label: ReactNode; help?: ReactNode }>; help?: ReactNode; error?: ReactNode | null; disabled?: boolean; name?: string }) {
  const auto = useId();
  const group = name ?? auto;
  return (
    <fieldset className={['radio-group', error && 'has-error'].filter(Boolean).join(' ')} disabled={disabled}>
      <legend className="field-label">{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className="radio">
          <input type="radio" name={group} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
          <span>
            {o.label}
            {o.help && <span className="field-help"> {o.help}</span>}
          </span>
        </label>
      ))}
      {help && <p className="field-help">{help}</p>}
      {error && <FieldIssue>{error}</FieldIssue>}
    </fieldset>
  );
}

/** Segmented control (EN / ES) as a radio group with button looks. */
export function Segmented<V extends string>({ legend, value, onChange, options, disabled }: { legend: ReactNode; value: V; onChange: (v: V) => void; options: Array<{ value: V; label: ReactNode }>; disabled?: boolean }) {
  const name = useId();
  return (
    <fieldset className="segmented" disabled={disabled}>
      <legend className="field-label">{legend}</legend>
      <div className="segmented-row">
        {options.map((o) => (
          <label key={o.value} className={['segment', value === o.value && 'is-on'].filter(Boolean).join(' ')}>
            <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** '1,204/4000'; over the limit it turns held-colored with 'Over by 12 characters'. */
export function CharCounter({ length, max }: { length: number; max: number }) {
  const over = length - max;
  return (
    <span className={['char-counter', 'mono', over > 0 && 'is-over'].filter(Boolean).join(' ')} aria-live={over > 0 ? 'polite' : undefined}>
      {over > 0 ? `Over by ${over} character${over === 1 ? '' : 's'}` : `${length.toLocaleString('en-US')}/${max}`}
    </span>
  );
}

/** A validation issue attached to a field. */
export function FieldIssue({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p className="field-issue" id={id}>
      <Icon name="error" size={14} />
      <span>{children}</span>
    </p>
  );
}

/**
 * Maps API issue strings ('outbound.preamble: …', 'tools.3 (x).handler.url: …', zod {path, message})
 * to field paths, so forms can show each where it belongs. Unmatched issues go under ''.
 */
export function issuesByPath(issues: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (path: string, msg: string) => (out[path] ??= []).push(msg);
  if (!Array.isArray(issues)) return out;
  for (const i of issues) {
    if (typeof i === 'string') {
      const m = /^([\w.]+(?: \([^)]*\))?(?:\.[\w.]+)*): (.*)$/.exec(i);
      if (m) add(m[1]!.replace(/ \([^)]*\)/g, ''), m[2]!);
      else add('', i);
    } else if (i && typeof i === 'object' && 'message' in i) {
      const path = Array.isArray((i as { path?: unknown }).path) ? ((i as { path: unknown[] }).path.join('.')) : '';
      add(path, String((i as { message: unknown }).message));
    }
  }
  return out;
}
