/**
 * The Outbound area. Routes (lib/routes.ts):
 *   'outbound'      #/outbound[?status=:code][&job=:id]   S10 Outbound jobs, with the job drawer
 *   'outbound.new'  #/outbound/new                        S11 New outbound call
 *   'outbound.job'  #/outbound/:jobId                     one job as a page (the drawer's content)
 * The phone column never exists. Queueing is disabled while you are on a call.
 */
import { LinkButton, LoadingState, Page, PageHeader, PagePlaceholder } from '../../components/index.ts';
import { getOutboundJob, listOutboundJobs } from '../../lib/api.ts';
import { href, useRoute } from '../../lib/routes.ts';
import type { OutboundJobDetail } from '../../lib/types.ts';
import { JobDetail } from './JobDetail.tsx';
import { JobsPage, POLL_MS } from './JobsPage.tsx';
import { NewJobPage } from './NewJobPage.tsx';
import { usePoll } from './usePoll.ts';
import './outbound.css';

function JobPage({ jobId }: { jobId: string }) {
  const detail = usePoll<OutboundJobDetail>(() => getOutboundJob(jobId), POLL_MS, `job-page:${jobId}`);
  // The list row is the fallback when the job route is not on this API.
  const list = usePoll(detail.error?.missing ? listOutboundJobs : null, POLL_MS, `job-page-list:${jobId}:${detail.error?.missing ? 1 : 0}`);
  const row = list.data?.find((j) => j.id === jobId) ?? null;
  const label = detail.data?.label ?? row?.label;
  return (
    <Page className="ob-page" width="narrow">
      <PageHeader
        title={label ?? 'Outbound job'}
        {...(label ? { subtitle: 'Synthetic patient label' } : {})}
        back={{ href: href.outbound(), label: 'Outbound jobs' }}
        actions={
          <LinkButton href={href.outbound({ job: jobId })} icon="history">
            Show in the list
          </LinkButton>
        }
      />
      {detail.error?.missing && list.data === null && !list.error ? <LoadingState rows={4} label="Loading the job" /> : <JobDetail jobId={jobId} row={row} detail={detail} />}
    </Page>
  );
}

export default function OutboundPage() {
  const route = useRoute();
  if (route?.name === 'outbound.new') return <NewJobPage />;
  if (route?.name === 'outbound.job' && route.params.jobId) return <JobPage key={route.params.jobId} jobId={route.params.jobId} />;
  if (route?.name === 'outbound') return <JobsPage openJobId={route.query.job || null} statusFilter={route.query.status} />;
  return <PagePlaceholder area="Outbound" route={route} screens="S10, S11" />;
}
