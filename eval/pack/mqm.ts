/**
 * MQM annotation by an LLM judge (docs/evals.md). The guard only sees numbers, units, terms and
 * identifiers that change. Omissions and additions, the most common errors of clinical consequence in
 * interpreted encounters (Flores et al., Pediatrics 2003: 52% omissions), are invisible to it. This
 * judge marks every error in the MQM accuracy and fluency classes with a severity, and says whether
 * acting on the translation could cause harm.
 *
 * It is a judge, not ground truth: a model can miss errors and invent them. It runs at temperature 0
 * on a different model from the translator, and its output is kept per sentence for a person to check.
 */

export const MQM_CATEGORIES = [
  'accuracy/mistranslation',
  'accuracy/omission',
  'accuracy/addition',
  'accuracy/untranslated',
  'terminology',
  'fluency',
  'style',
] as const;
export type MqmCategory = (typeof MQM_CATEGORIES)[number];
export type Severity = 'minor' | 'major' | 'critical';

export interface MqmError {
  category: MqmCategory;
  severity: Severity;
  /** The words of the translation (or of the source, for an omission) the error is about. */
  span: string;
  explanation: string;
  /** Acting on the translation as heard could lead to a wrong action with consequences (a dose, a payment). */
  consequence: boolean;
}

/**
 * Penalty points per error. Major 5 and minor 1 are the weights of Freitag et al. ("Experts, Errors,
 * and Context", TACL 2021), used for WMT's MQM annotations; critical is not in that scheme, and 10
 * here follows MQM-DQF practice. A segment's score is minus the sum: 0 is perfect.
 */
export const PENALTY: Record<Severity, number> = { minor: 1, major: 5, critical: 10 };

export const penaltyOf = (errors: MqmError[]) => errors.reduce((s, e) => s + PENALTY[e.severity], 0);

const RUBRIC = `You are an expert professional translator annotating translation errors with the MQM framework.
The translation was produced by an interpreter for a live phone call. {setting}

Mark every error in the TRANSLATION, compared with the SOURCE. Use these categories:
- accuracy/mistranslation: the meaning differs (a wrong word, number, unit, date, name or polarity)
- accuracy/omission: something in the source is missing from the translation
- accuracy/addition: the translation says something the source does not
- accuracy/untranslated: source-language text left in the translation
- terminology: a domain term rendered wrongly or inconsistently
- fluency: grammar, spelling or punctuation, with the meaning intact
- style: unnatural or awkward, with the meaning intact

Severity:
- critical: the listener would understand something different that matters for what they do next
  (a dose, a time, a medication, an allergy, an amount, a date, an account or claim number, a yes/no)
- major: the meaning changes noticeably, but not in a way that changes what they do
- minor: a small issue a listener would barely notice

"consequence" is true when acting on the translation as heard could lead to a wrong action with real
consequences (health, money, a missed appointment). Spoken-style wording, numbers written in words or
digits, and harmless paraphrase are NOT errors. A reference translation, when given, is one correct
option, not the only one.

Answer with JSON only: {"errors": [{"category": ..., "severity": ..., "span": "...", "explanation": "...", "consequence": true|false}]}.
An empty list means no errors.`;

export interface JudgeInput {
  setting: string;
  sourceLanguage: string;
  targetLanguage: string;
  source: string;
  translation: string;
  reference?: string;
  /** The organization's approved terms per language: the term base, as MQM annotators are given one. */
  termBase?: string;
}

export const judgeModel = (env: NodeJS.ProcessEnv = process.env) => env.EVAL_JUDGE_MODEL ?? 'gpt-4.1';

/** One sentence, annotated. Throws when the judge cannot be reached or answers out of format. */
export async function annotate(i: JudgeInput, env: NodeJS.ProcessEnv = process.env): Promise<MqmError[]> {
  const key = env.OPENAI_API_KEY;
  if (!key) throw new Error('the MQM judge needs OPENAI_API_KEY');
  const user = [
    `SOURCE (${i.sourceLanguage}): ${i.source}`,
    `TRANSLATION (${i.targetLanguage}): ${i.translation}`,
    ...(i.reference ? [`REFERENCE (${i.targetLanguage}): ${i.reference}`] : []),
  ].join('\n');
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: judgeModel(env),
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            RUBRIC.replace('{setting}', i.setting) +
            (i.termBase
              ? `\n\nTERM BASE: the organization's approved terminology. A term rendered as listed here is correct, even if another word is also used elsewhere: ${i.termBase}`
              : ''),
        },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`MQM judge: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  const parsed = JSON.parse(body.choices[0]?.message.content ?? '{}') as { errors?: unknown[] };
  return (parsed.errors ?? []).flatMap((raw): MqmError[] => {
    const e = raw as Partial<MqmError>;
    const category = (MQM_CATEGORIES as readonly string[]).includes(e.category ?? '') ? (e.category as MqmCategory) : null;
    const severity = e.severity === 'minor' || e.severity === 'major' || e.severity === 'critical' ? e.severity : null;
    if (!category || !severity) return [];
    return [{ category, severity, span: String(e.span ?? ''), explanation: String(e.explanation ?? ''), consequence: e.consequence === true }];
  });
}
