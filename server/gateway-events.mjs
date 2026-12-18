import { acceptsOrigin } from './browser-origin.mjs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket, { WebSocketServer } from 'ws';

export const EVENT_TYPES = Object.freeze([
  'chat.started',
  'chat.delta',
  'chat.completed',
  'chat.failed',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'job.queued',
  'job.running',
  'job.progress',
  'job.completed',
  'job.failed',
  'job.cancelled',
  'asset.created',
  'canvas.updated',
  'provider.changed',
  'gateway.heartbeat',
  'gateway.ready'
]);

export function eventEnvelope(type, fields = {}) {
  return {
    type,
    event_id: randomUUID(),
    timestamp: new Date().toISOString(),
    workspace_id: fields.workspace_id ?? null,
    conversation_id: fields.conversation_id ?? null,
    job_id: fields.job_id ?? null,
    asset_id: fields.asset_id ?? null,
    provider: fields.provider ?? null,
    data: fields.data ?? {}
  };
}

export class GatewayEventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
  }

  publish(type, fields = {}) {
    const envelope = eventEnvelope(type, fields);
    this.emit(type, envelope);
    this.emit('*', envelope);
    return envelope;
  }
}

export class GatewayWebSocketHub {
  constructor({ server, bus, path = '/api/ws' }) {
    this.server = server;
    this.bus = bus;
    this.path = path;
    this.wss = null;
    this.clients = new Set();
    this.busListener = null;
    this.heartbeat = null;
  }

  attach() {
    if (this.wss) return this;
    this.wss = new WebSocketServer({ noServer: true });

    this.server.on('upgrade', (req, socket, head) => {
      if (!acceptsOrigin(req.headers)) return socket.destroy();
      let pathname;
      try {
        pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== this.path) return;

      this.wss.handleUpgrade(req, socket, head, ws => {
        let workspaceId = null;
        let conversationId = null;
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          workspaceId = url.searchParams.get('workspace_id');
          conversationId = url.searchParams.get('conversation_id');
        } catch (_) {}

        const client = {
          ws,
          workspaceId,
          conversationId,
          isAlive: true,
          subscriptions: []
        };
        this.clients.add(client);
        ws.on('pong', () => { client.isAlive = true; });

        ws.on('message', raw => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'subscribe') {
              if (msg.workspace_id !== undefined) client.workspaceId = msg.workspace_id || null;
              if (msg.conversation_id !== undefined) client.conversationId = msg.conversation_id || null;
              client.subscriptions.push({
                workspace_id: client.workspaceId,
                conversation_id: client.conversationId,
                at: new Date().toISOString()
              });
              ws.send(JSON.stringify({
                type: 'gateway.subscribed',
                event_id: randomUUID(),
                timestamp: new Date().toISOString(),
                workspace_id: client.workspaceId,
                conversation_id: client.conversationId,
                data: { ok: true }
              }));
            } else if (msg.type === 'ping') {
              ws.send(JSON.stringify({
                type: 'gateway.pong',
                event_id: randomUUID(),
                timestamp: new Date().toISOString(),
                workspace_id: client.workspaceId,
                conversation_id: client.conversationId,
                data: { at: msg.data?.at || null }
              }));
            }
          } catch (_) {}
        });

        ws.on('close', () => this.clients.delete(client));
        ws.on('error', () => this.clients.delete(client));
      });
    });

    this.busListener = envelope => {
      const payload = JSON.stringify(envelope);
      for (const client of this.clients) {
        if (client.ws.readyState !== WebSocket.OPEN) continue;
        if (client.workspaceId && envelope.workspace_id && client.workspaceId !== envelope.workspace_id) continue;
        if (client.conversationId && envelope.conversation_id && client.conversationId !== envelope.conversation_id) continue;
        client.ws.send(payload);
      }
    };
    this.bus.on('*', this.busListener);

    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        if (!client.isAlive) {
          client.ws.terminate();
          this.clients.delete(client);
          continue;
        }
        client.isAlive = false;
        try { client.ws.ping(); } catch (_) {}
      }
    }, 30000);
    this.heartbeat.unref?.();

    return this;
  }

  close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.busListener) this.bus.removeListener('*', this.busListener);
    for (const client of this.clients) {
      try { client.ws.close(1001, 'gateway shutdown'); } catch (_) {}
    }
    this.clients.clear();
    if (this.wss) {
      try { this.wss.close(); } catch (_) {}
      this.wss = null;
    }
  }
}
