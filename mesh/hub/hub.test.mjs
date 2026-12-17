import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isValidChannelId,
  openDb,
  slugifyChannelId,
} from './db.mjs';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { createHub, HUB_VERSION, parseCliArgs, runInit } from './server.mjs';
import { attachWebSocketServer, computeAcceptKey, isValidCloseCode, OPCODE } from './ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAFA_HUB_BIN = path.resolve(__dirname, '..', 'bin', 'safa-hub');

// --- Raw RFC 6455 test client helper ---

function encodeClientFrame(opcode, payload = Buffer.alloc(0), { fin = true, masked = true, declaredLen = null } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = declaredLen !== null ? declaredLen : data.length;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = b0;
    header[1] = maskBit | len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = b0;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = b0;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!masked) {
    return Buffer.concat([header, data]);
  }

  const maskKey = crypto.randomBytes(4);
  const maskedPayload = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) {
    maskedPayload[i] = data[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, maskedPayload]);
}

function connectRawWs({
  port,
  host = '127.0.0.1',
  pathAndQuery = '/ws',
  headers = {},
  version = '13',
  pipelined = null,
}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const secKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeAcceptKey(secKey);

    let handshakeDone = false;
    let rawBuf = Buffer.alloc(0);
    const frameQueue = [];
    const waiters = [];
    let closed = false;

    function pushFrame(frame) {
      if (waiters.length > 0) {
        const w = waiters.shift();
        clearTimeout(w.timer);
        w.resolve(frame);
      } else {
        frameQueue.push(frame);
      }
    }

    function parseServerFrames() {
      let offset = 0;
      while (rawBuf.length - offset >= 2) {
        const b0 = rawBuf[offset];
        const b1 = rawBuf[offset + 1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let headerLen = 2;

        if (payloadLen === 126) {
          if (rawBuf.length - offset < 4) break;
          payloadLen = rawBuf.readUInt16BE(offset + 2);
          headerLen = 4;
        } else if (payloadLen === 127) {
          if (rawBuf.length - offset < 10) break;
          payloadLen = Number(rawBuf.readBigUInt64BE(offset + 2));
          headerLen = 10;
        }

        const total = headerLen + (masked ? 4 : 0) + payloadLen;
        if (rawBuf.length - offset < total) break;

        const payload = Buffer.from(
          rawBuf.subarray(offset + headerLen + (masked ? 4 : 0), offset + total)
        );
        offset += total;
        pushFrame({ fin, opcode, masked, payload });
      }
      if (offset > 0) {
        rawBuf = offset >= rawBuf.length ? Buffer.alloc(0) : Buffer.from(rawBuf.subarray(offset));
      }
    }

    const client = {
      socket,
      sendFrame(opcode, payload, opts) {
        socket.write(encodeClientFrame(opcode, payload, opts));
      },
      sendJson(obj) {
        socket.write(encodeClientFrame(OPCODE.TEXT, JSON.stringify(obj)));
      },
      nextFrame(timeoutMs = 3000) {
        if (frameQueue.length > 0) {
          return Promise.resolve(frameQueue.shift());
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            rej(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
          }, timeoutMs);
          const entry = { resolve: res, reject: rej, timer };
          waiters.push(entry);
        });
      },
      async nextJson(timeoutMs = 3000) {
        const frame = await client.nextFrame(timeoutMs);
        assert.equal(frame.opcode, OPCODE.TEXT);
        return JSON.parse(frame.payload.toString('utf8'));
      },
      async waitForEvent(predicate, timeoutMs = 3000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const msg = await client.nextJson(Math.max(50, deadline - Date.now()));
          if (predicate(msg)) return msg;
        }
        throw new Error('Timed out waiting for matching WS event');
      },
      close() {
        if (!closed) {
          closed = true;
          try {
            socket.destroy();
          } catch {
            // ignore
          }
        }
      },
    };

    socket.on('connect', () => {
      const reqLines = [
        `GET ${pathAndQuery} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${secKey}`,
        ...(version !== null ? [`Sec-WebSocket-Version: ${version}`] : []),
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      const reqBuf = Buffer.from(reqLines.join('\r\n'), 'utf8');
      socket.write(pipelined ? Buffer.concat([reqBuf, pipelined]) : reqBuf);
    });

    socket.on('data', (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!handshakeDone) {
        const idx = rawBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headerText = rawBuf.subarray(0, idx).toString('utf8');
        const rest = rawBuf.subarray(idx + 4);
        rawBuf = Buffer.from(rest);
        handshakeDone = true;

        const lines = headerText.split('\r\n');
        const statusLine = lines[0] || '';
        const statusMatch = statusLine.match(/^HTTP\/1\.1\s+(\d+)/);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        const resHeaders = {};
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(':');
          if (colon > 0) {
            resHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
          }
        }

        if (statusCode === 101) {
          assert.equal(resHeaders['sec-websocket-accept'], expectedAccept);
          parseServerFrames();
          resolve({ statusCode, headers: resHeaders, client });
        } else {
          // Wait briefly or resolve immediately with rejected HTTP status
          resolve({ statusCode, headers: resHeaders, body: rawBuf.toString('utf8'), client });
          socket.destroy();
        }
        return;
      }

      parseServerFrames();
    });

    socket.on('close', () => {
      closed = true;
      while (waiters.length > 0) {
        const w = waiters.shift();
        clearTimeout(w.timer);
        w.reject(new Error('Socket closed before frame arrived'));
      }
    });

    socket.on('error', (err) => {
      if (!handshakeDone) reject(err);
    });
  });
}

// --- 1. Pure DB Unit Tests ---

