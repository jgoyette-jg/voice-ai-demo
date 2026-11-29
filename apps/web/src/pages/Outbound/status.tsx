/**
 * Outbound status pieces shared by the list, the drawer and the form: the status badge (glyph + word,
 * color only reinforces), next-try wording in your time plus the callee's zone, and gate rule words.
 */
import { Badge, Icon, type GlyphName } from '../../components/index.ts';
import { deriveOutboundStatus, type OutboundStatus, type OutboundStatusKind } from '../../lib/derive.ts';
import { weekdayTime } from '../../lib/format.ts';
import type { GateRule, OutboundJob, OutboundStatusCode } from '../../lib/types.ts';
import { calleeTimes, zoneList, zonesOf, STATE_NAMES } from './callingWindow.ts';
import type { EstimateVerdict } from './callingWindow.ts';

export const STATUS_ICON: Record<OutboundStatusKind, GlyphName> = {
  Due: 'clock',
  Deferred: 'deferred',
  Retry: 'retry',
  DispatchRetrying: 'retry',
  Calling: 'outbound',
  Done: 'ok',
  Failed: 'error',
  Blocked: 'gateBlocked',
};

/** Filter chips, in the order the header shows them. */
export const STATUS_FILTERS: Array<{ code: OutboundStatusCode; label: string; kind: OutboundStatusKind }> = [
  { code: 'calling', label: 'Calling', kind: 'Calling' },
  { code: 'due', label: 'Due', kind: 'Due' },
  { code: 'deferred', label: 'Deferred', kind: 'Deferred' },
  { code: 'retry_scheduled', label: 'Retry scheduled', kind: 'Retry' },
  { code: 'dispatch_retrying', label: 'Could not start', kind: 'DispatchRetrying' },
  { code: 'done', label: 'Done', kind: 'Done' },
  { code: 'failed', label: 'Failed', kind: 'Failed' },
  { code: 'blocked', label: 'Blocked', kind: 'Blocked' },
];

export const isStatusCode = (v: string | undefined): v is OutboundStatusCode => STATUS_FILTERS.some((f) => f.code === v);

export function OutboundStatusBadge({ status }: { status: OutboundStatus }) {
  return (
    <Badge tone={status.tone} icon={STATUS_ICON[status.kind]} filled={status.kind === 'Calling'} outline={status.kind !== 'Calling'} className={`ob-status ob-status-${status.code}`}>
      {status.label}
    </Badge>
  );
}

/** Codes whose job waits for notBefore. */
const WAITING: ReadonlySet<OutboundStatusCode> = new Set(['deferred', 'retry_scheduled', 'dispatch_retrying']);

export interface NextTry {
  /** 'Tue 08:00 your time', 'Now', or null when there is no next try. */
  primary: string | null;
  /** '07:00 Central · 06:00 Mountain' at the callee, when the state is known. */
  callee: string | null;
}

export function nextTry(job: OutboundJob, status: OutboundStatus = deriveOutboundStatus(job)): NextTry {
  if (status.code === 'due') return { primary: 'Now', callee: null };
  if (status.code === 'calling') return { primary: 'In progress', callee: null };
  if (!WAITING.has(status.code)) return { primary: null, callee: null };
  return { primary: `${weekdayTime(job.notBefore)} your time`, callee: calleeTimes(job.notBefore, job.usState) };
}

export function NextTryCell({ job, status }: { job: OutboundJob; status: OutboundStatus }) {
  const t = nextTry(job, status);
  if (!t.primary) return <span className="muted" aria-label="No next try">–</span>;
  return (
    <span className="ob-next">
      <span className="mono">{t.primary}</span>
      {t.callee && <span className="ob-next-callee mono muted">{t.callee}</span>}
    </span>
  );
}

/** 'TX (Central, Mountain)' or 'State not given'. */
export function usStateWords(usState: string | null | undefined): string {
  if (usState === undefined) return 'Not reported by this API';
  if (!usState) return 'Not given: guessed from the area code when due';
  const labels = zonesOf(usState).map((z) => z.label);
  const name = STATE_NAMES[usState.toUpperCase()] ?? usState;
  return labels.length ? `${name} (${zoneList(labels)} time)` : name;
}

export const GATE_ORDER: GateRule[] = ['allowlist', 'dnc', 'consent', 'timezone', 'window'];

export const GATE_RULE_LABEL: Record<GateRule, string> = {
  allowlist: 'Dial allowlist',
  dnc: 'Do-not-call',
  consent: 'Consent',
  timezone: 'Time zone',
  window: 'Calling window',
};

const RULE_TEXT: Record<GateRule, Partial<Record<EstimateVerdict, string>>> = {
  allowlist: { pass: 'The number is on the dial allowlist.', block: 'The number is not on the dial allowlist.' },
  dnc: { pass: 'Not marked do-not-call.', block: 'Marked do-not-call.' },
  consent: { pass: 'Consent recorded.', block: 'No consent recorded.' },
  timezone: { pass: 'The time zone is known.', block: 'Unknown: no state, and the area code is not one the gate knows.' },
  window: { pass: 'Open now in every zone of the state.', defer: 'Closed now: the call waits for the next opening.' },
};

export function ruleText(rule: GateRule, verdict: EstimateVerdict): string {
  if (verdict === 'unchecked') return 'Not checked: an earlier rule decided.';
  if (verdict === 'unknown') return 'Checked by the API when the call is due. This page cannot see the allowlist.';
  return RULE_TEXT[rule][verdict] ?? verdict;
}

const VERDICT_STYLE: Record<EstimateVerdict, { icon: GlyphName; word: string; tone: string }> = {
  pass: { icon: 'ok', word: 'Pass', tone: 'live' },
  block: { icon: 'gateBlocked', word: 'Blocks', tone: 'blocked' },
  defer: { icon: 'deferred', word: 'Defers', tone: 'check' },
  unchecked: { icon: 'dot', word: 'Not checked', tone: 'stale' },
  unknown: { icon: 'lock', word: 'API checks', tone: 'stale' },
};

/** One gate rule as a list row: verdict glyph and word, the rule, and what it means. */
export function GateRuleRow({ rule, verdict, detail }: { rule: GateRule; verdict: EstimateVerdict; detail?: string }) {
  const s = VERDICT_STYLE[verdict];
  return (
    <li className={`ob-rule tone-${s.tone} is-${verdict}`}>
      <span className="ob-rule-verdict">
        <Icon name={s.icon} size={16} />
        <span>{s.word}</span>
      </span>
      <span className="ob-rule-body">
        <span className="ob-rule-name">{GATE_RULE_LABEL[rule]}</span>
        <span className="ob-rule-text">{detail ?? ruleText(rule, verdict)}</span>
      </span>
    </li>
  );
}
