/**
 * The turn bar, driven through the real caption store with the interpreter's wire messages, in the
 * order one exchange produces them.
 */
import { expect, it } from 'vitest';
import { CaptionStore, TOPICS } from '../../lib/callRoom.real.ts';
import { INTERIM_FRESH_MS, STUCK_MS, turnOf } from './turn.ts';

function exchange() {
  let now = 1_000_000;
  const s = new CaptionStore(() => 1, () => now);
  const turn = () => turnOf(s.state.captions, s.state.interim, now).kind;
  const later = (ms: number) => (now += ms);
  return { s, turn, later };
}

it('follows one exchange: caller speaks, translation plays, your turn, then theirs', () => {
  const { s, turn, later } = exchange();
  expect(turn()).toBe('listening');

  s.receive(TOPICS.captions, { id: '1:0', speaker: 'caller', kind: 'interim', text: 'Quisiera hacer' });
  expect(turn()).toBe('caller_speaking');
  later(800);
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Quisiera hacer una cita.' });
  expect(turn()).toBe('translating_caller');
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'translation', language: 'en', text: 'I would like to make an appointment.' });
  expect(turn()).toBe('translating_caller'); // sent to the voice, not yet playing
  s.receive(TOPICS.playback, { captionId: '1:1', phase: 'playing' });
  expect(turn()).toBe('playing_to_you');
  expect(s.state.captions[0]!.outcome).toBe('playing');
  later(1500);
  s.receive(TOPICS.playback, { captionId: '1:1', phase: 'played' });
  expect(turn()).toBe('your_turn');
  expect(s.state.captions[0]!.outcome).toBe('played');

  s.receive(TOPICS.captions, { id: '1:0', speaker: 'operator', kind: 'interim', text: 'Sure' });
  expect(turn()).toBe('you_speaking');
  s.receive(TOPICS.captions, { id: '1:2', speaker: 'operator', kind: 'source', language: 'en', text: 'Sure, what day?' });
  expect(turn()).toBe('translating_you');
  s.receive(TOPICS.captions, { id: '1:2', speaker: 'operator', kind: 'translation', language: 'es', text: 'Claro, ¿qué día?' });
  s.receive(TOPICS.playback, { captionId: '1:2', phase: 'playing' });
  expect(turn()).toBe('playing_to_caller');
  s.receive(TOPICS.playback, { captionId: '1:2', phase: 'played' });
  expect(turn()).toBe('caller_turn');
});

it('the caller speaking wins over your translation still playing to them', () => {
  const { s, turn } = exchange();
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'operator', kind: 'source', language: 'en', text: 'Take two.' });
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'operator', kind: 'translation', language: 'es', text: 'Tome dos.' });
  s.receive(TOPICS.playback, { captionId: '1:1', phase: 'playing' });
  s.receive(TOPICS.captions, { id: '1:0', speaker: 'caller', kind: 'interim', text: 'Perdón' });
  expect(turn()).toBe('caller_speaking');
});

it('a playing message before its translation still shows as playing', () => {
  const { s, turn } = exchange();
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Hola.' });
  s.receive(TOPICS.playback, { captionId: '1:1', phase: 'playing' });
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'translation', language: 'en', text: 'Hello.' });
  expect(turn()).toBe('playing_to_you');
});

it('a held sentence is not waited on: the operator gets the turn (the held card asks them to act)', () => {
  const { s, turn } = exchange();
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Tomo 50 mg.' });
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'blocked', language: 'en', text: 'Not spoken: numbers: heard [50], translated [15]. Ask them to repeat it.' });
  expect(turn()).toBe('your_turn');
});

it('a stalled partial or a stuck translation does not hold the bar forever', () => {
  const { s, turn, later } = exchange();
  s.receive(TOPICS.captions, { id: '1:0', speaker: 'caller', kind: 'interim', text: 'eh' });
  later(INTERIM_FRESH_MS);
  expect(turn()).toBe('listening');
  s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Hola.' });
  later(STUCK_MS);
  expect(turn()).toBe('your_turn');
});
