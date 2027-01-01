/**
 * Server entrypoint. One process serves:
 *   - WebSocket sync at /ws
 *   - Snapshot URLs at /snapshot/:id (redirects into the client app)
 *   - Static files from client/dist in production, or proxies nothing in dev
 *     (the Vite dev server handles the client; this process is WS-only there).
 */

import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import type { ClientMessage, ServerMessage } from '@collab/shared';
import { FileStore } from './store.js';
import { RoomManager } from './rooms.js';

const PORT = Number(process.env.PORT ?? 8080);
const SERVE_CLIENT = process.env.SERVE_CLIENT === '1';
const CLIENT_DIST = resolve(import.meta.dirname, '../../client/dist');
const DATA_DIR = resolve(import.meta.dirname, '../../data');

// Create data directories on startup.
await mkdir(join(DATA_DIR, 'rooms'), { recursive: true });
await mkdir(join(DATA_DIR, 'snapshots'), { recursive: true });

const store = new FileStore(DATA_DIR);
const manager = new RoomManager(store);

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);

  // Snapshot share links: /snapshot/<id> -> hand off to the client app, which
  // loads the snapshot over WS once it has a room. Keeping this a redirect
  // (rather than server-rendering) means one code path for "open a shared link".
  // The route is '/snapshot' (not '/s') so it never collides with client source
  // paths like '/src/...' when proxied through Vite in dev.
  if (url.pathname.startsWith('/snapshot/')) {
    const snapshotId = url.pathname.slice('/snapshot/'.length);
    res.writeHead(302, { Location: `/?snapshot=${encodeURIComponent(snapshotId)}` });
    res.end();
    return;
  }

  if (SERVE_CLIENT) {
    const filePath = join(CLIENT_DIST, url.pathname === '/' ? 'index.html' : url.pathname);
    try {
      const data = await readFile(filePath);
      const types: Record<string, string> = {
        '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
        '.svg': 'image/svg+xml', '.png': 'image/png', '.wav': 'audio/wav',
      };
      res.writeHead(200, { 'Content-Type': types[extname(filePath)] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      // SPA fallback
      const index = await readFile(join(CLIENT_DIST, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(index);
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found. Run the Vite dev server for the client, or set SERVE_CLIENT=1.');
});

const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

wss.on('connection', (socket: WebSocket) => {
  const connId = `conn_${Math.random().toString(36).slice(2, 10)}`;
  let joinedRoom: string | null = null;

  const conn = {
    id: connId,
    send(msg: ServerMessage) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(msg));
      }
    },
  };
  manager.registerConn(conn);

  socket.on('message', async (raw) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(String(raw)) as ClientMessage;
    } catch {
      conn.send({ type: 'error', payload: { code: 'bad_json', message: 'Invalid JSON' } });
      return;
    }

    if (msg.type === 'join') {
      try {
        const presence = await manager.join(conn, msg.payload.roomId, msg.payload.user, msg.payload.password);
        if (presence) joinedRoom = msg.payload.roomId;
      } catch (error) {
        console.error('[collab-server] failed to join room', error);
        conn.send({ type: 'error', payload: { code: 'join_failed', message: 'Unable to open room' } });
      }
      return;
    }

    if (!joinedRoom) {
      conn.send({ type: 'error', payload: { code: 'not_joined', message: 'Send a join message first' } });
      return;
    }

    try {
      await manager.handle(conn, msg);
    } catch (error) {
      console.error('[collab-server] failed to handle message', error);
      conn.send({ type: 'error', payload: { code: 'server_error', message: 'Unable to apply action' } });
    }
  });

  socket.on('close', () => {
    manager.leave(connId);
    manager.unregisterConn(connId);
  });
});

httpServer.listen(PORT, () => {
  console.log(`[collab-server] listening on http://localhost:${PORT} (ws at /ws)`);
  if (!SERVE_CLIENT) {
    console.log('[collab-server] client dev server expected on http://localhost:5173');
  }
});