import { describe, expect, it } from 'vitest';
import type { TranscriptLine } from '../../lib/types.ts';
import { intakeTurnsOf, sentencesOf } from './Transcript.tsx';

const line = (captionId: string, speaker: TranscriptLine['speaker'], kind: TranscriptLine['kind'], text: string, language = 'es'): TranscriptLine => ({
  captionId,
  speaker,
  kind,
  language,
  text,
  voice: null,
  recordedAt: '2026-12-02T15:00:00Z',
});

describe('the transcript tab', () => {
  const lines = [
    line('intake:AJ_1:1', 'ai', 'source', 'Hola, gracias por llamar.'),
    line('intake:AJ_1:2', 'caller', 'source', 'Necesito una cita.'),
    line('1:1', 'caller', 'source', 'Tomo 20 miligramos.'),
    line('1:1', 'caller', 'translation', 'I take 20 milligrams.', 'en'),
    line('intake:AJ_2:1', 'ai', 'source', 'Disculpe, se cortó la línea.'), // a replacement intake
  ];
  it('keeps the conversation with the AI apart, one turn per line, in order', () => {
    expect(intakeTurnsOf(lines).map((l) => `${l.speaker}: ${l.text}`)).toEqual([
      'ai: Hola, gracias por llamar.',
      'caller: Necesito una cita.',
      'ai: Disculpe, se cortó la línea.',
    ]);
  });
  it('groups only interpreted lines into sentences', () => {
    const s = sentencesOf(lines);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ id: '1:1', heard: { text: 'Tomo 20 miligramos.' }, spoken: { text: 'I take 20 milligrams.' } });
  });
});
