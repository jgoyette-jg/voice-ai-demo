# In person: one tablet, push to talk

A staff member and a patient in the same room share one tablet. The staff member opens a session at
`#/in-person` and picks the patient's language. After that, each person holds their own button to speak,
and the tablet's speaker plays the translation of what the other person said.

## How it works

- **Session.** `POST /api/in-person { language }` creates a call with direction `in_person`, pinned to the
  org's pack. The `in_person_started` event moves it from `queued` straight to `claimed`, held by the staff
  member: there is no intake and no queue. An interpreter is then dispatched with `inPerson: true`, and the
  tablet joins as the `operator` identity. Its token can publish data, so it can send turn ends.
- **One mic, two tracks.** The tablet splits its mic in Web Audio into `staff-mic` and `patient-mic`, each
  behind a gain gate (`apps/web/src/lib/talkGate.ts`). Only the held side carries sound. Each interpreter
  lane listens to one track by name (`bridge.ts`, `listen(..., trackName)`): the patient is the caller's
  lane and the staff member the operator's. The cascade, the guard and the transcript are unchanged.
- **Turns.** Pressing a button sends `{ side, phase: 'start' }` on the `turn` data topic; letting go sends
  `phase: 'end'`, after a 200 ms tail.
  Everything said in one hold is one line and one translation. On release the lane flushes its
  speech-to-text and commits as soon as the last words arrive, or after at most `TURN_SETTLE_MS`
  (600 ms). If the guard holds any part of a turn, none of it is spoken. Within a turn the guard also
  compares sentence by sentence, so two doses cannot trade places.
- **Playback.** A translation never starts while a button is held, and the two never play at once
  (`apps/interpreter/src/floor.ts`). One already playing when a button is pressed goes on, quieter.
- **Echo.** Only one side can be open at a time, so one person's words never reach the other's lane.
- **Lifecycle.** A tablet that drops, or is reloaded, has `LIMITS.operatorGraceMs` from the moment it left
  to come back; it does so by itself, claiming the session again for a fresh token. If it stays gone, the session ends with `tablet_left`. An in-person session is never released back to a queue,
  and a lost interpreter is replaced the same way as on a call.
- **Billing.** Before `live` an in-person session bills operator time only, since there is no AI intake.

## Not yet built

- The per-session consent screen, and switching to a human interpreter from inside the session.
- Localized held-sentence messages beyond English and Spanish, and a kiosk lock.
- Measurement: whether the LiveKit Inference gateway passes the flush on as a Deepgram Finalize, and
  how much of the tablet's own speaker reaches its mic.
- The buttonless variant ("assisted auto"), staged as described in the PRD.
