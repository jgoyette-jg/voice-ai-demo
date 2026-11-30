/**
 * S09 Callbacks (#/callbacks?status=open|done): the callback requests the AI recorded. The phone shows
 * only as 'ending 0142' with no reveal; staff check the number with the caller. 'Start outbound
 * reminder' carries label and language only: staff type the phone.
 */
import { isLang } from '@desk/domain';
import { useState } from 'react';
import { ApiMissingState, Button, CallLink, EmptyState, ErrorState, Icon, InlineError, LanguageChip, LinkButton, LoadingState, Mono, Page, PageHeader, PiiMask, ShortId, Tabs, useAnnouncer } from '../../components/index.ts';
import { listCallbacks, setCallbackStatus } from '../../lib/api.ts';
import { shortId } from '../../lib/format.ts';
import { setHashQuery } from '../../lib/router.ts';
import { href, type MatchedRoute } from '../../lib/routes.ts';
import type { CallbackRequest } from '../../lib/types.ts';
import { startedText } from './parts.tsx';
import { useApi } from './useApi.ts';
import { CALLBACK_CHECK_NOTE } from './words.ts';

type Status = 'open' | 'done';

/** The new-call form reads label and language from its hash query; the phone is never carried. */
const reminderHref = (c: CallbackRequest) => href.outboundNew({ label: 'Callback request', ...(isLang(c.language) ? { language: c.language } : {}) });

function CallbackCard({ c, onChanged }: { c: CallbackRequest; onChanged: (seq: number, next: CallbackRequest) => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const announce = useAnnouncer();
  const toggle = async () => {
    const next: Status = c.status === 'open' ? 'done' : 'open';
    setPending(true);
    setError(null);
    const r = await setCallbackStatus(c.seq, next);
    setPending(false);
    if (!r.ok) {
      setError(r.missing ? 'PATCH /api/callbacks/:seq is not available on this API yet.' : r.error);
      return;
    }
    announce(next === 'done' ? 'Callback marked done.' : 'Callback reopened.');
    onChanged(c.seq, { ...c, status: r.data.status, doneAt: r.data.doneAt });
  };
  return (
    <li className={['hx-cb-card', 'panel', c.status === 'done' && 'is-done'].filter(Boolean).join(' ')}>
      <div className="hx-cb-main">
        <p className="hx-cb-when">
          “{c.when || 'No time given'}” <span className="muted">(as said to the AI)</span>
        </p>
        <dl className="hx-facts hx-cb-facts">
          <div className="hx-fact">
            <dt>Requested</dt>
            <dd>
              <Mono>{startedText(c.requestedAt)}</Mono>
            </dd>
          </div>
          <div className="hx-fact">
            <dt>Language</dt>
            <dd>{c.language ? <LanguageChip code={c.language} /> : <span className="muted">Not recorded</span>}</dd>
          </div>
          <div className="hx-fact">
            <dt>Phone</dt>
            <dd>
              <PiiMask phone={c.phoneLast4} />
            </dd>
          </div>
          <div className="hx-fact">
            <dt>From call</dt>
            <dd>
              <CallLink callId={c.callId} aria-label={`Call ${shortId(c.callId)}: open its summary`}>
                <ShortId id={c.callId} />
              </CallLink>
            </dd>
          </div>
          {c.status === 'done' && c.doneAt && (
            <div className="hx-fact">
              <dt>Done</dt>
              <dd>
                <Mono>{startedText(c.doneAt)}</Mono>
              </dd>
            </div>
          )}
        </dl>
        {error && <InlineError>{error}</InlineError>}
      </div>
      <div className="hx-cb-actions">
        {c.status === 'open' ? (
          <Button variant="primary" icon="check" onClick={() => void toggle()} pending={pending} pendingLabel="Marking done…">
            Mark done
          </Button>
        ) : (
          <Button icon="retry" onClick={() => void toggle()} pending={pending} pendingLabel="Reopening…">
            Reopen
          </Button>
        )}
        {c.status === 'open' && (
          <LinkButton href={reminderHref(c)} icon="outbound" variant="outline" title="Prefills label and language only. You type the phone.">
            Start outbound reminder
          </LinkButton>
        )}
      </div>
    </li>
  );
}

export function CallbacksPage({ route }: { route: MatchedRoute }) {
  const status: Status = route.query.status === 'done' ? 'done' : 'open';
  const list = useApi(`callbacks:${status}`, () => listCallbacks(status));
  const [changed, setChanged] = useState<Map<number, CallbackRequest>>(new Map());
  const rows = list.result?.ok ? list.result.data.map((c) => changed.get(c.seq) ?? c) : null;
  // A card marked done (or reopened) stays where it is until the next refresh, so it can be undone.
  const shown = rows;
  const inTab = rows?.filter((c) => c.status === status).length;
  const reload = () => {
    setChanged(new Map());
    list.reload();
  };

  return (
    <Page className="hx-page" width="narrow">
      <PageHeader
        title="Callbacks"
        subtitle="Callback requests the AI recorded during calls."
        actions={
          <Button icon="retry" onClick={reload} pending={list.loading && !!list.result} pendingLabel="Refreshing…">
            Refresh
          </Button>
        }
      />
      <p className="hx-cb-note">
        <Icon name="piiMasked" size={16} /> <span>{CALLBACK_CHECK_NOTE} Only the last four digits are shown, by design.</span>
      </p>
      <Tabs<Status>
        label="Callback status"
        value={status}
        onChange={(v) => {
          setChanged(new Map());
          setHashQuery({ status: v === 'open' ? undefined : v });
        }}
        tabs={[
          { value: 'open', label: 'Open', ...(status === 'open' && inTab !== undefined ? { count: inTab } : {}) },
          { value: 'done', label: 'Done', ...(status === 'done' && inTab !== undefined ? { count: inTab } : {}) },
        ]}
      >
        {!list.result ? (
          <LoadingState rows={3} label="Loading callbacks" />
        ) : !list.result.ok ? (
          list.result.missing ? (
            <ApiMissingState route="GET /api/callbacks" what="Callback requests are not available on this API yet." />
          ) : (
            <ErrorState title="Could not load callbacks." reason={list.result.error} onRetry={reload} />
          )
        ) : (
          <>
            {shown && shown.length ? (
              <ul className="hx-cb-list">
                {shown.map((c) => (
                  <CallbackCard key={c.seq} c={c} onChanged={(seq, next) => setChanged((m) => new Map(m).set(seq, next))} />
                ))}
              </ul>
            ) : (
              <EmptyState icon="callbacks" title={status === 'open' ? 'No callback requests.' : 'No callbacks marked done.'} />
            )}
          </>
        )}
      </Tabs>
    </Page>
  );
}
