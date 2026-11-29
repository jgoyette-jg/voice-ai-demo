import { clinic } from './clinic.ts';
import type { DomainPack } from './types.ts';

export * from './types.ts';
export { clinic };

const PACKS: Record<string, DomainPack> = { clinic };

/**
 * The pack this process serves, from DESK_PACK (default: the clinic). One pack per deployment for now;
 * choosing it per call, from the dialed number, is a later step.
 */
export function activePack(): DomainPack {
  const id = process.env.DESK_PACK ?? 'clinic';
  const pack = PACKS[id];
  if (!pack) throw new Error(`DESK_PACK=${id}: no such pack (known: ${Object.keys(PACKS).join(', ')})`);
  return pack;
}
