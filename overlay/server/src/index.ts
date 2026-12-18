import { createAgentServer } from './app.ts';

const PORT = Number(process.env.PORT ?? 8787);

// Local-only for the MVP: listen on loopback and accept only extension pages.
const wss = createAgentServer({ port: PORT, allowAnyOrigin: process.env.ALLOW_ANY_ORIGIN === '1' });

wss.on('listening', () => console.log(`Browser Agent server on ws://localhost:${PORT}`));
