import { createAgentServer } from './app.ts';

const PORT = Number(process.env.PORT ?? 8787);

// Loopback by default. HOST may be widened (e.g. 0.0.0.0 in a container) only with AGENT_TOKEN set.
const wss = createAgentServer({
  port: PORT, host: process.env.HOST || undefined, token: process.env.AGENT_TOKEN || undefined,
  allowAnyOrigin: process.env.ALLOW_ANY_ORIGIN === '1',
  // Web pages allowed to load the in-page agent (extension/embed), e.g. http://localhost:3000.
  origins: process.env.ALLOWED_ORIGINS?.split(',').map(o => o.trim()).filter(Boolean),
});

wss.on('listening', () => console.log(`Browser Agent server on ws://localhost:${PORT}`));
// As PID 1 in a container, Node ignores SIGTERM unless handled; exit at once so stops are not delayed.
process.on('SIGTERM', () => process.exit(0));
