import type { Glossary } from '@desk/domain';

export type Lang = 'en' | 'es';

/** What an outbound intake knows about the call it placed. */
export interface OutboundTarget {
  label: string;
  reason: string;
}

/**
 * Everything that makes the desk a clinic rather than any other line of business: the words the agents
 * say, the terms they listen for, the voices they use and the people they talk about. The layers
 * underneath (conversation, interpretation, media, control plane) read it and stay the same.
 *
 * Step 1 of docs/deployment (seams to cut). Still in the code, for later steps: entity validators (the
 * dose guard), the brief schema, the eval sentences, and choosing a pack per call.
 */
export interface DomainPack {
  id: string;
  /** Voice per language, for text-to-speech. */
  voices: Record<Lang, string>;
  /** Terms the recognizer is prompted with and the translation must keep exactly. */
  glossary: Glossary;
  interpretation: {
    /** First line of the translation prompt: who is talking to whom. */
    setting: string;
    /** How the translation prompt names each side, so pronouns come out right. */
    caller: string;
    staff: string;
    /** The caller's side once more than one voice is on the line: never assume who is talking. */
    callerUnsure: string;
  };
  intake: {
    instructions: string;
    /** Added once a person has been asked for. */
    waiting: string;
    /** Said while the person is being connected. */
    bridging: Record<Lang, string>;
    /** The greeting, each part in the voice of its own language. */
    greeting: Array<{ text: string; language: Lang }>;
  };
  outbound: {
    /** Instructions for a call the desk placed. */
    preamble: (t: OutboundTarget) => string;
    /** The first thing said to whoever answers: who is calling, and are you the person. */
    opening: Record<Lang, (label: string) => string>;
    /** Left on a machine: no name, no reason, nothing sensitive. */
    voicemail: Record<Lang, string>;
  };
}
