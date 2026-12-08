import { createServer } from 'node:http';
import { DurableObject } from 'cloudflare:workers';
import { handleAsNodeRequest } from 'cloudflare:node';
import backend from './server.js';
import lexiconModule from './services/lexicon.js';

const { createApp } = backend;

export class GameCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.allowedOrigins = env.ALLOWED_ORIGINS || '';
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.ctx.storage.get('game-state');
      const sql = this.ctx.storage.sql;
      sql.exec('CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, message TEXT NOT NULL, createdAt TEXT NOT NULL)');
      const messageStore = {
        count: () => sql.exec('SELECT COUNT(*) AS count FROM messages').one().count,
        add: ({ id, message, createdAt }) => sql.exec('INSERT INTO messages (id, message, createdAt) VALUES (?, ?, ?)', id, message, createdAt),
        list: () => sql.exec('SELECT id, message, createdAt FROM messages ORDER BY rowid').toArray(),
        delete: messageId => sql.exec('DELETE FROM messages WHERE id = ? RETURNING id', messageId).toArray().length > 0,
      };
      this.app = createApp({
        state,
        messageStore,
        lexicon: env.LEXICON ? lexiconModule.createLexicon(env.LEXICON) : null,
        allowedOrigins: env.ALLOWED_ORIGINS || '',
        environment: env.ENVIRONMENT || 'production',
        messageAdminToken: env.MESSAGE_ADMIN_TOKEN,
      });
      this.server = createServer(this.app);
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(0, resolve);
      });
      this.port = this.server.address().port;
    });
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    if (url.pathname === '/live') return this.acceptLive(request, url);
    const response = await handleAsNodeRequest(this.port, request);
    await this.persist();
    const lobbyPath = url.pathname.match(/^\/lobby\/([^/]+)/);
    if (response.ok && lobbyPath) {
      await this.broadcastLobby(lobbyPath[1]);
      await this.persist();
    }
    return response;
  }

  async alarm() {
    await this.ready;
    this.app.locals.store.sweep();
    const rooms = this.app.locals.store.exportState().rooms.map(([, room]) => room);
    for (const room of rooms) {
      if (room.phase === 'tie-break' && room.players[0]) this.app.locals.store.snapshot(room, room.players[0]);
    }
    await this.persist();
    for (const room of rooms) await this.broadcastLobby(room.code);
    await this.persist();
  }

  async acceptLive(request, url) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required.', { status: 426 });
    }
    if (!this.isAllowedOrigin(request.headers.get('Origin'))) {
      return new Response('Origin not allowed.', { status: 403 });
    }
    const protocols = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(value => value.trim());
    const auth = protocols.find(value => value.startsWith('token.'))?.slice('token.'.length);
    if (!protocols.includes('inglisc-live') || !auth) return new Response('Authentication required.', { status: 401 });

    let room;
    let player;
    try {
      room = this.app.locals.store.get(url.searchParams.get('code'));
      player = this.app.locals.store.authenticate(room, `Bearer ${auth}`);
    } catch (error) {
      if (error.status) return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
      throw error;
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ code: room.code, playerId: player.id });
    server.send(JSON.stringify({ type: 'snapshot', snapshot: this.app.locals.store.snapshot(room, player) }));
    await this.persist();
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { 'Sec-WebSocket-Protocol': 'inglisc-live' },
    });
  }

  isAllowedOrigin(origin) {
    const allowedOrigins = this.allowedOrigins.split(',').map(value => value.trim()).filter(Boolean);
    if (!origin || !allowedOrigins.length) return true;
    return allowedOrigins.some(allowedOrigin => {
      if (!allowedOrigin.includes('*')) return allowedOrigin === origin;
      const pattern = allowedOrigin
        .split('*')
        .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^.]+');
      return new RegExp(`^${pattern}$`).test(origin);
    });
  }

  async broadcastLobby(code) {
    const store = this.app.locals.store;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        const attachment = socket.deserializeAttachment();
        if (attachment?.code !== code) continue;
        const room = store.get(code);
        const player = room.players.find(candidate => candidate.id === attachment.playerId);
        if (!player) {
          socket.close(4001, 'Player session ended.');
          continue;
        }
        socket.send(JSON.stringify({ type: 'snapshot', snapshot: store.snapshot(room, player) }));
      } catch {
        socket.close(1011, 'Unable to refresh game state.');
      }
    }
  }

  async webSocketMessage(socket, message) {
    if (message === 'ping') socket.send('pong');
  }

  async webSocketClose(socket, code, reason) {
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      socket.close(code, reason);
    } else {
      socket.close();
    }
  }

  async persist() {
    const state = this.app.locals.store.exportState();
    await this.ctx.storage.put('game-state', state);
    if (state.rooms.length) {
      await this.ctx.storage.setAlarm(Date.now() + 60 * 1000);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }
}

export default {
  fetch(request, env) {
    const id = env.GAME_COORDINATOR.idFromName('global');
    return env.GAME_COORDINATOR.get(id).fetch(request);
  },
};