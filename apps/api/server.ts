import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ClientMessageSchema } from '../../packages/contracts.js';
import type { Model } from '../../packages/model.js';
import type { TaskStore } from '../../packages/store/index.js';
import { Runtime, type RuntimeRole } from '../../packages/runtime/runtime.js';
import { DeviceStreams } from './stream.js';

export async function createServer(options: {
  token: string;
  store: TaskStore;
  model: Model;
  port: number;
  /** in-process (default) or api, which queues steps for worker processes. */
  role?: RuntimeRole;
  extensionIds?: string[];
}) {
  const app = Fastify({ logger: false, bodyLimit: 6 * 1024 * 1024 });
  const clients = new Map<
    string,
    { send(data: string): void; close(code?: number, reason?: string): void; readyState: number }
  >();
  const streams = new DeviceStreams(options.store, (message, error) =>
    console.error(message, error),
  );
  await streams.start();
  const runtime = new Runtime(
    options.store,
    options.model,
    (deviceId, message) => {
      const client = clients.get(deviceId);
      if (!client || client.readyState !== 1) return false;
      client.send(JSON.stringify(message));
      // A task change means new events; PostgreSQL also wakes the stream once they publish.
      if ((message as { type?: string }).type === 'task') streams.wake(deviceId);
      return true;
    },
    { role: options.role ?? 'in-process' },
  );
  await runtime.start();
  const sameToken = (token: string) => {
    const left = createHash('sha256').update(token).digest();
    const right = createHash('sha256').update(options.token).digest();
    return timingSafeEqual(left, right);
  };
  const originAllowed = (origin?: string) =>
    !origin ||
    (origin.startsWith('chrome-extension://') &&
      (!options.extensionIds?.length ||
        options.extensionIds.includes(origin.slice('chrome-extension://'.length))));
  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host;
    if (host !== `127.0.0.1:${options.port}` && host !== `localhost:${options.port}`)
      return reply.code(403).send({ error: 'Invalid local host.' });
    if (
      request.url.startsWith('/api/') &&
      (!originAllowed(request.headers.origin) ||
        !sameToken((request.headers.authorization ?? '').replace(/^Bearer /, '')))
    ) {
      return reply.code(401).send({ error: 'Unauthorized.' });
    }
    reply.header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'no-store');
  });
  app.setErrorHandler((error, _request, reply) => {
    const message = error instanceof Error ? error.message : 'Request failed.';
    reply.code(400).send({ error: message });
  });
  await app.register(websocket, { options: { maxPayload: 3 * 1024 * 1024 } });
  app.get('/health', async () => ({ ok: true, service: 'browser-agent', version: '0.1.0' }));
  app.get('/demo', async (_request, reply) =>
    reply
      .type('text/html')
      .send(
        await readFile(fileURLToPath(new URL('../fixture/index.html', import.meta.url)), 'utf8'),
      ),
  );
  app.get('/demo/next', async (_request, reply) =>
    reply
      .type('text/html')
      .send(
        await readFile(fileURLToPath(new URL('../fixture/index.html', import.meta.url)), 'utf8'),
      ),
  );
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: 5 * 1024 * 1024 },
    (_request, body, done) => done(null, body),
  );
  app.post('/demo/upload', async (request) => ({
    hash: createHash('sha256')
      .update(request.body as Buffer)
      .digest('hex'),
    received: (request.body as Buffer).length,
  }));
  app.post('/demo/submit', async (request) => {
    z.object({
      name: z.string().min(1),
      email: z.email(),
      description: z.string().min(1),
      fileHash: z.string().optional(),
    }).parse(request.body);
    return { receipt: `APP-${randomUUID().slice(0, 8).toUpperCase()}` };
  });
  /** An Idempotency-Key header is the HTTP form of the payload's idempotencyKey. */
  const withKey = (headers: Record<string, unknown>, payload: Record<string, unknown>) => {
    const key = headers['idempotency-key'];
    return typeof key === 'string' ? { ...payload, idempotencyKey: key } : payload;
  };
  app.post('/api/tasks', async (request) =>
    runtime.rpc(
      z.string().parse(request.headers['x-device-id']),
      'create',
      withKey(request.headers, z.record(z.string(), z.unknown()).parse(request.body)),
    ),
  );
  app.get<{ Params: { id: string }; Querystring: { deviceId: string } }>(
    '/api/tasks/:id',
    async (request) => options.store.get(request.params.id, request.query.deviceId),
  );
  app.get<{ Params: { id: string }; Querystring: { deviceId: string; after?: string } }>(
    '/api/tasks/:id/events',
    async (request) =>
      options.store.events(
        request.params.id,
        request.query.deviceId,
        Number(request.query.after ?? 0),
      ),
  );
  app.post<{ Params: { id: string; method: string } }>(
    '/api/tasks/:id/:method',
    async (request) => {
      if (!['message', 'control', 'authorize', 'result'].includes(request.params.method))
        throw new Error('Unknown method.');
      const payload = z.record(z.string(), z.unknown()).parse(request.body);
      return runtime.rpc(
        z.string().parse(request.headers['x-device-id']),
        request.params.method,
        withKey(request.headers, { ...payload, taskId: request.params.id }),
      );
    },
  );
  app.get('/device', { websocket: true }, (socket, request) => {
    if (!originAllowed(request.headers.origin)) {
      socket.close(1008, 'Origin rejected');
      return;
    }
    let deviceId = '';
    let queue = Promise.resolve();
    const timer = setTimeout(() => {
      if (!deviceId) socket.close(1008, 'Authentication required');
    }, 5000);
    timer.unref();
    socket.on('message', (raw: { toString(): string }) => {
      queue = queue
        .then(async () => {
          let rpcId: string | undefined;
          try {
            const input = ClientMessageSchema.parse(JSON.parse(raw.toString()));
            if (!deviceId) {
              if (input.type !== 'auth' || !sameToken(input.token)) {
                socket.close(1008, 'Authentication failed');
                return;
              }
              deviceId = input.deviceId;
              clearTimeout(timer);
              const old = clients.get(deviceId);
              clients.set(deviceId, socket);
              old?.close(1000, 'Replaced by a new connection');
              const cursor = await streams.attach(deviceId, socket, input.cursor);
              socket.send(JSON.stringify({ type: 'ready', cursor }));
              streams.wake(deviceId);
              return;
            }
            if (input.type !== 'rpc') throw new Error('Already authenticated.');
            rpcId = input.id;
            const task = await runtime.rpc(deviceId, input.method, input.payload);
            socket.send(JSON.stringify({ type: 'rpc', id: input.id, task }));
          } catch (error) {
            socket.send(
              JSON.stringify({
                type: 'error',
                id: rpcId,
                error: error instanceof Error ? error.message : 'Request failed.',
              }),
            );
          }
        })
        .catch(() => socket.close(1011, 'Connection error'));
    });
    socket.on('close', () => {
      clearTimeout(timer);
      if (deviceId) streams.detach(deviceId, socket);
      if (deviceId && clients.get(deviceId) === socket) {
        clients.delete(deviceId);
        void runtime.disconnect(deviceId).catch((error) => app.log.error(error));
      }
    });
  });
  // Idempotency keys are kept for a day: long enough for any client retry.
  const prune = setInterval(
    () => {
      void options.store
        .pruneIdempotency(Date.now() - 24 * 60 * 60 * 1000)
        .catch((error) => console.error('Pruning idempotency keys failed:', error));
    },
    60 * 60 * 1000,
  );
  prune.unref();
  app.addHook('onClose', async () => {
    clearInterval(prune);
    await streams.stop();
    await runtime.shutdown();
    for (const client of clients.values()) client.close(1001, 'Server stopping');
    clients.clear();
  });
  return { app, runtime };
}
