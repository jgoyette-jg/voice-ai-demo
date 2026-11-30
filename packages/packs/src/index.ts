import claims from '../seed/claims.json' with { type: 'json' };
import seed from '../seed/clinic.json' with { type: 'json' };
import { envVar, type Pack, PackBody } from './schema.ts';

export * from './cache.ts';
export * from './guard.ts';
export * from './render.ts';
export * from './schema.ts';

/**
 * The packs the code ships with: the first version of each, seeded into the database by the API and
 * used by an agent only if the API has never answered. After that, packs are data, edited live.
 */
export const BUILT_IN: Record<string, PackBody> = { clinic: PackBody.parse(seed), claims: PackBody.parse(claims) };

export function builtIn(id: string): Pack | undefined {
  const body = BUILT_IN[id];
  return body ? { id, version: 0, body } : undefined;
}

/** The pack a deployment serves when nothing else says (DESK_PACK, default the clinic). */
export const defaultPackId = () => envVar('DESK_PACK') ?? 'clinic';
