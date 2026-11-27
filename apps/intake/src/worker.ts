import { ServerOptions, cli } from '@livekit/agents';
import { fileURLToPath } from 'node:url';

// The job entrypoint is a separate file because each job process imports it.
// Runs under scripts/supervise.ts, which restarts it when its pre-started job processes have died.
cli.runApp(
  new ServerOptions({ agent: fileURLToPath(new URL('./agent.ts', import.meta.url)), agentName: 'intake', port: 8082 }),
);
