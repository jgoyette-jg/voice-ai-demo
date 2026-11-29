/**
 * The Desk area. Routes (lib/routes.ts):
 *   'sign-in'       #/sign-in            S01 Choose your name
 *   'desk'          #/desk[?preview=:id&filter=waiting|mine|outbound]  S02 queue with preview, S03 brief
 */
import { useRoute } from '../../lib/routes.ts';
import { ClaimsProvider } from './claims.tsx';
import { Queue } from './Queue.tsx';
import { parseFilter } from './queueModel.ts';
import { SignIn } from './SignIn.tsx';
import './desk.css';

export { BriefPanel, type BriefPanelProps } from './BriefPanel.tsx';

export default function DeskPage() {
  const route = useRoute();
  if (route?.name === 'sign-in') return <SignIn />;
  const previewId = route?.query.preview || null;
  return (
    <ClaimsProvider>
      <Queue previewId={previewId} filter={parseFilter(route?.query.filter)} />
    </ClaimsProvider>
  );
}
