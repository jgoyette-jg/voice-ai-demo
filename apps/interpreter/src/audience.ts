import { type Room, RoomEvent } from '@livekit/rtc-node';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/**
 * Who may hear this participant. A bare identity hears every track; otherwise only the named tracks.
 * Names, not sids: sids change when a track is republished, and a stale sid would silently deny.
 */
export type Grant = string | { identity: string; tracks: string[] };

export interface Permission {
  participantIdentity: string;
  allowAll: boolean;
  allowedTrackSids: string[];
}
export type Send = (room: Room, permissions: Permission[]) => void;

/**
 * Track subscription permissions for one local participant, deny by default.
 *
 * Every track this participant publishes in a shared room is audible to everyone unless this says
 * otherwise, including the phone leg, which mixes everything it can subscribe to. So the lock goes
 * on before anything is published, and a grant naming a track that is not (yet) published grants
 * nothing. Grants are re-sent whenever a track is published or republished.
 */
export class Audience {
  private grants: Grant[] = [];
  private readonly reapply = () => this.apply();

  private constructor(
    private readonly room: Room,
    private readonly send: Send,
  ) {
    room.on(RoomEvent.LocalTrackPublished, this.reapply);
    room.on(RoomEvent.LocalTrackRepublished, this.reapply);
    room.on(RoomEvent.Reconnected, this.reapply);
    this.apply();
  }

  /** Call right after connecting and before publishing. */
  static lock(room: Room, send: Send = sendViaFfi): Audience {
    return new Audience(room, send);
  }

  allow(grants: Grant[]): void {
    this.grants = grants;
    this.apply();
  }

  close(): void {
    this.room.off(RoomEvent.LocalTrackPublished, this.reapply);
    this.room.off(RoomEvent.LocalTrackRepublished, this.reapply);
    this.room.off(RoomEvent.Reconnected, this.reapply);
  }

  private apply(): void {
    const published = new Map<string, string>();
    for (const pub of this.room.localParticipant?.trackPublications.values() ?? []) {
      if (pub.name && pub.sid) published.set(pub.name, pub.sid);
    }
    const permissions = this.grants.flatMap((g): Permission[] => {
      if (typeof g === 'string') return [{ participantIdentity: g, allowAll: true, allowedTrackSids: [] }];
      const sids = g.tracks.flatMap((name) => published.get(name) ?? []);
      return sids.length ? [{ participantIdentity: g.identity, allowAll: false, allowedTrackSids: sids }] : [];
    });
    this.send(this.room, permissions);
  }
}

// `rtc-node` 1.2.3 has no public method for this request, though its native layer handles it (the
// Python SDK's `set_track_subscription_permissions` sends the same one). This is the only private
// API in the project: rtc-node is pinned, and `pnpm spike:one-room` must pass before any upgrade.
const nested = createRequire(createRequire(import.meta.url).resolve('@livekit/rtc-node'));
const bindings = (await import(pathToFileURL(nested.resolve('@livekit/rtc-ffi-bindings')).href)) as Record<string, any>;
const Request = (bindings.SetTrackSubscriptionPermissionsRequest ?? bindings.default?.SetTrackSubscriptionPermissionsRequest) as
  | (new (init: object) => object)
  | undefined;

export function sendViaFfi(room: Room, permissions: Permission[]): void {
  const handle = (room.localParticipant as unknown as { ffi_handle?: { handle: bigint } } | undefined)?.ffi_handle?.handle;
  const client = (globalThis as { _ffiClientInstance?: { request(req: object): unknown } })._ffiClientInstance;
  if (!Request || handle === undefined || !client) {
    // Refuse to continue rather than publish into a room with everyone allowed.
    throw new Error('cannot set track permissions: rtc-node internals changed');
  }
  const value = new Request({ localParticipantHandle: handle, allParticipantsAllowed: false, permissions });
  client.request({ message: { case: 'setTrackSubscriptionPermissions', value } });
}
