# Decisions

## 1. Two rooms, and the interpreter bridges them

LiveKit's SIP bridge subscribes to every audio track in its room and mixes them into the phone leg,
so a phone customer cannot choose what to hear. Track subscription permissions could hide the
operator's microphone, but they depend on timing around publish and reconnect, and `rtc-node` does
not expose them. Instead the operator's microphone is published only in room B, and the interpreter
is the only path between rooms.

**Evidence** (`pnpm spike:rooms`, tone amplitude at the customer, full scale 8000; same result on local LiveKit 1.13.11
and on LiveKit Cloud):

| Layout | Operator tone heard by customer |
|---|---|
| One room (negative control) | about 8030, i.e. full leak |
| Two rooms, steady state and through full reconnects of each party | 30 or less (codec residue) |

The spike exits non-zero when a leak is planted on purpose.

One `rtc-node` process holding both rooms under self-minted tokens works on both.

**Not yet proven:** a real SIP leg and 8 kHz phone audio.

## 2. Call state is a projection, guarded by compare-and-set

`packages/domain/src/states.ts` is a pure reducer and the only place transitions exist. The store
re-runs it after losing a version race, so domain rules pick the winner. `ended` is absorbing.

**Found by testing:** deduplicating *rejected* events by id made a `bridge_ready` that arrived early
unrecoverable, because its redelivery was dropped as a duplicate and the call stuck in `bridging`.
Only accepted events now count as duplicates. This relies on producers redelivering.

## 3. The accuracy guard compares normalized meaning, not text

"dos tabletas" equals "2 tablets"; 15 and 50 differ. It compares a transcript with its translation,
so **it cannot catch a speech recognition error**. It covers English and Spanish only, and drug names
only from the glossary.

**Found by testing:** bare Spanish "mil" (1000) was read as no number at all.

## Reconnects and hangups

Found by rehearsing the real worker, not by the bare-room spike:

- During our own full reconnect the SDK emits `participantDisconnected` for everyone else (measured on
  Cloud: 2 ms, back at 91 ms, `reconnected` at 237 ms). Treating that as a hangup ends a live call, so
  `onHangup` only trusts absence while connected and re-checks after `reconnected`.
- A forced **full** reconnect of the job's own Room A connection ends the job: the parent worker
  receives a shutdown request about 35 ms in. Most likely LiveKit terminates a job when its agent
  participant leaves; the sender was not traced. A **resume** of Room A and a full reconnect of Room B
  both recover, with the gaps measured below.
- **Open:** after a full reconnect of Room A, both directions go silent until a new interpreter is
  dispatched. The reconciler must do that. Not built yet.
- A peak-level check passed while audio was dead for 22 s. The call test now also requires audio at the end.

## What a caller actually receives

On the first phone test the caller heard "a few lower sounds", which a once-a-second level check at
LiveKit had missed. So we dial our own number from a second room and record both what LiveKit sends
toward the phone and what comes back through SIP. Levels are relative to the 2000 Hz interpreter tone,
on the received recording, one call each:

| Call | 1000 Hz (operator) held for 200 ms | Gaps in the interpreter's tone |
|---|---|---|
| Deliberate leak (control) | 0 dB, caught | none |
| No reconnects | -68 dB or lower | none; one 3 dB dip at the start |
| Spaced reconnects | -64 dB or lower | 0.1 to 0.6 s at each forced reconnect |

- No operator tone crossed, including during the gaps. Gap edges make a brief broadband click.
- The earlier "no silent second" result was an artifact of one-second sampling.
- **Unexplained:** one 0.2 s gap and one 0.1 s dip in the spaced call with no forced event near them.
  Both are on the sent recording, so they start before the SIP bridge.
- **Not covered:** a mobile network, its voice codec, and a handset.
- **Reported, not reproduced:** the caller heard the tone come back slightly lower in pitch. Every resume
  measured on the received recordings came back within 0.1 Hz of 2000 Hz (`spikes/pitch.ts`, checked
  against a tone that really shifts). Re-encoding one recording with AMR-NB, AMR-WB and GSM showed no
  shift after the resumes it could measure. The operator's tone is an octave lower, so a slight drop is
  not that. What the handset played was never recorded.
