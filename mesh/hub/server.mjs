import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isValidOwner, isValidTerminal, openDb } from './db.mjs';
import {
  attachWebSocketServer,
  DEFAULT_MAX_PAYLOAD_BYTES,
  extractBearerToken,
  timingSafeTokenEqual,
} from './ws.mjs';

export const HUB_VERSION = '0.1';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 7474;
export const DEFAULT_MAX_BODY_BYTES = DEFAULT_MAX_PAYLOAD_BYTES;
export const SCREEN_MAX_CHARS = 16384;
export const DEFAULT_SCREEN_MAX_AGE_MS = 60000;
export const USAGE_MAX_BYTES = 8192;
export const USAGE_MAX_OWNERS = 200;
export const USAGE_MAX_PROVIDERS = 8;
export const USAGE_MAX_LIMITS = 8;
export const DEFAULT_USAGE_MAX_AGE_MS = 15 * 60000;

function makeHttpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(
          makeHttpError(
            413,
            'payload_too_large',
            `Request body exceeds ${maxBytes} byte limit`
          )
        );
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(
          makeHttpError(
            413,
            'payload_too_large',
            `Request body exceeds ${maxBytes} byte limit`
          )
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks, total).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(
            makeHttpError(
              400,
              'bad_request',
              'Request body must be a JSON object'
            )
          );
          return;
        }
        resolve(parsed);
      } catch {
        reject(makeHttpError(400, 'invalid_json', 'Malformed JSON body'));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(makeHttpError(400, 'bad_request', err.message || 'Request stream error'));
    });
  });
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw makeHttpError(400, 'bad_request', 'Malformed URL encoding');
  }
}

// Member ids are `${owner}/${terminal}`; owners never contain '/', terminals may.
function isValidMemberId(memberId) {
  const slash = memberId.indexOf('/');
  return (
    slash > 0 &&
    isValidOwner(memberId.slice(0, slash)) &&
    isValidTerminal(memberId.slice(slash + 1))
  );
}

// Keep the end of the text (the bottom of a screen is the recent part).
function capScreenText(text) {
  if (text.length <= SCREEN_MAX_CHARS) return text;
  const tail = text.slice(-SCREEN_MAX_CHARS);
  // Don't start on the second half of a split surrogate pair.
  const first = tail.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail;
}

const isCount = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;

function usageLabel(value, what, max, { optional = false } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw makeHttpError(400, 'validation_error', `${what} must be a string of 1-${max} characters`);
  }
  return value.trim();
}

