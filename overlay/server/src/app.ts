import { WebSocketServer } from 'ws';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.ts';
import { Session, type ModelGateway } from './session.ts';

/** Production socket wiring with an injectable model for local transport tests. */
export function createAgentServer(options: { port: number; model?: ModelGateway; allowAnyOrigin?: boolean }) {
  const server = new WebSocketServer({
    host: '127.0.0.1', port: options.port,
    verifyClient: ({ origin }: { origin?: string }) =>
      !origin || origin.startsWith('chrome-extension://') || options.allowAnyOrigin === true,
  });
  server.on('connection', socket => {
    const session = new Session((message: ServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
    }, options.model);
    socket.on('message', data => {
      try { session.handle(JSON.parse(String(data)) as ClientMessage); }
      catch { socket.send(JSON.stringify({ type: 'error', message: 'Invalid client message.' } satisfies ServerMessage)); }
    });
    socket.on('close', () => session.close());
  });
  return server;
}
