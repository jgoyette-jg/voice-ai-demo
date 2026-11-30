/**
 * The pack's own brief fields (a policy number, an incident date), labelled as the pack named them when
 * the call happened. Nothing renders when the pack asks for none, as the clinic does.
 */
import { DoseText } from './Mono.tsx';

export function BriefDetails({ details, guardWords }: { details: Array<{ label: string; value: string }> | undefined; guardWords?: string[] | undefined }) {
  if (!details?.length) return null;
  return (
    <dl className="brief-details">
      {details.map((d) => (
        <div key={d.label}>
          <dt>{d.label}</dt>
          <dd>
            <DoseText text={d.value} {...(guardWords ? { guardWords } : {})} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