// A usage summary as stored: only the fields below are kept, so nothing else a
// client sends (a prompt, a path, an account) can ride along.
function normalizeUsage(body) {
  const bad = (message) => makeHttpError(400, 'validation_error', message);
  if (!Array.isArray(body.providers) || body.providers.length > USAGE_MAX_PROVIDERS) {
    throw bad(`providers must be an array of at most ${USAGE_MAX_PROVIDERS}`);
  }
  return body.providers.map((p, i) => {
    const at = `providers[${i}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw bad(`${at} must be an object`);
    if (!isCount(p.tokens_today)) throw bad(`${at}.tokens_today must be a number >= 0`);
    if (p.tokens_period !== undefined && p.tokens_period !== null && !isCount(p.tokens_period)) {
      throw bad(`${at}.tokens_period must be a number >= 0`);
    }
    const limits = p.limits ?? [];
    if (!Array.isArray(limits) || limits.length > USAGE_MAX_LIMITS) {
      throw bad(`${at}.limits must be an array of at most ${USAGE_MAX_LIMITS}`);
    }
    return {
      id: usageLabel(p.id, `${at}.id`, 32, { optional: true }),
      name: usageLabel(p.name, `${at}.name`, 48),
      plan: usageLabel(p.plan, `${at}.plan`, 48, { optional: true }),
      tokens_today: Math.round(p.tokens_today),
      tokens_period: isCount(p.tokens_period) ? Math.round(p.tokens_period) : null,
      limits: limits.map((l, j) => {
        const where = `${at}.limits[${j}]`;
        if (!l || typeof l !== 'object' || Array.isArray(l)) throw bad(`${where} must be an object`);
        if (!isCount(l.used_percent) || l.used_percent > 100) {
          throw bad(`${where}.used_percent must be a number from 0 to 100`);
        }
        for (const key of ['resets_at', 'read_at']) {
          if (l[key] !== undefined && l[key] !== null && !isCount(l[key])) {
            throw bad(`${where}.${key} must be a time in epoch milliseconds, or null`);
          }
        }
        return {
          group: usageLabel(l.group, `${where}.group`, 64, { optional: true }),
          window: usageLabel(l.window, `${where}.window`, 48),
          used_percent: l.used_percent,
          resets_at: l.resets_at ?? null,
          read_at: l.read_at ?? null,
        };
      }),
    };
  });
}

function parseBoolParam(val) {
  if (!val) return false;
  const s = String(val).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

export function createHub({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  dbPath = ':memory:',
  token,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  heartbeatIntervalMs = 30000,
  screenMaxAgeMs = DEFAULT_SCREEN_MAX_AGE_MS,
  usageMaxAgeMs = DEFAULT_USAGE_MAX_AGE_MS,
  now = Date.now,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Hub requires a non-empty bearer token');
  }

  const db = openDb(dbPath);
  const httpServer = http.createServer();
  const openSockets = new Set();
  httpServer.on('connection', (socket) => {
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
  });
  const ws = attachWebSocketServer(httpServer, {
    path: '/ws',
    token,
    maxPayloadBytes: maxBodyBytes,
    heartbeatIntervalMs,
    version: HUB_VERSION,
  });

  // Agent screen previews: channel id -> (member id -> { text, updated_at }).
  // Ephemeral by design: memory only, never in SQLite, never broadcast.
  const screens = new Map();

  function freshScreens(channelId) {
    const byMember = screens.get(channelId);
    if (!byMember) return null;
    const cutoff = now() - screenMaxAgeMs;
    for (const [memberId, screen] of byMember) {
      if (screen.updated_at < cutoff) byMember.delete(memberId);
    }
    if (byMember.size === 0) {
      screens.delete(channelId);
      return null;
    }
    return byMember;
  }

  // Usage summaries people chose to share: owner -> { providers, updated_at }.
  // Memory only, like screens: never in SQLite, never broadcast.
  const usage = new Map();

  function freshUsage() {
    const cutoff = now() - usageMaxAgeMs;
    for (const [owner, summary] of usage) {
      if (summary.updated_at < cutoff) usage.delete(owner);
    }
    return usage;
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendError(res, 400, 'bad_request', 'Invalid request URL');
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    let pathname = url.pathname;
    if (pathname.length > 1 && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1);
    }

    // Public health endpoint (no auth required)
    if (pathname === '/health') {
      if (method !== 'GET') {
        sendError(res, 405, 'method_not_allowed', 'Use GET /health');
        return;
      }
      sendJson(res, 200, { ok: true, version: HUB_VERSION });
      return;
    }

    // Constant-time Bearer token auth on all other endpoints
    const providedToken = extractBearerToken(req.headers.authorization);
    if (!timingSafeTokenEqual(token, providedToken)) {
      sendError(res, 401, 'unauthorized', 'Invalid or missing bearer token');
      return;
    }

    const segments = pathname.split('/').filter(Boolean);

    try {
      // /api/channels
      if (segments.length === 2 && segments[0] === 'api' && segments[1] === 'channels') {
        if (method === 'GET') {
          const includeArchived = parseBoolParam(url.searchParams.get('include_archived'));
          const channels = db.listChannels({ includeArchived });
          sendJson(res, 200, { channels });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, maxBodyBytes);
          const channel = db.createChannel(body);
          ws.broadcast({ type: 'channel.updated', channel_id: channel.id });
          sendJson(res, 201, { channel });
          return;
        }
        sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
        return;
      }

      // /api/presence
      if (segments.length === 2 && segments[0] === 'api' && segments[1] === 'presence') {
        if (method === 'POST') {
          const body = await readJsonBody(req, maxBodyBytes);
          const result = db.replacePresence(body);
          ws.broadcast({
            type: 'presence',
            owner: result.owner,
            channel_ids: result.channel_ids,
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
        return;
      }

      // /api/usage
      if (segments.length === 2 && segments[0] === 'api' && segments[1] === 'usage') {
        if (method !== 'GET') {
          sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
          return;
        }
        const list = [...freshUsage()]
          .map(([owner, summary]) => ({ owner, ...summary }))
          .sort((a, b) => a.owner.localeCompare(b.owner));
        sendJson(res, 200, { usage: list, now: now() });
        return;
      }

      // /api/usage/:owner
      if (segments.length === 3 && segments[0] === 'api' && segments[1] === 'usage') {
        const owner = decodeSegment(segments[2]);
        if (!isValidOwner(owner)) {
          sendError(res, 400, 'validation_error', 'owner must be 1-64 characters without whitespace, "/" or ","');
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req, Math.min(maxBodyBytes, USAGE_MAX_BYTES));
          const providers = normalizeUsage(body);
          const fresh = freshUsage();
          if (!fresh.has(owner) && fresh.size >= USAGE_MAX_OWNERS) {
            sendError(res, 429, 'too_many', `At most ${USAGE_MAX_OWNERS} people can share usage at once`);
            return;
          }
          fresh.set(owner, { providers, updated_at: now() });
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === 'DELETE') {
          usage.delete(owner);
          sendJson(res, 200, { ok: true });
          return;
        }
        sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
        return;
      }

      // /api/channels/:id[/...]
      if (segments.length >= 3 && segments[0] === 'api' && segments[1] === 'channels') {
        const channelId = decodeSegment(segments[2]);

        // /api/channels/:id
        if (segments.length === 3) {
          if (method === 'GET') {
            const channel = db.getChannel(channelId);
            if (!channel) {
              sendError(res, 404, 'not_found', `Channel '${channelId}' not found`);
              return;
            }
            sendJson(res, 200, { channel });
            return;
          }
          if (method === 'PATCH') {
            const body = await readJsonBody(req, maxBodyBytes);
            const channel = db.updateChannel(channelId, body);
            if (!channel) {
              sendError(res, 404, 'not_found', `Channel '${channelId}' not found`);
              return;
            }
            ws.broadcast({ type: 'channel.updated', channel_id: channelId });
            sendJson(res, 200, { channel });
            return;
          }
          if (method === 'DELETE') {
            const deleted = db.deleteChannel(channelId);
            if (!deleted) {
              sendError(res, 404, 'not_found', `Channel '${channelId}' not found`);
              return;
            }
            screens.delete(channelId);
            ws.broadcast({ type: 'channel.updated', channel_id: channelId });
            sendJson(res, 200, { ok: true });
            return;
          }
          sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
          return;
        }

        const subresource = segments[3];

        // /api/channels/:id/snapshot
        if (segments.length === 4 && subresource === 'snapshot') {
          if (method !== 'GET') {
            sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
            return;
          }
          const snapshot = db.getSnapshot(channelId);
          if (!snapshot) {
            sendError(res, 404, 'not_found', `Channel '${channelId}' not found`);
            return;
          }
          const fresh = freshScreens(channelId);
          sendJson(res, 200, { ...snapshot, screens: fresh ? [...fresh.keys()] : [] });
          return;
        }

        // /api/channels/:id/export
        if (segments.length === 4 && subresource === 'export') {
          if (method !== 'GET') {
            sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
            return;
          }
          const markdown = db.exportMarkdown(channelId);
          if (markdown === null) {
            sendError(res, 404, 'not_found', `Channel '${channelId}' not found`);
            return;
          }
          sendJson(res, 200, { markdown });
          return;
        }

        // Verify channel exists for all remaining channel subresources
        if (!db.channelExists(channelId)) {
          sendError(res, 404, 'not_found', `Channel '${channelId}' not found`);
          return;
        }

        // /api/channels/:id/context
        if (segments.length === 4 && subresource === 'context') {
          if (method !== 'GET') {
            sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
            return;
          }
          const tag = url.searchParams.get('tag') || undefined;
          const entries = db.listContext(channelId, { tag });
          sendJson(res, 200, { entries });
          return;
        }

        // /api/channels/:id/context/:key
        if (segments.length === 5 && subresource === 'context') {
          const key = decodeSegment(segments[4]);
          if (method === 'GET') {
            const result = db.getContext(channelId, key);
            if (!result) {
              sendError(res, 404, 'not_found', `Context key '${key}' not found`);
              return;
            }
            sendJson(res, 200, result);
            return;
          }
          if (method === 'PUT') {
            const body = await readJsonBody(req, maxBodyBytes);
            const entry = db.upsertContext(channelId, key, body);
            ws.broadcast({
              type: 'context.updated',
              channel_id: channelId,
              entry,
            });
            sendJson(res, 200, { entry });
            return;
          }
          if (method === 'DELETE') {
            const deleted = db.deleteContext(channelId, key);
            if (!deleted) {
              sendError(res, 404, 'not_found', `Context key '${key}' not found`);
              return;
            }
            ws.broadcast({
              type: 'context.deleted',
              channel_id: channelId,
              key,
            });
            sendJson(res, 200, { ok: true });
            return;
          }
          sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
          return;
        }

        // /api/channels/:id/messages
        if (segments.length === 4 && subresource === 'messages') {
          if (method === 'GET') {
            const to = url.searchParams.get('to') || undefined;
            const state = url.searchParams.get('state') || undefined;
            const limit = url.searchParams.get('limit') || undefined;
            const messages = db.listMessages(channelId, { to, state, limit });
            sendJson(res, 200, { messages });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody(req, maxBodyBytes);
            const message = db.createMessage(channelId, body);
            ws.broadcast({
              type: 'message.created',
              channel_id: channelId,
              message,
            });
            sendJson(res, 201, { message });
            return;
          }
          sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
          return;
        }

        // /api/channels/:id/messages/:msgId
        if (segments.length === 5 && subresource === 'messages') {
          const msgId = decodeSegment(segments[4]);
          if (method === 'PATCH') {
            const body = await readJsonBody(req, maxBodyBytes);
            const message = db.updateMessageState(channelId, msgId, body.state);
            if (!message) {
              sendError(res, 404, 'not_found', `Message '${msgId}' not found`);
              return;
            }
            ws.broadcast({
              type: 'message.updated',
              channel_id: channelId,
              message,
            });
            sendJson(res, 200, { message });
            return;
          }
          sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
          return;
        }

        // /api/channels/:id/screens/:member
        if (segments.length === 5 && subresource === 'screens') {
          const memberId = decodeSegment(segments[4]);
          if (!isValidMemberId(memberId)) {
            sendError(res, 400, 'validation_error', 'Member id must look like owner/terminal');
            return;
          }
          if (method === 'GET') {
            const screen = freshScreens(channelId)?.get(memberId);
            if (!screen) {
              sendError(res, 404, 'not_found', `No fresh screen for '${memberId}'`);
              return;
            }
            sendJson(res, 200, { screen: { member_id: memberId, ...screen } });
            return;
          }
          if (method === 'PUT') {
            const body = await readJsonBody(req, maxBodyBytes);
            if (typeof body.text !== 'string' || body.text === '') {
              sendError(res, 400, 'validation_error', 'text must be a non-empty string');
              return;
            }
            let byMember = freshScreens(channelId);
            if (!byMember) {
              byMember = new Map();
              screens.set(channelId, byMember);
            }
            byMember.set(memberId, { text: capScreenText(body.text), updated_at: now() });
            sendJson(res, 200, { ok: true });
            return;
          }
          if (method === 'DELETE') {
            freshScreens(channelId)?.delete(memberId);
            sendJson(res, 200, { ok: true });
            return;
          }
          sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
          return;
        }

        // /api/channels/:id/claims
        if (segments.length === 4 && subresource === 'claims') {
          if (method === 'GET') {
            const claims = db.listClaims(channelId);
            sendJson(res, 200, { claims });
            return;
          }
          if (method === 'PUT') {
            const body = await readJsonBody(req, maxBodyBytes);
            const claim = db.upsertClaim(channelId, body);
            ws.broadcast({
              type: 'claim.updated',
              channel_id: channelId,
              claim,
            });
            sendJson(res, 200, { claim });
            return;
          }
          if (method === 'DELETE') {
            const scope = url.searchParams.get('scope') || '';
            if (!scope.trim()) {
              sendError(res, 400, 'validation_error', 'Query parameter scope is required');
              return;
            }
            const deleted = db.deleteClaim(channelId, scope);
            if (!deleted) {
              sendError(res, 404, 'not_found', `Claim '${scope}' not found`);
              return;
            }
            ws.broadcast({
              type: 'claim.deleted',
              channel_id: channelId,
              scope: scope.trim(),
            });
            sendJson(res, 200, { ok: true });
            return;
          }
          sendError(res, 405, 'method_not_allowed', `Method ${method} not allowed`);
          return;
        }
      }

      sendError(res, 404, 'not_found', `Route not found: ${method} ${pathname}`);
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const code = typeof err?.code === 'string' ? err.code : 'internal_error';
      const message =
        status === 500
          ? 'Internal server error'
          : err?.message || 'Request failed';
      sendError(res, status, code, message);
    }
  }

  httpServer.on('request', (req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.writableEnded) {
        sendError(res, 500, 'internal_error', 'Internal server error');
      }
    });
  });

  let closed = false;

  async function listen() {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });

    const addr = httpServer.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const displayHost =
      host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const baseUrl = `http://${displayHost}:${actualPort}`;
    const wsUrl = `ws://${displayHost}:${actualPort}/ws`;

    return {
      host,
      port: actualPort,
      url: baseUrl,
      wsUrl,
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    ws.closeAll();
    await new Promise((resolve) => {
      if (!httpServer.listening) {
        resolve();
        return;
      }
      httpServer.close(() => resolve());
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      for (const socket of openSockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      openSockets.clear();
    });
    db.close();
  }

  return {
    server: httpServer,
    db,
    ws,
    token,
    listen,
    close,
  };
}

export function getDefaultConfigPath() {
  return (
    process.env.SAFA_MESH_CONFIG ||
    path.join(os.homedir(), '.config', 'safa-mesh', 'config.json')
  );
}

export function getDefaultDbPath() {
  return (
    process.env.SAFA_HUB_DB ||
    path.join(os.homedir(), '.config', 'safa-mesh', 'hub.db')
  );
}

export function readConfigFile(configPath = getDefaultConfigPath()) {
  try {
    // Windows editors may add a byte-order mark, which JSON.parse refuses.
    const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function parseCliArgs(argv) {
  const opts = {
    host: process.env.SAFA_HUB_HOST || DEFAULT_HOST,
    port: process.env.SAFA_HUB_PORT
      ? Number.parseInt(process.env.SAFA_HUB_PORT, 10)
      : DEFAULT_PORT,
    db: getDefaultDbPath(),
    token: process.env.SAFA_HUB_TOKEN || process.env.SAFA_MESH_TOKEN || '',
    init: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--init') {
      opts.init = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const takeValue = () => {
      if (eqIdx >= 0) return arg.slice(eqIdx + 1);
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case '--host':
        opts.host = takeValue();
        break;
      case '--port': {
        const val = Number.parseInt(takeValue(), 10);
        if (!Number.isInteger(val) || val < 0 || val > 65535) {
          throw new Error('Invalid --port value (expected 0-65535)');
        }
        opts.port = val;
        break;
      }
      case '--db':
        opts.db = takeValue();
        break;
      case '--token':
        opts.token = takeValue();
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

export function runInit({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  dbPath = getDefaultDbPath(),
  token = '',
  configPath = getDefaultConfigPath(),
} = {}) {
  const existing = readConfigFile(configPath) || {};
  const finalToken =
    (typeof token === 'string' && token.trim()) ||
    (typeof existing.token === 'string' && existing.token.trim()) ||
    crypto.randomBytes(24).toString('hex');

  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `http://${displayHost}:${port}`;
  const user =
    (typeof existing.user === 'string' && existing.user.trim()) ||
    process.env.SAFA_MESH_USER ||
    os.userInfo().username ||
    'user';

  const configDir = path.dirname(path.resolve(configPath));
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const nextConfig = {
    ...existing,
    url,
    user,
    token: finalToken,
  };
  fs.writeFileSync(configPath, JSON.stringify(nextConfig, null, 2) + '\n', {
    mode: 0o600,
  });
  // `mode` only applies when the file is created; tighten a pre-existing
  // world-readable config now that it holds the bearer token.
  fs.chmodSync(configPath, 0o600);

  // Initialize database schema immediately
  const db = openDb(dbPath);
  db.close();

  return { configPath, dbPath, url, user, token: finalToken };
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: safa-hub [options]',
      '',
      'Options:',
      `  --host <addr>     Bind address (default: ${DEFAULT_HOST}, env: SAFA_HUB_HOST)`,
      `  --port <port>     Bind port (default: ${DEFAULT_PORT}, env: SAFA_HUB_PORT)`,
      `  --db <path>       SQLite database path (default: ~/.config/safa-mesh/hub.db)`,
      '  --token <secret>  Bearer auth token (env: SAFA_HUB_TOKEN / SAFA_MESH_TOKEN or config.json;',
      '                    prefer those: command-line arguments are visible to other users via ps)',
      '  --init            Initialize SQLite DB and ~/.config/safa-mesh/config.json with a token',
      '  -h, --help        Show this help message',
      '',
    ].join('\n')
  );
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`safa-hub: ${err.message}\n`);
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.init) {
    const info = runInit({
      host: opts.host,
      port: opts.port,
      dbPath: opts.db,
      token: opts.token,
    });
    process.stdout.write(
      [
        'Initialized Safa Mesh Hub:',
        `  Config: ${info.configPath}`,
        `  DB:     ${info.dbPath}`,
        `  URL:    ${info.url}`,
        `  User:   ${info.user}`,
        `  Token:  ${info.token}`,
        '',
        `Start with: safa-hub --host ${opts.host} --port ${opts.port} --db "${info.dbPath}"`,
        '',
      ].join('\n')
    );
    process.exit(0);
  }

  let token = opts.token;
  if (!token) {
    const cfg = readConfigFile();
    if (cfg && typeof cfg.token === 'string' && cfg.token.trim()) {
      token = cfg.token.trim();
    }
  }
  if (!token) {
    process.stderr.write(
      'safa-hub: missing bearer token. Pass --token <secret>, set SAFA_MESH_TOKEN, or run `safa-hub --init`.\n'
    );
    process.exit(1);
  }

  const hub = createHub({
    host: opts.host,
    port: opts.port,
    dbPath: opts.db,
    token,
  });

  const info = await hub.listen();
  process.stdout.write(
    `safa-hub v${HUB_VERSION} listening on ${info.url} (ws: ${info.wsUrl}, db: ${opts.db})\n`
  );

  const shutdown = async () => {
    await hub.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entryHref = pathToFileURL(fs.realpathSync(process.argv[1])).href;
    const selfHref = pathToFileURL(fs.realpathSync(new URL(import.meta.url))).href;
    return entryHref === selfHref;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    process.stderr.write(`safa-hub fatal error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
