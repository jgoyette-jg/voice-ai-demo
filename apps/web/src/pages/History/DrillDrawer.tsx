/**
 * DrillDrawer: 480 px on the right, Brief (the newest summary this tab has, from the event stream when
 * the call is open) and Timeline. [ and ] step through rows when the page gives onPrev/onNext; 'Open full
 * record' goes to #/history/:id. The history list opens it with ?open=:id; every other page opens it with
 * ?call=:id through components/shell/DrillDrawerHost.tsx, which loads this module on demand.
 */
import { useState } from 'react';
import { Drawer, LinkButton, ShortId, Tabs } from '../../components/index.ts';
import { getCallEvents } from '../../lib/api.ts';
import { languagePair } from '../../lib/derive.ts';
import { href } from '../../lib/routes.ts';
import { useNow } from '../../lib/time.ts';
import type { CallSummary } from '../../lib/types.ts';
import { EventTimeline } from './Timeline.tsx';
import { useApi } from './useApi.ts';
import { attemptsOf, BriefBlock, DirectionText, durationOf, KeyFacts, Outcome, PackLink, startedText } from './parts.tsx';
import './history.css';

type DrawerTab = 'brief' | 'timeline';

export interface DrillDrawerProps {
  call: CallSummary;
  onClose: () => void;
  onPrev?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
}

export function DrillDrawer({ call, onClose, onPrev, onNext }: DrillDrawerProps) {
  const [tab, setTab] = useState<DrawerTab>('brief');
  const now = useNow();
  const events = useApi(tab === 'timeline' || call.endReason === 'operator' ? `events:${call.id}:${call.version ?? call.updatedAt}` : null, () => getCallEvents(call.id), { group: `events:${call.id}` });
  const d = durationOf(call, now);
  return (
    <Drawer
      open
      onClose={onClose}
      title={
        <>
          Call <ShortId id={call.id} />
        </>
      }
      {...(onPrev ? { onPrev } : {})}
      {...(onNext ? { onNext } : {})}
      footer={
        <>
          {call.state !== 'ended' && (
            <LinkButton href={href.callPreview(call.id)} icon="calls">
              Open in the queue
            </LinkButton>
          )}
          <LinkButton href={href.historyCall(call.id)} variant="primary" icon="history" title="Shift+Enter on a history row">
            Open full record
          </LinkButton>
        </>
      }
    >
      <KeyFacts
        items={[
          { label: 'Outcome', value: <Outcome call={call} events={events.result?.ok ? events.result.data : null} /> },
          { label: 'Direction', value: <DirectionText direction={call.direction} /> },
          { label: 'Language', value: call.brief ? languagePair(call.brief.language) : 'Not recorded' },
          { label: 'Started', value: startedText(call.createdAt), mono: true },
          { label: d.open ? 'Open for' : 'Duration', value: d.text, mono: true },
          { label: 'Operator', value: call.operatorId ?? 'None', mono: !!call.operatorId },
          { label: 'Interpreter attempts', value: String(attemptsOf(call)), mono: true },
          { label: 'Pack', value: <PackLink pack={call.pack} /> },
        ]}
      />
      <Tabs<DrawerTab>
        label="Call details"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'brief', label: 'Brief' },
          { value: 'timeline', label: 'Timeline' },
        ]}
      >
        {tab === 'brief' ? <BriefBlock brief={call.brief} /> : <EventTimeline callId={call.id} result={events.result} loading={events.loading} onRetry={events.reload} compact />}
      </Tabs>
    </Drawer>
  );
}

export default DrillDrawer;
