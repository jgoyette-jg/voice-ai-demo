/**
 * Before a real demo: development switches off, credentials present, services up. Never prints a value.
 *   tsx --env-file=.env scripts/preflight.ts
 */
const env = process.env;
let problems = 0;
const ok = (what: string) => console.log(`  ok    ${what}`);
const warn = (what: string, fix: string) => {
  problems++;
  console.log(`  WARN  ${what}\n        ${fix}`);
};
const on = (name: string) => !!env[name] && env[name] !== '0' && env[name] !== 'false';

console.log('Development switches (off for a real demo):');
const DEV: Array<[string, string]> = [
  ['SIM_DIAL', 'fictional 555-01xx numbers would be "answered" by a simulation instead of ringing'],
  ['FAULT_INJECTION', 'interpreters publish their process id so a test can kill one'],
  ['DEBUG_TRANSCRIPTS', 'the intake logs what callers say; real calls carry health details'],
  ['INTERPRETER_TEST', 'the interpreter plays test tones instead of interpreting'],
];
for (const [name, why] of DEV) on(name) ? warn(`${name} is on: ${why}`, `set ${name}="0" in .env and restart pnpm dev`) : ok(`${name} off`);
if (env.INTERPRETER_KRISP === '0') warn('INTERPRETER_KRISP=0: noise isolation is off on the phone leg', 'remove it from .env');
if (env.INTERPRETER_ENGINE === 's2s') warn('INTERPRETER_ENGINE=s2s: every call uses speech-to-speech, which cannot check doses first', 'remove it unless that is the point of the demo');

console.log('\nCredentials and numbers (presence only):');
for (const name of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'INTERNAL_TOKEN', 'PHONE_NUMBER', 'SIP_OUTBOUND_TRUNK_ID', 'DATABASE_URL', 'REDIS_URL'])
  env[name] ? ok(`${name} set`) : warn(`${name} missing`, 'see .env.example');
env.DIAL_ALLOWLIST ? ok(`DIAL_ALLOWLIST has ${env.DIAL_ALLOWLIST.split(',').filter((s) => s.trim()).length} number(s)`) : warn('DIAL_ALLOWLIST is empty: outbound calls can only ring our own number', 'add your test phone(s), comma-separated, to .env');
env.SECRETS_KEY ? ok('SECRETS_KEY set (webhook tools can use stored secrets)') : warn('SECRETS_KEY missing: stored secrets cannot be read, so webhook tools fail', 'set it in .env (openssl rand -base64 32); keep the same key, or stored secrets become unreadable');
env.OPENAI_API_KEY ? ok('OPENAI_API_KEY set (speech-to-speech comparison available)') : ok('OPENAI_API_KEY not set (only needed for the speech-to-speech engine)');

console.log('\nServices:');
try {
  const r = await fetch(`${env.API_URL ?? 'http://127.0.0.1:8787'}/api/health`, { signal: AbortSignal.timeout(2000) });
  r.ok ? ok('desk API answering (pnpm dev is running)') : warn(`desk API answered ${r.status}`, 'check the pnpm dev output');
} catch {
  warn('desk API not answering', 'start Docker Desktop, then pnpm db:up, pnpm otel:up and pnpm dev');
}
try {
  const r = await fetch('http://127.0.0.1:5173', { signal: AbortSignal.timeout(2000) });
  r.ok ? ok('operator screen at http://127.0.0.1:5173') : warn(`operator screen answered ${r.status}`, 'check the pnpm dev output');
} catch {
  warn('operator screen not answering', 'pnpm dev starts it');
}

// One tiny request per LLM: an account out of credits makes every request fail, and a live call goes silent.
// Tell the desk what the probes saw, so the operator screen shows it (or stops showing it).
const tell = (status: 'ok' | 'credits_exhausted', detail?: string) =>
  fetch(`${env.API_URL ?? 'http://127.0.0.1:8787'}/internal/inference`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': env.INTERNAL_TOKEN ?? '' },
    body: JSON.stringify({ status, source: 'preflight', ...(detail ? { detail: detail.slice(0, 120) } : {}) }),
    signal: AbortSignal.timeout(2000),
  }).catch(() => undefined);