describe('db.mjs unit tests', () => {
  it('validates channel slugs and derives clean slugs from titles', () => {
    assert.equal(isValidChannelId('auth-refactor'), true);
    assert.equal(isValidChannelId('sprint_14'), true);
    assert.equal(isValidChannelId('a'), true);
    assert.equal(isValidChannelId('Auth-Refactor'), false);
    assert.equal(isValidChannelId('-leading-dash'), false);
    assert.equal(isValidChannelId('has space'), false);
    assert.equal(isValidChannelId(''), false);
    assert.equal(isValidChannelId('a'.repeat(49)), false);

    assert.equal(slugifyChannelId('Auth Refactor! #14'), 'auth-refactor-14');
    assert.match(slugifyChannelId('!!!'), /^ch-[0-9a-f]{8}$/);
  });

  it('handles channel CRUD, archive filtering, and cascade deletion', () => {
    const db = openDb(':memory:');
    try {
      const ch = db.createChannel({
        id: 'auth-refactor',
        title: 'Auth Refactor',
        description: 'OAuth2 migration',
        created_by: 'safa',
      });
      assert.equal(ch.id, 'auth-refactor');
      assert.equal(ch.archived, false);

      // Duplicate ID conflict
      assert.throws(
        () => db.createChannel({ id: 'auth-refactor', title: 'Dup', created_by: 'safa' }),
        (err) => err.status === 409 && err.code === 'conflict'
      );

      // Seed child rows
      db.replacePresence({
        owner: 'safa',
        agents: [{ channel_id: 'auth-refactor', terminal: 't1', name: 'api-dev' }],
      });
      db.upsertContext('auth-refactor', 'api-contract', {
        title: 'API Contract',
        content: 'v1',
        updated_by: 'safa/t1',
      });
      db.createMessage('auth-refactor', {
        from_user: 'safa',
        from_agent: 'safa/t1',
        from_name: 'api-dev',
        to_target: 'all',
        body: 'hello',
      });
      db.upsertClaim('auth-refactor', {
        scope: 'src/auth/*',
        owner: 'safa',
        agent: 'safa/t1',
      });

      const list = db.listChannels();
      assert.equal(list.length, 1);
      assert.equal(list[0].member_count, 1);
      assert.equal(list[0].context_count, 1);
      assert.equal(list[0].unread_count, 1);

      // Archive hides from default list, shown with includeArchived
      const archived = db.updateChannel('auth-refactor', { archived: true });
      assert.equal(archived.archived, true);
      assert.equal(db.listChannels({ includeArchived: false }).length, 0);
      assert.equal(db.listChannels({ includeArchived: true }).length, 1);

      // Delete cascades
      assert.equal(db.deleteChannel('auth-refactor'), true);
      assert.equal(db.deleteChannel('auth-refactor'), false);
      assert.equal(db.listMembers('auth-refactor').length, 0);
      assert.equal(db.listContext('auth-refactor').length, 0);
      assert.equal(db.listMessages('auth-refactor').length, 0);
      assert.equal(db.listClaims('auth-refactor').length, 0);
    } finally {
      db.close();
    }
  });

  it('replaces presence per owner without affecting other owners', () => {
    const db = openDb(':memory:');
    try {
      db.createChannel({ id: 'ch-a', title: 'A', created_by: 'safa' });
      db.createChannel({ id: 'ch-b', title: 'B', created_by: 'safa' });

      const r1 = db.replacePresence({
        owner: 'safa',
        agents: [
          { channel_id: 'ch-a', terminal: 't1', name: 'backend', role: 'dev', status: 'working', branch: 'feat/auth', doing: 'writing routes' },
          { channel_id: 'ch-b', terminal: 't2', name: 'ui', role: 'fe' },
        ],
      });
      assert.deepEqual(r1.channel_ids, ['ch-a', 'ch-b']);

      db.replacePresence({
        owner: 'partner',
        agents: [{ channel_id: 'ch-a', terminal: 't9', name: 'reviewer', role: 'qa' }],
      });

      assert.equal(db.listMembers('ch-a').length, 2);
      assert.equal(db.listMembers('ch-b').length, 1);

      // Unlink safa's t1 from ch-a, move to ch-b only (and include non-existent channel safely ignored)
      const r2 = db.replacePresence({
        owner: 'safa',
        agents: [
          { channel_id: 'ch-b', terminal: 't2', name: 'ui-updated', status: 'idle' },
          { channel_id: 'deleted-chan', terminal: 't3', name: 'ghost' },
        ],
      });
      // Both ch-a (departed) and ch-b (present) are reported as affected
      assert.deepEqual(r2.channel_ids, ['ch-a', 'ch-b']);
      assert.equal(r2.count, 1);

      const chAMembers = db.listMembers('ch-a');
      assert.equal(chAMembers.length, 1);
      assert.equal(chAMembers[0].member_id, 'partner/t9');

      // Full unlink for safa
      const r3 = db.replacePresence({ owner: 'safa', agents: [] });
      assert.deepEqual(r3.channel_ids, ['ch-b']);
      assert.equal(db.listMembers('ch-b').length, 0);
      assert.equal(db.listMembers('ch-a').length, 1);
    } finally {
      db.close();
    }
  });

  it('tracks context revisions, preserves optional fields on update, and exports Markdown', () => {
    const db = openDb(':memory:');
    try {
      db.createChannel({
        id: 'sprint-14',
        title: 'Sprint 14',
        description: 'Multiplayer sync',
        created_by: 'safa',
      });

      const v1 = db.upsertContext('sprint-14', 'api-contract', {
        title: 'API Contract',
        content: 'Initial endpoints',
        tags: ['api', 'spec'],
        pinned: true,
        summary: 'Initial draft',
        updated_by: 'safa/t1',
      });
      assert.equal(v1.version, 1);
      assert.equal(v1.pinned, true);
      assert.deepEqual(v1.tags, ['api', 'spec']);

      // Partial update omitting title/tags/pinned preserves them and bumps version
      const v2 = db.upsertContext('sprint-14', 'api-contract', {
        content: 'Updated endpoints with WS',
        summary: 'Added WS protocol',
        updated_by: 'partner/t4',
      });
      assert.equal(v2.version, 2);
      assert.equal(v2.title, 'API Contract');
      assert.equal(v2.pinned, true);
      assert.deepEqual(v2.tags, ['api', 'spec']);

      db.upsertContext('sprint-14', 'deploy-notes', {
        title: 'Deploy Notes',
        content: 'Use Tailscale IP',
        tags: ['ops'],
        pinned: false,
        updated_by: 'safa (human)',
      });

      const detail = db.getContext('sprint-14', 'api-contract');
      assert.equal(detail.entry.version, 2);
      assert.equal(detail.revisions.length, 2);
      assert.equal(detail.revisions[0].version, 2);
      assert.equal(detail.revisions[0].summary, 'Added WS protocol');
      assert.equal(detail.revisions[1].version, 1);
      assert.equal(detail.revisions[1].content, 'Initial endpoints');

      // Tag filter
      assert.equal(db.listContext('sprint-14', { tag: 'ops' }).length, 1);
      assert.equal(db.listContext('sprint-14', { tag: 'api' }).length, 1);

      // Pinned ordering
      const all = db.listContext('sprint-14');
      assert.equal(all[0].key, 'api-contract');
      assert.equal(all[1].key, 'deploy-notes');

      // Claims + Markdown export
      db.upsertClaim('sprint-14', {
        scope: 'mesh/hub/*',
        owner: 'safa',
        agent: 'safa/t1',
        note: 'Building hub server',
      });

      const md = db.exportMarkdown('sprint-14');
      assert.match(md, /# Sprint 14 \(`sprint-14`\)/);
      assert.match(md, /## Pinned Context/);
      assert.match(md, /### API Contract \(`api-contract`\)/);
      assert.match(md, /Updated endpoints with WS/);
      assert.match(md, /## Shared Context/);
      assert.match(md, /### Deploy Notes \(`deploy-notes`\)/);
      assert.match(md, /## Active Claims/);
      assert.match(md, /`mesh\/hub\/\*`/);

      // Delete context also cleans revisions
      assert.equal(db.deleteContext('sprint-14', 'api-contract'), true);
      assert.equal(db.getContext('sprint-14', 'api-contract'), null);
    } finally {
      db.close();
    }
  });

  it('opens file DBs in WAL mode with busy_timeout so concurrent writers wait instead of failing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safa-db-pragma-'));
    const dbFile = path.join(tmpDir, 'hub.db');
    const a = openDb(dbFile);
    const b = openDb(dbFile);
    try {
      for (const db of [a, b]) {
        assert.equal(db.sqlite.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
        assert.equal(db.sqlite.prepare('PRAGMA busy_timeout').get().timeout, 5000);
        assert.equal(db.sqlite.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
        // NORMAL (1) is the WAL-safe setting
        assert.equal(db.sqlite.prepare('PRAGMA synchronous').get().synchronous, 1);
      }
      // Two handles on one file (hub + `--init`) see each other's writes
      a.createChannel({ id: 'shared', title: 'Shared', created_by: 'safa' });
      assert.equal(b.channelExists('shared'), true);
    } finally {
      a.close();
      b.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects presence owners/terminals that would make member ids ambiguous', () => {
    const db = openDb(':memory:');
    try {
      db.createChannel({ id: 'ch-a', title: 'A', created_by: 'safa' });
      for (const owner of ['a/b', 'two words', 'x,y', 'tab\there', 'n'.repeat(65)]) {
        assert.throws(
          () => db.replacePresence({ owner, agents: [] }),
          (err) => err.status === 400 && err.code === 'validation_error',
          `owner ${JSON.stringify(owner)} should be rejected`
        );
      }
      const res = db.replacePresence({
        owner: 'safa',
        agents: [
          { channel_id: 'ch-a', terminal: 't10' },
          { channel_id: 'ch-a', terminal: 'laptop/t11' },
          { channel_id: 'ch-a', terminal: 't1,t2' },
          { channel_id: 'ch-a', terminal: 'bad term' },
        ],
      });
      assert.equal(res.count, 2);
      assert.deepEqual(
        db.listMembers('ch-a').map((m) => m.member_id).sort(),
        ['safa/laptop/t11', 'safa/t10']
      );
    } finally {
      db.close();
    }
  });

  it('filters messages by multiple targets and caps the number of filter values', () => {
    const db = openDb(':memory:');
    try {
      db.createChannel({ id: 'ch-a', title: 'A', created_by: 'safa' });
      db.createMessage('ch-a', { from_user: 'safa', from_agent: 'safa/t10', to_target: 'safa/t11', body: 'hi t11' });
      db.createMessage('ch-a', { from_user: 'safa', from_agent: 'safa/t10', to_target: 'safa/t12', body: 'hi t12' });
      db.createMessage('ch-a', { from_user: 'partner', from_agent: 'partner/t20', to_target: 'all', body: 'hi all' });
      const got = db.listMessages('ch-a', { to: 'safa/t11,user:safa,all', state: 'unread,delivered' });
      assert.deepEqual(got.map((m) => m.body).sort(), ['hi all', 'hi t11']);

      const tooMany = Array.from({ length: 33 }, (_, i) => `u/t${i}`).join(',');
      assert.throws(
        () => db.listMessages('ch-a', { to: tooMany }),
        (err) => err.status === 400 && err.code === 'validation_error'
      );
    } finally {
      db.close();
    }
  });
});

// --- 2. HTTP REST + Auth + WebSocket Integration Tests ---

describe('Hub HTTP REST & RFC 6455 WebSocket integration', () => {
  const TOKEN = 'super-secret-mesh-token-0123456789';
  let hub;
  let info;

  before(async () => {
    hub = createHub({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      token: TOKEN,
      heartbeatIntervalMs: 0,
    });
    info = await hub.listen();
  });

  after(async () => {
    await hub.close();
  });

  async function api(method, pathname, { body, token = TOKEN, rawBody = null } = {}) {
    const headers = {};
    if (token !== null) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (body !== undefined || rawBody !== null) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${info.url}${pathname}`, {
      method,
      headers,
      body: rawBody !== null ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-json
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  it('serves GET /health without auth and rejects unauthorized REST requests', async () => {
    const health = await api('GET', '/health', { token: null });
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true, version: HUB_VERSION });

    // Missing Authorization header
    const noAuth = await api('GET', '/api/channels', { token: null });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json.error.code, 'unauthorized');

    // Wrong token (same length)
    const wrongSameLen = await api('GET', '/api/channels', {
      token: 'X'.repeat(TOKEN.length),
    });
    assert.equal(wrongSameLen.status, 401);
    assert.equal(wrongSameLen.json.error.code, 'unauthorized');

    // Wrong token (different length)
    const wrongDiffLen = await api('GET', '/api/channels', { token: 'short' });
    assert.equal(wrongDiffLen.status, 401);

    // Wrong scheme
    const badSchemeRes = await fetch(`${info.url}/api/channels`, {
      headers: { Authorization: `Basic ${TOKEN}` },
    });
    assert.equal(badSchemeRes.status, 401);
  });

  it('rejects malformed JSON and payloads over 1 MiB', async () => {
    const badJson = await api('POST', '/api/channels', { rawBody: '{not valid json' });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, 'invalid_json');

    const arrayBody = await api('POST', '/api/channels', { rawBody: '[1,2,3]' });
    assert.equal(arrayBody.status, 400);

    const oversized = JSON.stringify({
      title: 'Huge',
      description: 'x'.repeat(1024 * 1024 + 128),
      created_by: 'safa',
    });
    const tooBig = await api('POST', '/api/channels', { rawBody: oversized });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.error.code, 'payload_too_large');
  });

  it('supports full REST lifecycle + real-time WS broadcasts over ?token= and Authorization', async () => {
    // Connect client 1 using ?token= query auth (gpui-shell compatible)
    const conn1 = await connectRawWs({
      port: info.port,
      pathAndQuery: `/ws?token=${encodeURIComponent(TOKEN)}`,
    });
    assert.equal(conn1.statusCode, 101);
    const hello1 = await conn1.client.nextJson();
    assert.equal(hello1.type, 'hello');
    assert.equal(hello1.version, HUB_VERSION);
    assert.equal(typeof hello1.ts, 'number');

    // Connect client 2 using Authorization header
    const conn2 = await connectRawWs({
      port: info.port,
      pathAndQuery: '/ws',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(conn2.statusCode, 101);
    const hello2 = await conn2.client.nextJson();
    assert.equal(hello2.type, 'hello');

    try {
      // 1. Create channel -> 201 + channel.updated broadcast
      const createRes = await api('POST', '/api/channels', {
        body: {
          id: 'auth-refactor',
          title: 'Auth Refactor',
          description: 'Shared pairing channel',
          created_by: 'safa',
        },
      });
      assert.equal(createRes.status, 201);
      assert.equal(createRes.json.channel.id, 'auth-refactor');

      const [evCh1, evCh2] = await Promise.all([
        conn1.client.waitForEvent((m) => m.type === 'channel.updated'),
        conn2.client.waitForEvent((m) => m.type === 'channel.updated'),
      ]);
      assert.equal(evCh1.channel_id, 'auth-refactor');
      assert.equal(evCh2.channel_id, 'auth-refactor');

      // 2. Patch channel
      const patchRes = await api('PATCH', '/api/channels/auth-refactor', {
        body: { description: 'Updated description' },
      });
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.json.channel.description, 'Updated description');
      await conn1.client.waitForEvent((m) => m.type === 'channel.updated');
      await conn2.client.waitForEvent((m) => m.type === 'channel.updated');

      // 3. Presence replacement -> presence broadcast
      const pres1 = await api('POST', '/api/presence', {
        body: {
          owner: 'safa',
          agents: [
            {
              channel_id: 'auth-refactor',
              terminal: 't7',
              name: 'hub-worker',
              role: 'dev',
              status: 'working',
              branch: 'feat/mesh',
              doing: 'building hub',
            },
          ],
        },
      });
      assert.equal(pres1.status, 200);
      assert.deepEqual(pres1.json.channel_ids, ['auth-refactor']);

      const evPres1 = await conn1.client.waitForEvent((m) => m.type === 'presence');
      assert.equal(evPres1.owner, 'safa');
      assert.deepEqual(evPres1.channel_ids, ['auth-refactor']);

      // 4. Context PUT v1 + v2 -> context.updated broadcast + revisions + export
      const ctx1 = await api('PUT', '/api/channels/auth-refactor/context/api-contract', {
        body: {
          title: 'API Contract',
          content: '## Endpoints\n- GET /health',
          tags: ['api', 'hub'],
          pinned: true,
          summary: 'First draft',
          updated_by: 'safa/t7',
        },
      });
      assert.equal(ctx1.status, 200);
      assert.equal(ctx1.json.entry.version, 1);

      const evCtx1 = await conn1.client.waitForEvent((m) => m.type === 'context.updated');
      assert.equal(evCtx1.channel_id, 'auth-refactor');
      assert.equal(evCtx1.entry.key, 'api-contract');
      assert.equal(evCtx1.entry.version, 1);

      const ctx2 = await api('PUT', '/api/channels/auth-refactor/context/api-contract', {
        body: {
          content: '## Endpoints\n- GET /health\n- WS /ws',
          summary: 'Added WS',
          updated_by: 'partner/t2',
        },
      });
      assert.equal(ctx2.status, 200);
      assert.equal(ctx2.json.entry.version, 2);
      assert.equal(ctx2.json.entry.pinned, true);
      await conn1.client.waitForEvent((m) => m.type === 'context.updated');

      const ctxGet = await api('GET', '/api/channels/auth-refactor/context/api-contract');
      assert.equal(ctxGet.status, 200);
      assert.equal(ctxGet.json.entry.version, 2);
      assert.equal(ctxGet.json.revisions.length, 2);
      assert.equal(ctxGet.json.revisions[0].summary, 'Added WS');

      const ctxList = await api('GET', '/api/channels/auth-refactor/context?tag=hub');
      assert.equal(ctxList.status, 200);
      assert.equal(ctxList.json.entries.length, 1);

      // 5. Messages POST + GET filters + PATCH state -> message.created & message.updated
      const msg1 = await api('POST', '/api/channels/auth-refactor/messages', {
        body: {
          from_user: 'partner',
          from_agent: 'partner/t2',
          from_name: 'fe-dev',
          to_target: 'safa/t7',
          body: 'Is /ws accepting ?token=?',
        },
      });
      assert.equal(msg1.status, 201);
      const msgId = msg1.json.message.id;
      assert.match(msgId, /^msg_/);
      assert.equal(msg1.json.message.state, 'unread');

      const evMsgCreated = await conn1.client.waitForEvent((m) => m.type === 'message.created');
      assert.equal(evMsgCreated.message.id, msgId);

      // Reply message to all
      const msg2 = await api('POST', '/api/channels/auth-refactor/messages', {
        body: {
          from_user: 'safa',
          from_agent: 'safa/t7',
          from_name: 'hub-worker',
          to_target: 'all',
          body: 'Yes! Both ?token= and Authorization header work.',
          reply_to: msgId,
        },
      });
      assert.equal(msg2.status, 201);
      assert.equal(msg2.json.message.reply_to, msgId);
      await conn1.client.waitForEvent((m) => m.type === 'message.created');

      // Filter by to= and state=
      const filteredMsgs = await api(
        'GET',
        '/api/channels/auth-refactor/messages?to=safa/t7&state=unread&limit=10'
      );
      assert.equal(filteredMsgs.status, 200);
      assert.equal(filteredMsgs.json.messages.length, 1);
      assert.equal(filteredMsgs.json.messages[0].id, msgId);

      // Patch message state -> delivered -> read
      const delivered = await api('PATCH', `/api/channels/auth-refactor/messages/${msgId}`, {
        body: { state: 'delivered' },
      });
      assert.equal(delivered.status, 200);
      assert.equal(delivered.json.message.state, 'delivered');

      const evMsgUpd = await conn1.client.waitForEvent((m) => m.type === 'message.updated');
      assert.equal(evMsgUpd.message.state, 'delivered');

      const badState = await api('PATCH', `/api/channels/auth-refactor/messages/${msgId}`, {
        body: { state: 'bogus' },
      });
      assert.equal(badState.status, 400);

      // 6. Claims PUT, GET, DELETE -> claim.updated & claim.deleted
      const claimPut = await api('PUT', '/api/channels/auth-refactor/claims', {
        body: {
          scope: 'mesh/hub/*',
          owner: 'safa',
          agent: 'safa/t7',
          note: 'Exclusive hub ownership',
        },
      });
      assert.equal(claimPut.status, 200);
      assert.equal(claimPut.json.claim.scope, 'mesh/hub/*');

      const evClaimUpd = await conn1.client.waitForEvent((m) => m.type === 'claim.updated');
      assert.equal(evClaimUpd.claim.scope, 'mesh/hub/*');

      const claimsGet = await api('GET', '/api/channels/auth-refactor/claims');
      assert.equal(claimsGet.status, 200);
      assert.equal(claimsGet.json.claims.length, 1);

      // 7. Snapshot + Markdown export + Channels list counts
      const snap = await api('GET', '/api/channels/auth-refactor/snapshot');
      assert.equal(snap.status, 200);
      assert.equal(snap.json.channel.id, 'auth-refactor');
      assert.equal(snap.json.members.length, 1);
      assert.equal(snap.json.context.length, 1);
      assert.equal(snap.json.messages.length, 2);
      assert.equal(snap.json.claims.length, 1);

      const exp = await api('GET', '/api/channels/auth-refactor/export');
      assert.equal(exp.status, 200);
      assert.match(exp.json.markdown, /# Auth Refactor/);
      assert.match(exp.json.markdown, /## Pinned Context/);
      assert.match(exp.json.markdown, /WS \/ws/);
      assert.match(exp.json.markdown, /mesh\/hub\/\*/);

      const chList = await api('GET', '/api/channels');
      assert.equal(chList.status, 200);
      assert.equal(chList.json.channels[0].member_count, 1);
      assert.equal(chList.json.channels[0].context_count, 1);
      // msg1 is 'delivered', msg2 is 'unread' -> unread_count === 1
      assert.equal(chList.json.channels[0].unread_count, 1);

      // 8. Delete claim & context -> broadcasts
      const claimDelMissing = await api('DELETE', '/api/channels/auth-refactor/claims');
      assert.equal(claimDelMissing.status, 400);

      const claimDel = await api(
        'DELETE',
        `/api/channels/auth-refactor/claims?scope=${encodeURIComponent('mesh/hub/*')}`
      );
      assert.equal(claimDel.status, 200);
      const evClaimDel = await conn1.client.waitForEvent((m) => m.type === 'claim.deleted');
      assert.equal(evClaimDel.scope, 'mesh/hub/*');

      const ctxDel = await api('DELETE', '/api/channels/auth-refactor/context/api-contract');
      assert.equal(ctxDel.status, 200);
      const evCtxDel = await conn1.client.waitForEvent((m) => m.type === 'context.deleted');
      assert.equal(evCtxDel.key, 'api-contract');

      // 9. Presence unlink broadcast
      const presUnlink = await api('POST', '/api/presence', {
        body: { owner: 'safa', agents: [] },
      });
      assert.equal(presUnlink.status, 200);
      assert.deepEqual(presUnlink.json.channel_ids, ['auth-refactor']);
      const evUnlink = await conn1.client.waitForEvent((m) => m.type === 'presence');
      assert.deepEqual(evUnlink.channel_ids, ['auth-refactor']);

      // 10. Delete channel
      const delCh = await api('DELETE', '/api/channels/auth-refactor');
      assert.equal(delCh.status, 200);
      assert.equal(delCh.json.ok, true);
      const afterDel = await api('GET', '/api/channels/auth-refactor/snapshot');
      assert.equal(afterDel.status, 404);
    } finally {
      conn1.client.close();
      conn2.client.close();
    }
  });

  it('rejects invalid WebSocket handshakes (401 auth, 404 path, 426 version)', async () => {
    const noToken = await connectRawWs({ port: info.port, pathAndQuery: '/ws' });
    assert.equal(noToken.statusCode, 401);

    const badToken = await connectRawWs({
      port: info.port,
      pathAndQuery: '/ws?token=wrong-token',
    });
    assert.equal(badToken.statusCode, 401);

    const wrongPath = await connectRawWs({
      port: info.port,
      pathAndQuery: `/other?token=${TOKEN}`,
    });
    assert.equal(wrongPath.statusCode, 404);

    const badVer = await connectRawWs({
      port: info.port,
      pathAndQuery: `/ws?token=${TOKEN}`,
      version: '8',
    });
    assert.equal(badVer.statusCode, 426);
    assert.equal(badVer.headers['sec-websocket-version'], '13');
  });

  it('handles RFC 6455 ping/pong, close, fragmented messages, extended payloads, and protocol errors', async () => {
    // Create channel for large broadcast test (> 65535 bytes -> 64-bit length server frame)
    await api('POST', '/api/channels', {
      body: { id: 'ws-stress', title: 'WS Stress', created_by: 'safa' },
    });

    const conn = await connectRawWs({
      port: info.port,
      pathAndQuery: `/ws?token=${TOKEN}`,
    });
    assert.equal(conn.statusCode, 101);
    const hello = await conn.client.nextJson();
    assert.equal(hello.type, 'hello');

    try {
      // 1. App-level JSON ping -> pong
      conn.client.sendJson({ type: 'ping' });
      const appPong = await conn.client.nextJson();
      assert.equal(appPong.type, 'pong');
      assert.equal(typeof appPong.ts, 'number');

      // 2. Protocol-level Ping (0x9) -> Pong (0xA) with exact payload
      const pingData = Buffer.from('heartbeat-42');
      conn.client.sendFrame(OPCODE.PING, pingData);
      const pongFrame = await conn.client.nextFrame();
      assert.equal(pongFrame.opcode, OPCODE.PONG);
      assert.deepEqual(pongFrame.payload, pingData);

      // 3. Multi-frame fragmented text message with interleaved Ping control frame
      conn.client.sendFrame(OPCODE.TEXT, '{"type":', { fin: false });
      conn.client.sendFrame(OPCODE.PING, Buffer.from('mid-frag'));
      conn.client.sendFrame(OPCODE.CONTINUATION, '"ping"}', { fin: true });

      const midPong = await conn.client.nextFrame();
      assert.equal(midPong.opcode, OPCODE.PONG);
      assert.equal(midPong.payload.toString('utf8'), 'mid-frag');

      const fragAppPong = await conn.client.nextJson();
      assert.equal(fragAppPong.type, 'pong');

      // 4. Client -> Server 16-bit extended payload (500 bytes, payloadLen === 126)
      const padded16 = JSON.stringify({ type: 'ping', pad: 'a'.repeat(500) });
      assert.ok(Buffer.byteLength(padded16) > 125 && Buffer.byteLength(padded16) < 65536);
      conn.client.sendFrame(OPCODE.TEXT, padded16);
      const pong16 = await conn.client.nextJson();
      assert.equal(pong16.type, 'pong');

      // 5. Client -> Server 64-bit extended payload (70 KiB, payloadLen === 127)
      const padded64 = JSON.stringify({ type: 'ping', pad: 'b'.repeat(70 * 1024) });
      assert.ok(Buffer.byteLength(padded64) > 65535);
      conn.client.sendFrame(OPCODE.TEXT, padded64);
      const pong64 = await conn.client.nextJson();
      assert.equal(pong64.type, 'pong');

      // 6. Server -> Client 64-bit extended payload (> 65535 bytes broadcast)
      const bigContent = 'Z'.repeat(72 * 1024);
      const bigPut = await api('PUT', '/api/channels/ws-stress/context/large-note', {
        body: { content: bigContent, updated_by: 'safa/t1' },
      });
      assert.equal(bigPut.status, 200);
      const bigEvent = await conn.client.waitForEvent((m) => m.type === 'context.updated');
      assert.equal(bigEvent.entry.content.length, 72 * 1024);

      // 7. Close handshake (0x8) -> echoed Close frame
      const closePayload = Buffer.alloc(2);
      closePayload.writeUInt16BE(1000, 0);
      conn.client.sendFrame(OPCODE.CLOSE, closePayload);
      const closeReply = await conn.client.nextFrame();
      assert.equal(closeReply.opcode, OPCODE.CLOSE);
      assert.equal(closeReply.payload.readUInt16BE(0), 1000);
    } finally {
      conn.client.close();
    }

    // 8. Unmasked client frame rejected with Close 1002
    const unmaskedConn = await connectRawWs({
      port: info.port,
      pathAndQuery: `/ws?token=${TOKEN}`,
    });
    await unmaskedConn.client.nextJson(); // hello
    try {
      unmaskedConn.client.sendFrame(OPCODE.TEXT, '{"type":"ping"}', { masked: false });
      const errClose = await unmaskedConn.client.nextFrame();
      assert.equal(errClose.opcode, OPCODE.CLOSE);
      assert.equal(errClose.payload.readUInt16BE(0), 1002);
    } finally {
      unmaskedConn.client.close();
    }

    // 9. Oversized client frame (> 1 MiB) rejected with Close 1009
    const bigConn = await connectRawWs({
      port: info.port,
      pathAndQuery: `/ws?token=${TOKEN}`,
    });
    await bigConn.client.nextJson(); // hello
    try {
      // Send just the header declaring > 1 MiB payload — server should reject immediately with 1009
      bigConn.client.sendFrame(OPCODE.TEXT, Buffer.alloc(0), {
        masked: true,
        declaredLen: 1024 * 1024 + 10,
      });
      const bigClose = await bigConn.client.nextFrame();
      assert.equal(bigClose.opcode, OPCODE.CLOSE);
      assert.equal(bigClose.payload.readUInt16BE(0), 1009);
    } finally {
      bigConn.client.close();
    }

    // Cleanup channel
    await api('DELETE', '/api/channels/ws-stress');
  });

  it('interoperates with standard WebSocket client and handles pipelined upgrade frames', async () => {
    // 1. Standard Node 22 global WebSocket client with ?token= query auth
    const received = [];
    const wsClient = new WebSocket(`${info.wsUrl}?token=${encodeURIComponent(TOKEN)}`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket client timed out')), 3000);
      wsClient.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        received.push(msg);
        if (msg.type === 'hello') {
          wsClient.send(JSON.stringify({ type: 'ping' }));
        } else if (msg.type === 'pong') {
          clearTimeout(timer);
          resolve();
        }
      });
      wsClient.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(received[0].type, 'hello');
    assert.equal(received[1].type, 'pong');
    await new Promise((resolve) => {
      wsClient.addEventListener('close', () => resolve(), { once: true });
      wsClient.close(1000, 'bye');
    });

    // 2. Pipelined frame sent immediately in TCP upgrade `head` buffer
    const pipelinedPing = encodeClientFrame(OPCODE.TEXT, JSON.stringify({ type: 'ping' }));
    const piped = await connectRawWs({
      port: info.port,
      pathAndQuery: `/ws?token=${encodeURIComponent(TOKEN)}`,
      pipelined: pipelinedPing,
    });
    assert.equal(piped.statusCode, 101);
    try {
      const f1 = await piped.client.nextJson();
      const f2 = await piped.client.nextJson();
      assert.equal(f1.type, 'hello');
      assert.equal(f2.type, 'pong');
    } finally {
      piped.client.close();
    }
  });

  it('closes with 1007 on invalid UTF-8 and 1002 on reserved/invalid close codes', async () => {
    assert.equal(isValidCloseCode(1000), true);
    assert.equal(isValidCloseCode(4000), true);
    for (const code of [0, 999, 1004, 1005, 1006, 1015, 2000, 5000]) {
      assert.equal(isValidCloseCode(code), false, `close code ${code}`);
    }

    const badUtf8 = await connectRawWs({ port: info.port, pathAndQuery: `/ws?token=${TOKEN}` });
    await badUtf8.client.nextJson(); // hello
    try {
      badUtf8.client.sendFrame(OPCODE.TEXT, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
      const frame = await badUtf8.client.nextFrame();
      assert.equal(frame.opcode, OPCODE.CLOSE);
      assert.equal(frame.payload.readUInt16BE(0), 1007);
    } finally {
      badUtf8.client.close();
    }

    for (const code of [1005, 999]) {
      const conn = await connectRawWs({ port: info.port, pathAndQuery: `/ws?token=${TOKEN}` });
      await conn.client.nextJson(); // hello
      try {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code, 0);
        conn.client.sendFrame(OPCODE.CLOSE, payload);
        const frame = await conn.client.nextFrame();
        assert.equal(frame.opcode, OPCODE.CLOSE);
        assert.equal(frame.payload.readUInt16BE(0), 1002, `client close code ${code}`);
      } finally {
        conn.client.close();
      }
    }
  });

  it('tears down the server side when a client half-closes without a close frame', async () => {
    const before = hub.ws.clients.size;
    const conn = await connectRawWs({ port: info.port, pathAndQuery: `/ws?token=${TOKEN}` });
    await conn.client.nextJson(); // hello
    assert.equal(hub.ws.clients.size, before + 1);

    const serverClosed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server kept the half-closed socket open')), 3000);
      conn.client.socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    conn.client.socket.end(); // FIN only; the socket stays readable on our side
    await serverClosed;
    assert.equal(hub.ws.clients.size, before);
  });

  it('guards rejected upgrade sockets against error events (no process crash)', () => {
    const fakeSocket = new EventEmitter();
    fakeSocket.destroyed = false;
    fakeSocket.writable = true;
    fakeSocket.resume = () => {};
    fakeSocket.end = (_data, cb) => cb?.();
    fakeSocket.destroy = () => {
      fakeSocket.destroyed = true;
    };
    hub.ws.handleUpgrade(
      { url: '/ws?token=wrong', method: 'GET', headers: {} },
      fakeSocket,
      Buffer.alloc(0)
    );
    // Without a listener this emit would throw ECONNRESET up to the event loop
    assert.doesNotThrow(() => fakeSocket.emit('error', new Error('read ECONNRESET')));
    assert.equal(fakeSocket.destroyed, true);
  });

  it('terminates clients that stop reading once their send queue exceeds maxBufferedBytes', async () => {
    const server = http.createServer();
    const ws = attachWebSocketServer(server, {
      token: TOKEN,
      heartbeatIntervalMs: 0,
      maxBufferedBytes: 64 * 1024,
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const conn = await connectRawWs({ port, pathAndQuery: `/ws?token=${TOKEN}` });
      await conn.client.nextJson(); // hello
      conn.client.socket.pause(); // stop reading: kernel buffers fill, then Node's queue grows
      assert.equal(ws.clients.size, 1);
      const chunk = 'x'.repeat(256 * 1024);
      for (let i = 0; i < 64 && ws.clients.size > 0; i++) {
        ws.broadcastText(chunk);
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(ws.clients.size, 0, 'slow client should have been dropped');
      conn.client.close();
    } finally {
      ws.closeAll();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// --- 2b. Agent screen previews (memory only) ---

describe('Agent screen previews', () => {
  const TOKEN = 'screen-preview-token-0123456789';
  const MAX_AGE_MS = 60000;
  let hub;
  let info;
  let clock = 1_000_000;

  before(async () => {
    hub = createHub({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      token: TOKEN,
      heartbeatIntervalMs: 0,
      now: () => clock,
    });
    info = await hub.listen();
    for (const title of ['Alpha', 'Beta']) {
      const created = await api('POST', '/api/channels', { body: { title, created_by: 'safa' } });
      assert.equal(created.status, 201);
    }
  });

  after(async () => {
    await hub.close();
  });

  async function api(method, pathname, { body, token = TOKEN } = {}) {
    const headers = {};
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${info.url}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  }

  const screenPath = (channel, member) =>
    `/api/channels/${channel}/screens/${encodeURIComponent(member)}`;

  it('requires the bearer token on every screen route', async () => {
    for (const method of ['PUT', 'GET', 'DELETE']) {
      for (const token of [null, 'X'.repeat(TOKEN.length)]) {
        const res = await api(method, screenPath('alpha', 'safa/t1'), {
          token,
          body: method === 'PUT' ? { text: 'hi' } : undefined,
        });
        assert.equal(res.status, 401, `${method} with token ${token}`);
        assert.equal(res.json.error.code, 'unauthorized');
      }
    }
    const none = await api('GET', screenPath('alpha', 'safa/t1'));
    assert.equal(none.status, 404, 'an unauthorized PUT must not store anything');
  });

  it('stores, returns, replaces and deletes the latest screen of a member', async () => {
    const put = await api('PUT', screenPath('alpha', 'safa/t1'), { body: { text: 'first' } });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json, { ok: true });

    clock += 5;
    await api('PUT', screenPath('alpha', 'safa/t1'), { body: { text: 'second' } });
    const got = await api('GET', screenPath('alpha', 'safa/t1'));
    assert.equal(got.status, 200);
    assert.deepEqual(got.json, {
      screen: { member_id: 'safa/t1', text: 'second', updated_at: clock },
    });

    // Terminals on another machine contain a slash themselves.
    await api('PUT', screenPath('alpha', 'omar/laptop/t4'), { body: { text: 'remote' } });
    const remote = await api('GET', screenPath('alpha', 'omar/laptop/t4'));
    assert.equal(remote.json.screen.member_id, 'omar/laptop/t4');

    // Screens belong to one channel.
    const otherChannel = await api('GET', screenPath('beta', 'safa/t1'));
    assert.equal(otherChannel.status, 404);
    assert.equal(otherChannel.json.error.code, 'not_found');

    const del = await api('DELETE', screenPath('alpha', 'safa/t1'));
    assert.equal(del.status, 200);
    assert.deepEqual(del.json, { ok: true });
    const gone = await api('GET', screenPath('alpha', 'safa/t1'));
    assert.equal(gone.status, 404);
    assert.equal(gone.json.error.code, 'not_found');
    // Deleting again is harmless.
    assert.equal((await api('DELETE', screenPath('alpha', 'safa/t1'))).status, 200);
    assert.equal((await api('DELETE', screenPath('alpha', 'omar/laptop/t4'))).status, 200);
  });

  it('keeps only the last 16384 characters', async () => {
    const text = 'a'.repeat(100) + 'b'.repeat(16384 - 1) + 'Z';
    await api('PUT', screenPath('alpha', 'safa/t2'), { body: { text } });
    const got = await api('GET', screenPath('alpha', 'safa/t2'));
    assert.equal(got.json.screen.text.length, 16384);
    assert.equal(got.json.screen.text, text.slice(-16384));
    assert.ok(got.json.screen.text.endsWith('bZ'));
    assert.ok(!got.json.screen.text.includes('a'));

    const exact = 'c'.repeat(16384);
    await api('PUT', screenPath('alpha', 'safa/t2'), { body: { text: exact } });
    assert.equal((await api('GET', screenPath('alpha', 'safa/t2'))).json.screen.text, exact);
    await api('DELETE', screenPath('alpha', 'safa/t2'));
  });

  it('rejects empty or non-string text, bad member ids and unknown channels', async () => {
    for (const body of [{}, { text: '' }, { text: 42 }, { text: null }, { text: ['x'] }]) {
      const res = await api('PUT', screenPath('alpha', 'safa/t3'), { body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.error.code, 'validation_error');
    }
    assert.equal((await api('GET', screenPath('alpha', 'safa/t3'))).status, 404);

    for (const member of ['safa', '/t1', 'safa/', 'sa fa/t1', 'safa/t 1', 'a,b/t1']) {
      for (const method of ['PUT', 'GET', 'DELETE']) {
        const res = await api(method, screenPath('alpha', member), {
          body: method === 'PUT' ? { text: 'x' } : undefined,
        });
        assert.equal(res.status, 400, `${method} ${member}`);
        assert.equal(res.json.error.code, 'validation_error');
      }
    }
    // An unencoded slash is a different route, not a member id.
    const unencoded = await api('PUT', '/api/channels/alpha/screens/safa/t1', { body: { text: 'x' } });
    assert.equal(unencoded.status, 404);

    for (const method of ['PUT', 'GET', 'DELETE']) {
      const res = await api(method, screenPath('nope', 'safa/t1'), {
        body: method === 'PUT' ? { text: 'x' } : undefined,
      });
      assert.equal(res.status, 404, method);
      assert.equal(res.json.error.code, 'not_found');
    }
  });

  it('expires screens after 60 seconds and lists only fresh ones in the snapshot', async () => {
    await api('PUT', screenPath('alpha', 'safa/old'), { body: { text: 'old' } });
    clock += 30000;
    await api('PUT', screenPath('alpha', 'safa/new'), { body: { text: 'new' } });

    let snap = await api('GET', '/api/channels/alpha/snapshot');
    assert.deepEqual(snap.json.screens.sort(), ['safa/new', 'safa/old']);
    assert.deepEqual((await api('GET', '/api/channels/beta/snapshot')).json.screens, []);

    // Exactly at the limit is still fresh; one millisecond later it is gone.
    clock += MAX_AGE_MS - 30000;
    assert.equal((await api('GET', screenPath('alpha', 'safa/old'))).status, 200);
    clock += 1;
    const expired = await api('GET', screenPath('alpha', 'safa/old'));
    assert.equal(expired.status, 404);
    assert.equal(expired.json.error.code, 'not_found');

    snap = await api('GET', '/api/channels/alpha/snapshot');
    assert.deepEqual(snap.json.screens, ['safa/new']);

    clock += MAX_AGE_MS;
    snap = await api('GET', '/api/channels/alpha/snapshot');
    assert.deepEqual(snap.json.screens, []);
    assert.equal((await api('GET', screenPath('alpha', 'safa/new'))).status, 404);
  });

  it('honours the screenMaxAgeMs option', async () => {
    let t = 0;
    const shortHub = createHub({
      host: '127.0.0.1',
      port: 0,
      token: TOKEN,
      heartbeatIntervalMs: 0,
      screenMaxAgeMs: 100,
      now: () => t,
    });
    const shortInfo = await shortHub.listen();
    try {
      const call = (method, pathname, body) =>
        fetch(`${shortInfo.url}${pathname}`, {
          method,
          headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
        });
      await call('POST', '/api/channels', { title: 'Alpha', created_by: 'safa' });
      await call('PUT', screenPath('alpha', 'safa/t1'), { text: 'x' });
      t = 100;
      assert.equal((await call('GET', screenPath('alpha', 'safa/t1'))).status, 200);
      t = 101;
      assert.equal((await call('GET', screenPath('alpha', 'safa/t1'))).status, 404);
    } finally {
      await shortHub.close();
    }
  });

  it('drops the screens of a deleted channel, stores nothing in SQLite and broadcasts nothing', async () => {
    const conn = await connectRawWs({
      port: info.port,
      pathAndQuery: `/ws?token=${encodeURIComponent(TOKEN)}`,
    });
    assert.equal(conn.statusCode, 101);
    const sent = [];
    const realBroadcast = hub.ws.broadcast;
    hub.ws.broadcast = (event) => {
      sent.push(event.type);
      return realBroadcast(event);
    };
    try {
      await api('PUT', screenPath('beta', 'safa/t1'), { body: { text: 'SECRET-SCREEN-TEXT' } });
      await api('GET', screenPath('beta', 'safa/t1'));
      await api('DELETE', screenPath('beta', 'safa/t1'));
      await api('PUT', screenPath('beta', 'safa/t1'), { body: { text: 'SECRET-SCREEN-TEXT' } });
      assert.deepEqual(sent, []);

      const tables = hub.db.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all();
      assert.ok(tables.length > 0);
      for (const { name } of tables) {
        assert.ok(!/screen/i.test(name), name);
        const rows = hub.db.sqlite.prepare(`SELECT * FROM "${name}"`).all();
        assert.ok(!JSON.stringify(rows).includes('SECRET-SCREEN-TEXT'), name);
      }

      assert.equal((await api('DELETE', '/api/channels/beta')).status, 200);
      assert.deepEqual(sent, ['channel.updated']);
      assert.equal((await api('GET', screenPath('beta', 'safa/t1'))).status, 404);

      // A channel recreated under the same id starts without screens.
      await api('POST', '/api/channels', { body: { title: 'Beta', created_by: 'safa' } });
      const again = await api('GET', screenPath('beta', 'safa/t1'));
      assert.equal(again.status, 404);
      assert.deepEqual((await api('GET', '/api/channels/beta/snapshot')).json.screens, []);
    } finally {
      hub.ws.broadcast = realBroadcast;
      conn.client.close();
    }
  });
});

// --- 2c. Shared usage summaries (memory only) ---

describe('Shared usage summaries', () => {
  const TOKEN = 'usage-summary-token-0123456789';
  const MAX_AGE_MS = 15 * 60000;
  let hub;
  let info;
  let clock = 5_000_000;

  before(async () => {
    hub = createHub({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      token: TOKEN,
      heartbeatIntervalMs: 0,
      now: () => clock,
    });
    info = await hub.listen();
  });

  after(async () => {
    await hub.close();
  });

  async function api(method, pathname, { body, token = TOKEN } = {}) {
    const headers = {};
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${info.url}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  }

  const claude = (over = {}) => ({
    id: 'claude',
    name: 'Claude Code',
    plan: 'max',
    tokens_today: 1200000,
    tokens_period: 9000000,
    limits: [
      { window: '5h', used_percent: 42, resets_at: 6_000_000, read_at: 4_900_000 },
      { window: 'weekly', used_percent: 7.5, resets_at: null },
    ],
    ...over,
  });
  const owners = async () => (await api('GET', '/api/usage')).json.usage.map((u) => u.owner);

  it('requires the bearer token on every usage route', async () => {
    for (const [method, pathname] of [['GET', '/api/usage'], ['PUT', '/api/usage/safa'], ['DELETE', '/api/usage/safa']]) {
      for (const token of [null, 'X'.repeat(TOKEN.length)]) {
        const res = await api(method, pathname, {
          token,
          body: method === 'PUT' ? { providers: [claude()] } : undefined,
        });
        assert.equal(res.status, 401, `${method} with token ${token}`);
      }
    }
    assert.deepEqual(await owners(), [], 'an unauthorized PUT must not store anything');
  });

  it('stores, lists, replaces and deletes one summary per owner', async () => {
    const put = await api('PUT', '/api/usage/safa', { body: { providers: [claude()] } });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json, { ok: true });
    clock += 1000;
    await api('PUT', '/api/usage/omar', { body: { providers: [] } });
    await api('PUT', '/api/usage/safa', { body: { providers: [claude({ tokens_today: 5.4 })] } });

    const got = await api('GET', '/api/usage');
    assert.equal(got.status, 200);
    assert.equal(got.json.now, clock);
    assert.deepEqual(got.json.usage, [
      { owner: 'omar', providers: [], updated_at: clock },
      {
        owner: 'safa',
        providers: [{
          id: 'claude',
          name: 'Claude Code',
          plan: 'max',
          tokens_today: 5,
          tokens_period: 9000000,
          limits: [
            { group: null, window: '5h', used_percent: 42, resets_at: 6_000_000, read_at: 4_900_000 },
            { group: null, window: 'weekly', used_percent: 7.5, resets_at: null, read_at: null },
          ],
        }],
        updated_at: clock,
      },
    ]);

    assert.equal((await api('DELETE', '/api/usage/safa')).status, 200);
    assert.deepEqual(await owners(), ['omar']);
    // Deleting what is not there is fine too.
    assert.equal((await api('DELETE', '/api/usage/safa')).status, 200);
    assert.equal((await api('DELETE', '/api/usage/omar')).status, 200);
    assert.equal((await api('POST', '/api/usage', { body: {} })).status, 405);
    assert.equal((await api('GET', '/api/usage/safa')).status, 405);
  });

  it('keeps only the fields it knows', async () => {
    const res = await api('PUT', '/api/usage/safa', {
      body: {
        prompt: 'SECRET-PROMPT',
        providers: [{
          ...claude(),
          account: 'SECRET-ACCOUNT',
          limits: [{ window: '5h', used_percent: 1, note: 'SECRET-NOTE' }],
        }],
      },
    });
    assert.equal(res.status, 200);
    const stored = JSON.stringify((await api('GET', '/api/usage')).json);
    assert.ok(!stored.includes('SECRET'), stored);
    await api('DELETE', '/api/usage/safa');
  });

  it('rejects malformed and oversized summaries, and bad owners', async () => {
    const bad = [
      {},
      { providers: 'claude' },
      { providers: [null] },
      { providers: Array.from({ length: 9 }, () => claude()) },
      { providers: [claude({ name: '' })] },
      { providers: [claude({ name: 'x'.repeat(49) })] },
      { providers: [claude({ plan: 7 })] },
      { providers: [claude({ tokens_today: -1 })] },
      { providers: [claude({ tokens_today: '12' })] },
      { providers: [claude({ tokens_period: 'lots' })] },
      { providers: [claude({ limits: 'none' })] },
      { providers: [claude({ limits: Array.from({ length: 9 }, () => ({ window: '5h', used_percent: 1 })) })] },
      { providers: [claude({ limits: [{ window: '5h', used_percent: 101 }] })] },
      { providers: [claude({ limits: [{ window: '5h', used_percent: -1 }] })] },
      { providers: [claude({ limits: [{ window: '', used_percent: 1 }] })] },
      { providers: [claude({ limits: [{ window: '5h', used_percent: 1, resets_at: 'soon' }] })] },
    ];
    for (const body of bad) {
      const res = await api('PUT', '/api/usage/safa', { body });
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 120));
      assert.equal(res.json.error.code, 'validation_error');
    }
    const big = await api('PUT', '/api/usage/safa', {
      body: { providers: [claude()], padding: 'x'.repeat(8192) },
    });
    assert.equal(big.status, 413);
    assert.deepEqual(await owners(), []);

    for (const owner of ['a b', 'a,b', 'x'.repeat(65)]) {
      for (const method of ['PUT', 'DELETE']) {
        const res = await api(method, `/api/usage/${encodeURIComponent(owner)}`, {
          body: method === 'PUT' ? { providers: [] } : undefined,
        });
        assert.equal(res.status, 400, `${method} ${owner}`);
      }
    }
  });

  it('expires a summary 15 minutes after it was last sent', async () => {
    await api('PUT', '/api/usage/old', { body: { providers: [claude()] } });
    clock += 60000;
    await api('PUT', '/api/usage/new', { body: { providers: [claude()] } });
    clock += MAX_AGE_MS - 60000;
    assert.deepEqual(await owners(), ['new', 'old'], 'exactly at the limit is still fresh');
    clock += 1;
    assert.deepEqual(await owners(), ['new']);
    // Sending again keeps it alive.
    await api('PUT', '/api/usage/new', { body: { providers: [] } });
    clock += MAX_AGE_MS;
    assert.deepEqual(await owners(), ['new']);
    clock += 1;
    assert.deepEqual(await owners(), []);
  });

  it('honours the usageMaxAgeMs option', async () => {
    let t = 0;
    const shortHub = createHub({
      host: '127.0.0.1',
      port: 0,
      token: TOKEN,
      heartbeatIntervalMs: 0,
      usageMaxAgeMs: 100,
      now: () => t,
    });
    const shortInfo = await shortHub.listen();
    try {
      const call = async (method, body) => {
        const res = await fetch(`${shortInfo.url}/api/usage${method === 'PUT' ? '/safa' : ''}`, {
          method,
          headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
        });
        return res.json();
      };
      await call('PUT', { providers: [] });
      t = 100;
      assert.equal((await call('GET')).usage.length, 1);
      t = 101;
      assert.equal((await call('GET')).usage.length, 0);
    } finally {
      await shortHub.close();
    }
  });

  it('holds at most 200 owners, stores nothing in SQLite and broadcasts nothing', async () => {
    const sent = [];
    const realBroadcast = hub.ws.broadcast;
    hub.ws.broadcast = (event) => {
      sent.push(event.type);
      return realBroadcast(event);
    };
    try {
      for (let i = 0; i < 200; i++) {
        const res = await api('PUT', `/api/usage/u${i}`, { body: { providers: [claude({ name: 'SECRET-USAGE-NAME' })] } });
        assert.equal(res.status, 200);
      }
      const full = await api('PUT', '/api/usage/one-more', { body: { providers: [] } });
      assert.equal(full.status, 429);
      assert.equal(full.json.error.code, 'too_many');
      // Someone already in can still update theirs.
      assert.equal((await api('PUT', '/api/usage/u0', { body: { providers: [] } })).status, 200);
      assert.deepEqual(sent, []);

      const tables = hub.db.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all();
      for (const { name } of tables) {
        assert.ok(!/usage/i.test(name), name);
        const rows = hub.db.sqlite.prepare(`SELECT * FROM "${name}"`).all();
        assert.ok(!JSON.stringify(rows).includes('SECRET-USAGE-NAME'), name);
      }
    } finally {
      hub.ws.broadcast = realBroadcast;
    }
  });
});

// --- 3. CLI & Executable safa-hub Tests ---

describe('CLI flags, --init, and mesh/bin/safa-hub binary', () => {
  it('parses CLI flags cleanly', () => {
    const parsed = parseCliArgs([
      '--host',
      '0.0.0.0',
      '--port=7575',
      '--db',
      '/tmp/test.db',
      '--token=abc123',
      '--init',
    ]);
    assert.equal(parsed.host, '0.0.0.0');
    assert.equal(parsed.port, 7575);
    assert.equal(parsed.db, '/tmp/test.db');
    assert.equal(parsed.token, 'abc123');
    assert.equal(parsed.init, true);
  });

  it('runInit tightens a pre-existing world-readable config.json to 0600', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safa-hub-init-mode-'));
    const cfgFile = path.join(tmpDir, 'config.json');
    try {
      fs.writeFileSync(cfgFile, JSON.stringify({ user: 'safa' }), { mode: 0o644 });
      fs.chmodSync(cfgFile, 0o644);
      const info = runInit({ dbPath: path.join(tmpDir, 'hub.db'), configPath: cfgFile, token: 'tok-abc-123' });
      assert.equal(info.token, 'tok-abc-123');
      assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs --init and starts/stops via mesh/bin/safa-hub executable', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safa-hub-test-'));
    const dbFile = path.join(tmpDir, 'hub.db');
    const cfgFile = path.join(tmpDir, 'config.json');

    try {
      // 1. Run --init via executable shim
      const initOut = execFileSync(
        SAFA_HUB_BIN,
        ['--init', '--host', '127.0.0.1', '--port', '0', '--db', dbFile],
        {
          env: { ...process.env, SAFA_MESH_CONFIG: cfgFile, SAFA_HUB_TOKEN: '', SAFA_MESH_TOKEN: '' },
          encoding: 'utf8',
        }
      );
      assert.match(initOut, /Initialized Safa Mesh Hub/);
      assert.equal(fs.existsSync(dbFile), true);
      assert.equal(fs.existsSync(cfgFile), true);

      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(typeof cfg.token, 'string');
      assert.ok(cfg.token.length >= 32);

      // Verify runInit directly also preserves existing token when not overridden
      const again = runInit({ dbPath: dbFile, configPath: cfgFile });
      assert.equal(again.token, cfg.token);

      // 2. Spawn live server via mesh/bin/safa-hub on ephemeral port
      const child = spawn(
        SAFA_HUB_BIN,
        ['--host', '127.0.0.1', '--port', '0', '--db', dbFile, '--token', cfg.token],
        {
          env: { ...process.env, SAFA_MESH_CONFIG: cfgFile },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      let stdout = '';
      const listenUrl = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`safa-hub did not start: ${stdout}`)), 5000);
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          const match = stdout.match(/listening on (http:\/\/[^\s]+)/);
          if (match) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
        child.stderr.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`safa-hub exited early with code ${code}: ${stdout}`));
        });
      });

      const healthRes = await fetch(`${listenUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.deepEqual(healthJson, { ok: true, version: HUB_VERSION });

      const chRes = await fetch(`${listenUrl}/api/channels`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
      });
      assert.equal(chRes.status, 200);
      const chJson = await chRes.json();
      assert.deepEqual(chJson, { channels: [] });

      // Clean shutdown on SIGTERM
      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('safa-hub did not exit on SIGTERM')), 5000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.kill('SIGTERM');
      });
      assert.equal(exitCode, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
