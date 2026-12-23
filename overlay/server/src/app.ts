import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocketServer } from 'ws';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.ts';
import { Session, type ModelGateway } from './session.ts';

export const PROTOCOL = 'browser-agent.v1';
const AUTH_PREFIX = 'auth.';
export const MIN_TOKEN_LENGTH = 32;

// Browsers cannot set headers on a WebSocket, so the token rides in the subprotocol list
// (kept out of URLs and access logs): new WebSocket(url, ['browser-agent.v1', 'auth.<token>']).
function hasToken(req: IncomingMessage, token: string) {
  const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim());
  const sent = offered.find(p => p.startsWith(AUTH_PREFIX))?.slice(AUTH_PREFIX.length);
  if (!sent) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(sent), digest(token));
}

/** Production socket wiring with an injectable model for local transport tests. */
// Largest client message: a spoken utterance as base64 WAV; attachments send only metadata.
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export function createAgentServer(options: { port: number; host?: string; token?: string; model?: ModelGateway; allowAnyOrigin?: boolean; origins?: string[]; maxConnections?: number }) {
  const maxConnections = options.maxConnections ?? 20;
  const host = options.host ?? '127.0.0.1';
  if (options.token !== undefined && options.token.length < MIN_TOKEN_LENGTH)
    throw new Error(`AGENT_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters.`);
  if (!options.token && !['127.0.0.1', '::1', 'localhost'].includes(host))
    throw new Error(`Refusing to listen on ${host} without AGENT_TOKEN: anyone who can reach it could use your AI credentials.`);
  const server = new WebSocketServer({
    host, port: options.port, maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: ({ origin, req }: { origin?: string; req: IncomingMessage }) =>
      (!origin || origin.startsWith('chrome-extension://') || options.allowAnyOrigin === true || options.origins?.includes(origin) === true)
      && (!options.token || hasToken(req, options.token)),
    // Echo only the public protocol name, never the auth entry.
    handleProtocols: protocols => protocols.has(PROTOCOL) ? PROTOCOL : false,
  });
  server.on('connection', socket => {
    // Each connection can run paid AI calls; cap how many run at once.
    if (server.clients.size > maxConnections) { socket.close(1013, 'Server busy'); return; }
    const session = new Session((message: ServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
    }, options.model);
    socket.on('message', data => {
      try { session.handle(JSON.parse(String(data)) as ClientMessage); }
      catch { socket.send(JSON.stringify({ type: 'error', message: 'Invalid client message.' } satisfies ServerMessage)); }
    });
    socket.on('close', () => session.close());
    // ws closes the socket itself (e.g. 1009 for an oversized message); an unhandled 'error' would kill the process.
    socket.on('error', () => {});
  });
  return server;
}