try {
  const { inference, initializeLogger, llm } = await import('@livekit/agents');
  const models = await import('../apps/interpreter/src/models.ts');
  // Out of money, not merely rate-limited: the same test the workers use (inference.ts).
  const { isCreditsRefusal } = await import('../apps/interpreter/src/inference.ts');
  initializeLogger({ pretty: false, level: 'fatal' });
  /** Asks one model for a word: whether it answered, or what refused it. */
  const probe = async (model: InstanceType<typeof llm.LLM>) => {
    let refusal = '';
    model.on('error', (e: unknown) => (refusal = String((e as { error?: unknown }).error ?? e)));
    const ctx = new llm.ChatContext();
    ctx.addMessage({ role: 'user', content: 'Reply with the word ok.' });
    let out = '';
    try {
      for await (const chunk of model.chat({ chatCtx: ctx })) out += chunk.delta?.content ?? '';
    } catch (err) {
      refusal ||= err instanceof Error ? err.message : String(err);
    }
    return { answered: !!out.trim(), refusal };
  };

  console.log(`\nModels (${models.describeModels()}):`);
  if (models.modelSource() === 'inference') {
    const r = await probe(new inference.LLM({ model: 'google/gemma-4-31b-it' }));
    if (r.answered) {
      ok('the LLM answers (LiveKit Inference)');
      await tell('ok');
    } else if (isCreditsRefusal(r.refusal)) {
      warn('Inference credits are used up: every model request is refused, so calls would go silent', 'upgrade the LiveKit plan, wait for the monthly reset, or switch to MODELS=direct with provider keys');
      await tell('credits_exhausted', r.refusal);
    } else warn(`the LLM gave no answer (${r.refusal.slice(0, 120) || 'no error reported'})`, 'check LIVEKIT_* credentials and the LiveKit dashboard');
  } else {
    // Speech and voices are checked for keys only here: a probe needs audio and costs a little.
    env.DEEPGRAM_API_KEY ? ok('DEEPGRAM_API_KEY set (speech-to-text)') : warn('DEEPGRAM_API_KEY missing: no speech-to-text, so no call can be handled', 'add it to .env');
    if (env.INWORLD_API_KEY) ok('INWORLD_API_KEY set (voices)');
    else if (env.OPENAI_API_KEY) warn('INWORLD_API_KEY missing: voices fall back to OpenAI', 'add it to .env');
    else warn('no voice provider: INWORLD_API_KEY and OPENAI_API_KEY both missing', 'add one to .env');
    const order = models.llmOrder();
    if (!order.length) warn('no LLM provider: GOOGLE_API_KEY, CEREBRAS_API_KEY and OPENAI_API_KEY all missing', 'add one to .env');
    let answered = 0;
    let lastRefusal = '';
    for (const p of order) {
      const r = await probe(models.llmFor(p));
      if (r.answered) {
        answered++;
        ok(`${p} LLM answers`);
      } else {
        lastRefusal = r.refusal;
        warn(`${p} LLM gave no answer (${r.refusal.slice(0, 160) || 'no error reported'})`, isCreditsRefusal(r.refusal) ? `${p} is out of credits or quota: add billing there, or drop it from LLM_ORDER` : `check the ${p} key`);
      }
    }
    if (answered) await tell('ok');
    else if (order.length && isCreditsRefusal(lastRefusal)) await tell('credits_exhausted', lastRefusal);
  }
} catch (err) {
  warn(`could not check the models (${err instanceof Error ? err.message : String(err)})`, 'check the network and the keys in .env');
}

console.log(problems ? `\n${problems} thing(s) to fix before a real demo.` : '\nReady for a real demo.');
process.exit(problems ? 1 : 0);
