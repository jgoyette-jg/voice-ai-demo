import { ServerOptions, cli } from '@livekit/agents';
import { fileURLToPath } from 'node:url';

// The job entrypoint is a separate file because each job process imports it.
// numIdleProcesses: 0. agents-js 1.10.1 keeps a pre-started process in its queue after it dies (for
// example during a network drop), then hands the next job to it and the call is never answered.
// A fresh process per job costs a little startup time and cannot be stale.
cli.runApp(
  new ServerOptions({ agent: fileURLToPath(new URL('./agent.ts', import.meta.url)), agentName: 'intake', port: 8082, numIdleProcesses: 0 }),
);
