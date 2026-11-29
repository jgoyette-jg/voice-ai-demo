/**
 * The History area. Routes (lib/routes.ts):
 *   'history'       #/history[?from&to&direction&endReason&operator&pack&open]  S07 Call history + DrillDrawer
 *   'history.call'  #/history/:callId[?tab=summary|timeline|tools|latency|outbound]  S08 Call record and audit
 *   'callbacks'     #/callbacks[?status=open|done]                                S09 Callbacks
 * Every Phase 2 route that is missing on this API renders ApiMissingState naming it. A phone only ever
 * appears as 'ending 0142', call ids as their first 8 characters, and never a raw event id.
 */
import { useRoute } from '../../lib/routes.ts';
import { CallbacksPage } from './Callbacks.tsx';
import { CallRecord } from './CallRecord.tsx';
import { HistoryList } from './HistoryList.tsx';
import './history.css';

export default function HistoryPage() {
  const route = useRoute();
  if (!route) return null;
  if (route.name === 'callbacks') return <CallbacksPage route={route} />;
  if (route.name === 'history.call') return <CallRecord key={route.params.callId} route={route} />;
  return <HistoryList route={route} />;
}
