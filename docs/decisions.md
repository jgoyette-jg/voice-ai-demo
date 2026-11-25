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
