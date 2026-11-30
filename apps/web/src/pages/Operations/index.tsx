/**
 * The Operations area (S17), behind ADMIN_TOKEN except Quality:
 *   'ops'          #/ops          readiness checklist, Inference, tiles, metrics
 *   'ops.workers'  #/ops/workers  workers table and the Drain dialog (typed id)
 *   'ops.quality'  #/ops/quality  guard decisions on your call and stage medians over recent calls
 * Counts, states and presence only: 'No conversation content is shown here.'
 */
import { useRoute } from '../../lib/routes.ts';
import HealthView from './Health.tsx';
import BillingView from './Billing.tsx';
import QualityView from './Quality.tsx';
import WorkersView from './Workers.tsx';
import './operations.css';

export default function OperationsPage() {
  const route = useRoute();
  if (route?.name === 'ops.workers') return <WorkersView />;
  if (route?.name === 'ops.quality') return <QualityView />;
  if (route?.name === 'ops.billing') return <BillingView />;
  return <HealthView />;
}
