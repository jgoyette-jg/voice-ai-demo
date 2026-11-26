/**
 * Creates the LiveKit side of telephony. Safe to re-run: anything that already exists by name is
 * left alone. Uses the SDK rather than `lk` flags so the SIP password is never a process argument.
 */
import { RoomAgentDispatch, RoomConfiguration, SIPTransport } from '@livekit/protocol';

/** Every inbound call is answered by the intake. The API sends interpreters. */
const AGENT = 'intake';
import { SipClient } from 'livekit-server-sdk';

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const NAME = 'voice-desk';
const number = env('PHONE_NUMBER');
const sip = new SipClient(env('LIVEKIT_URL').replace(/^ws/, 'http'), env('LIVEKIT_API_KEY'), env('LIVEKIT_API_SECRET'));

const inbound =
  (await sip.listSipInboundTrunk()).find((t) => t.name === NAME) ?? (await sip.createSipInboundTrunk(NAME, [number]));

const outbound =
  (await sip.listSipOutboundTrunk()).find((t) => t.name === NAME) ??
  (await sip.createSipOutboundTrunk(NAME, env('SIP_TRUNK_HOSTNAME'), [number], {
    transport: SIPTransport.SIP_TRANSPORT_TCP,
    authUsername: env('SIP_AUTH_USERNAME'),
    authPassword: env('SIP_AUTH_PASSWORD'),
  }));

// A callee rule names rooms after our own number plus a random suffix. An individual rule would
// name them after the caller, and room names reach logs that PII redaction does not cover.
let rule =
  (await sip.listSipDispatchRule()).find((r) => r.name === NAME) ??
  (await sip.createSipDispatchRule(
    { type: 'callee', roomPrefix: 'call-', randomize: true },
    {
      name: NAME,
      trunkIds: [inbound.sipTrunkId],
      hidePhoneNumber: true,
      roomConfig: new RoomConfiguration({ agents: [new RoomAgentDispatch({ agentName: AGENT })] }),
    },
  ));

// An existing rule that dispatches some other agent is updated in place.
if (rule.roomConfig?.agents.map((a) => a.agentName).join() !== AGENT) {
  rule.roomConfig = new RoomConfiguration({ agents: [new RoomAgentDispatch({ agentName: AGENT })] });
  await sip.updateSipDispatchRule(rule.sipDispatchRuleId, rule);
  console.log(`dispatch rule now sends ${AGENT}`);
}

console.log(`inbound   ${inbound.sipTrunkId}  numbers=${inbound.numbers.join()}`);
console.log(`outbound  ${outbound.sipTrunkId}  numbers=${outbound.numbers.join()}`);
console.log(
  `dispatch  ${rule.sipDispatchRuleId}  trunks=${rule.trunkIds.join()} hidden=${rule.hidePhoneNumber} rule=${rule.rule?.rule.case} agents=${rule.roomConfig?.agents.map((a) => a.agentName).join()}`,
);
