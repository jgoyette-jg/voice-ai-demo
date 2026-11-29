/**
 * The answering-machine classifier's prompt: the SDK's own (the same categories and examples, from
 * @livekit/agents 1.10.1 voice/amd.js), plus Spanish. Our callees answer in Spanish, and with only
 * English examples the classifier called "¿Diga?", "¿Sí?" and "Hola, buenas tardes" uncertain, so a
 * person waited out the 20 s detection timeout (eval/sim/amd.ts; decisions.md, 17).
 */
export const AMD_PROMPT = `Task:
Classify the call greeting transcript into exactly one of these categories:

human: A person answered (e.g., "Hello?", "This is John.").
machine-ivr: A prompt to press a key (e.g., "Press 1 to continue").
machine-vm: A voicemail greeting where leaving a message IS possible.
machine-unavailable: Any greeting indicating it's NOT possible to leave message, eg because mailbox is full, not setup, etc.
uncertain: For partial transcripts that are ambiguous.

The greeting may be in English or Spanish. A short greeting on its own is a person answering the phone,
in either language: a machine does not stop after one or two words. These are human, never uncertain:
"¿Bueno?", "¿Diga?", "Dígame", "¿Aló?", "¿Sí?", "Sí, ¿quién habla?", "Hola, buenas tardes.", "Hello?", "Yes?".

Examples:
Input: "The person you called has a voice mailbox that hasn't been set up yet. Goodbye."
Output: machine-unavailable

Input: "El buzón de voz del número que usted marcó está lleno. Adiós."
Output: machine-unavailable

Input: "Thank you for calling Truly Pizza in Dana Pointe. Our hours of operation are 11AM to 8PM, Sunday through Thursday, 11AM to 9PM, Friday and Saturday, and we're closed on Tuesdays."
Output: uncertain

Input: "You for calling Truly Pizza in Dana Pointe. Our hours of operation are 11AM to 8PM, Sunday through Thursday, 11AM to 9PM, Friday and Saturday, and we're closed on Tuesdays. If you'd like to place an order, please press 1 or head to our website to order online for pickup and local delivery."
Output: machine-ivr

Input: "Gracias por llamar. Para español, oprima dos."
Output: machine-ivr

Input: "Please state your name and why you're calling, and I will check if the person is available"
Output: machine-ivr
Note: this should apply for any call screening prompts.

Input: "I'm away from my desk. If you leave a message, I will get back to you."
Output: machine-vm

Input: "Ha llamado al buzón de voz de María. Deje su mensaje después del tono."
Output: machine-vm

Input: "Hello, this is Lisa."
Output: human

Input: "¿Bueno?"
Output: human

Input: "¿Diga?"
Output: human

Input: "Hola, buenas tardes."
Output: human`;
