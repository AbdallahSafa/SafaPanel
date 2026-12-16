import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const CONTEXT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
export const VALID_MESSAGE_STATES = new Set(['unread', 'delivered', 'read', 'dismissed']);
// Owner handles and terminal addresses are joined as `${owner}/${terminal}` and
// listed comma-separated in message filters, so neither may contain `/`, `,`,
// whitespace, or control characters (a `machine/t7` terminal is still allowed).
export const OWNER_RE = /^[^\s/,\p{Cc}]{1,64}$/u;
export const TERMINAL_RE = /^[^\s,\p{Cc}]{1,128}$/u;
const MAX_FILTER_VALUES = 32;

export function isValidOwner(owner) {
  return typeof owner === 'string' && OWNER_RE.test(owner);
}

export function isValidTerminal(terminal) {
  return typeof terminal === 'string' && TERMINAL_RE.test(terminal);
}

export function isValidChannelId(id) {
  return typeof id === 'string' && CHANNEL_ID_RE.test(id);
}

export function isValidContextKey(key) {
  return typeof key === 'string' && CONTEXT_KEY_RE.test(key);
}

export function slugifyChannelId(title) {
  const base = String(title ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_]+$/, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48)
    .replace(/[-_]+$/, '');
  if (base && CHANNEL_ID_RE.test(base)) {
    return base;
  }
  return `ch-${crypto.randomBytes(4).toString('hex')}`;
}

export function normalizeTags(tags) {
  if (tags === undefined || tags === null) return [];
  let list = [];
  if (Array.isArray(tags)) {
    list = tags;
  } else if (typeof tags === 'string') {
    const trimmed = tags.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = trimmed.split(',');
      }
    } else {
      list = trimmed.split(',');
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item ?? '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function parseTagsJson(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function formatChannel(row) {
  if (!row) return null;
  const ch = {
    id: row.id,
    title: row.title,
    description: row.description,
    archived: Boolean(row.archived),
    created_by: row.created_by,
    created_at: row.created_at,
  };
  if (row.member_count !== undefined) ch.member_count = Number(row.member_count);
  if (row.context_count !== undefined) ch.context_count = Number(row.context_count);
  if (row.unread_count !== undefined) ch.unread_count = Number(row.unread_count);
  return ch;
}

function formatContextEntry(row) {
  if (!row) return null;
  return {
    channel_id: row.channel_id,
    key: row.key,
    title: row.title,
    content: row.content,
    tags: parseTagsJson(row.tags),
    pinned: Boolean(row.pinned),
    version: row.version,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

function formatRevision(row) {
  if (!row) return null;
  return {
    id: row.id,
    channel_id: row.channel_id,
    key: row.key,
    version: row.version,
    content: row.content,
    summary: row.summary,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

function formatMember(row) {
  if (!row) return null;
  return {
    channel_id: row.channel_id,
    member_id: row.member_id,
    owner: row.owner,
    terminal: row.terminal,
    name: row.name,
    role: row.role,
    status: row.status,
    branch: row.branch,
    doing: row.doing,
    last_seen: row.last_seen,
  };
}

function formatMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    channel_id: row.channel_id,
    from_user: row.from_user,
    from_agent: row.from_agent,
    from_name: row.from_name,
    to_target: row.to_target,
    body: row.body,
    reply_to: row.reply_to ?? null,
    state: row.state,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function formatClaim(row) {
  if (!row) return null;
  return {
    channel_id: row.channel_id,
    scope: row.scope,
    owner: row.owner,
    agent: row.agent,
    note: row.note,
    updated_at: row.updated_at,
  };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  channel_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  terminal TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'dev',
  status TEXT NOT NULL DEFAULT 'idle',
  branch TEXT NOT NULL DEFAULT '',
  doing TEXT NOT NULL DEFAULT '',
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (channel_id, member_id),
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_members_owner ON members(owner);

CREATE TABLE IF NOT EXISTS context_entries (
  channel_id TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, key),
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS context_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_context_revisions_lookup
  ON context_revisions(channel_id, key, version);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  from_user TEXT NOT NULL,
  from_agent TEXT NOT NULL,
  from_name TEXT NOT NULL,
  to_target TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to TEXT,
  state TEXT NOT NULL DEFAULT 'unread',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_created
  ON messages(channel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS claims (
  channel_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  owner TEXT NOT NULL,
  agent TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, scope),
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
);
`;

export function openDb(dbPath = ':memory:') {
  if (dbPath && dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const sqlite = new DatabaseSync(dbPath);
  // busy_timeout first so even the WAL switch waits out a concurrent writer
  // (e.g. `safa-hub --init` racing a running hub) instead of throwing SQLITE_BUSY.
  sqlite.exec('PRAGMA busy_timeout = 5000;');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') {
    sqlite.exec('PRAGMA journal_mode = WAL;');
    sqlite.exec('PRAGMA synchronous = NORMAL;');
  }
  sqlite.exec(SCHEMA_SQL);

  function inTransaction(fn) {
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      sqlite.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  // Prepared statements
  const stmts = {
    listChannelsAll: sqlite.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM members m WHERE m.channel_id = c.id) AS member_count,
        (SELECT COUNT(*) FROM context_entries e WHERE e.channel_id = c.id) AS context_count,
        (SELECT COUNT(*) FROM messages msg WHERE msg.channel_id = c.id AND msg.state = 'unread') AS unread_count
      FROM channels c
      ORDER BY c.created_at ASC, c.id ASC
    `),
    listChannelsActive: sqlite.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM members m WHERE m.channel_id = c.id) AS member_count,
        (SELECT COUNT(*) FROM context_entries e WHERE e.channel_id = c.id) AS context_count,
        (SELECT COUNT(*) FROM messages msg WHERE msg.channel_id = c.id AND msg.state = 'unread') AS unread_count
      FROM channels c
      WHERE c.archived = 0
      ORDER BY c.created_at ASC, c.id ASC
    `),
    getChannel: sqlite.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM members m WHERE m.channel_id = c.id) AS member_count,
        (SELECT COUNT(*) FROM context_entries e WHERE e.channel_id = c.id) AS context_count,
        (SELECT COUNT(*) FROM messages msg WHERE msg.channel_id = c.id AND msg.state = 'unread') AS unread_count
      FROM channels c
      WHERE c.id = ?
    `),
    channelExists: sqlite.prepare('SELECT 1 AS ok FROM channels WHERE id = ?'),
    insertChannel: sqlite.prepare(`
      INSERT INTO channels (id, title, description, archived, created_by, created_at)
      VALUES (?, ?, ?, 0, ?, ?)
    `),
    updateChannel: sqlite.prepare(`
      UPDATE channels
      SET title = ?, description = ?, archived = ?
      WHERE id = ?
    `),
    deleteChannel: sqlite.prepare('DELETE FROM channels WHERE id = ?'),

    listMembers: sqlite.prepare(`
      SELECT * FROM members
      WHERE channel_id = ?
      ORDER BY owner ASC, name ASC, terminal ASC
    `),
    getOwnerChannels: sqlite.prepare(`
      SELECT DISTINCT channel_id FROM members WHERE owner = ?
    `),
    deleteMembersByOwner: sqlite.prepare('DELETE FROM members WHERE owner = ?'),
    upsertMember: sqlite.prepare(`
      INSERT OR REPLACE INTO members
        (channel_id, member_id, owner, terminal, name, role, status, branch, doing, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),

    listContext: sqlite.prepare(`
      SELECT * FROM context_entries
      WHERE channel_id = ?
      ORDER BY pinned DESC, updated_at DESC, key ASC
    `),
    getContext: sqlite.prepare(`
      SELECT * FROM context_entries
      WHERE channel_id = ? AND key = ?
    `),
    insertContext: sqlite.prepare(`
      INSERT INTO context_entries
        (channel_id, key, title, content, tags, pinned, version, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateContext: sqlite.prepare(`
      UPDATE context_entries
      SET title = ?, content = ?, tags = ?, pinned = ?, version = ?, updated_by = ?, updated_at = ?
      WHERE channel_id = ? AND key = ?
    `),
    deleteContext: sqlite.prepare(`
      DELETE FROM context_entries WHERE channel_id = ? AND key = ?
    `),
    insertRevision: sqlite.prepare(`
      INSERT INTO context_revisions
        (channel_id, key, version, content, summary, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `),
    listRevisions: sqlite.prepare(`
      SELECT * FROM context_revisions
      WHERE channel_id = ? AND key = ?
      ORDER BY version DESC, id DESC
    `),
    deleteRevisions: sqlite.prepare(`
      DELETE FROM context_revisions WHERE channel_id = ? AND key = ?
    `),

    insertMessage: sqlite.prepare(`
      INSERT INTO messages
        (id, channel_id, from_user, from_agent, from_name, to_target, body, reply_to, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?)
    `),
    getMessage: sqlite.prepare(`
      SELECT * FROM messages WHERE channel_id = ? AND id = ?
    `),
    updateMessageState: sqlite.prepare(`
      UPDATE messages SET state = ?, updated_at = ? WHERE channel_id = ? AND id = ?
    `),

    listClaims: sqlite.prepare(`
      SELECT * FROM claims
      WHERE channel_id = ?
      ORDER BY updated_at DESC, scope ASC
    `),
    upsertClaim: sqlite.prepare(`
      INSERT OR REPLACE INTO claims
        (channel_id, scope, owner, agent, note, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    deleteClaim: sqlite.prepare(`
      DELETE FROM claims WHERE channel_id = ? AND scope = ?
    `),
  };

  function channelExists(id) {
    return Boolean(stmts.channelExists.get(id));
  }

  function listChannels({ includeArchived = false } = {}) {
    const rows = includeArchived
      ? stmts.listChannelsAll.all()
      : stmts.listChannelsActive.all();
    return rows.map(formatChannel);
  }

  function getChannel(id) {
    return formatChannel(stmts.getChannel.get(id));
  }

  function createChannel({ id, title, description = '', created_by = 'unknown' }) {
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    if (!cleanTitle) {
      const err = new Error('Channel title is required');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }

    let channelId;
    if (id !== undefined && id !== null && id !== '') {
      if (!isValidChannelId(id)) {
        const err = new Error(
          'Channel id must match /^[a-z0-9][a-z0-9_-]{0,47}$/'
        );
        err.code = 'validation_error';
        err.status = 400;
        throw err;
      }
      channelId = id;
    } else {
      channelId = slugifyChannelId(cleanTitle);
    }

    if (channelExists(channelId)) {
      const err = new Error(`Channel '${channelId}' already exists`);
      err.code = 'conflict';
      err.status = 409;
      throw err;
    }

    const now = Date.now();
    const cleanDesc = typeof description === 'string' ? description : '';
    const cleanCreatedBy =
      typeof created_by === 'string' && created_by.trim()
        ? created_by.trim()
        : 'unknown';

    stmts.insertChannel.run(channelId, cleanTitle, cleanDesc, cleanCreatedBy, now);
    return {
      id: channelId,
      title: cleanTitle,
      description: cleanDesc,
      archived: false,
      created_by: cleanCreatedBy,
      created_at: now,
    };
  }

  function updateChannel(id, { title, description, archived }) {
    const existing = stmts.getChannel.get(id);
    if (!existing) return null;

    const nextTitle =
      title !== undefined ? String(title).trim() : existing.title;
    if (!nextTitle) {
      const err = new Error('Channel title cannot be empty');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    const nextDescription =
      description !== undefined ? String(description) : existing.description;
    const nextArchived =
      archived !== undefined ? (archived ? 1 : 0) : existing.archived;

    stmts.updateChannel.run(nextTitle, nextDescription, nextArchived, id);
    return getChannel(id);
  }

  function deleteChannel(id) {
    const res = stmts.deleteChannel.run(id);
    return res.changes > 0;
  }

  function listMembers(channelId) {
    return stmts.listMembers.all(channelId).map(formatMember);
  }

  function replacePresence({ owner, agents }) {
    const cleanOwner = typeof owner === 'string' ? owner.trim() : '';
    if (!cleanOwner) {
      const err = new Error('owner is required');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    if (!isValidOwner(cleanOwner)) {
      const err = new Error(
        'owner must be 1-64 characters without whitespace, "/" or ","'
      );
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    if (!Array.isArray(agents)) {
      const err = new Error('agents must be an array');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }

    const now = Date.now();
    return inTransaction(() => {
      const affected = new Set();
      for (const row of stmts.getOwnerChannels.all(cleanOwner)) {
        affected.add(row.channel_id);
      }

      stmts.deleteMembersByOwner.run(cleanOwner);

      let inserted = 0;
      for (const agent of agents) {
        if (!agent || typeof agent !== 'object') continue;
        const channelId =
          typeof agent.channel_id === 'string' ? agent.channel_id.trim() : '';
        const terminal =
          typeof agent.terminal === 'string' ? agent.terminal.trim() : '';
        if (!channelId || !isValidTerminal(terminal)) continue;
        if (!channelExists(channelId)) continue;

        const memberId = `${cleanOwner}/${terminal}`;
        const name =
          typeof agent.name === 'string' && agent.name.trim()
            ? agent.name.trim()
            : terminal;
        const role =
          typeof agent.role === 'string' && agent.role.trim()
            ? agent.role.trim()
            : 'dev';
        const status =
          typeof agent.status === 'string' && agent.status.trim()
            ? agent.status.trim()
            : 'idle';
        const branch = typeof agent.branch === 'string' ? agent.branch : '';
        const doing = typeof agent.doing === 'string' ? agent.doing : '';

        stmts.upsertMember.run(
          channelId,
          memberId,
          cleanOwner,
          terminal,
          name,
          role,
          status,
          branch,
          doing,
          now
        );
        affected.add(channelId);
        inserted += 1;
      }

      return {
        owner: cleanOwner,
        channel_ids: [...affected].sort(),
        count: inserted,
      };
    });
  }

  function listContext(channelId, { tag } = {}) {
    const entries = stmts.listContext.all(channelId).map(formatContextEntry);
    if (tag) {
      return entries.filter((e) => e.tags.includes(tag));
    }
    return entries;
  }

  function getContext(channelId, key) {
    const row = stmts.getContext.get(channelId, key);
    if (!row) return null;
    const entry = formatContextEntry(row);
    const revisions = stmts.listRevisions
      .all(channelId, key)
      .map(formatRevision);
    return { entry, revisions };
  }

  function upsertContext(
    channelId,
    key,
    { title, content, tags, pinned, summary = '', updated_by = 'unknown' }
  ) {
    if (!isValidContextKey(key)) {
      const err = new Error(
        'Context key must be 1-128 non-whitespace identifier characters'
      );
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    if (typeof content !== 'string') {
      const err = new Error('content must be a string');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    const cleanUpdatedBy =
      typeof updated_by === 'string' && updated_by.trim()
        ? updated_by.trim()
        : 'unknown';
    const cleanSummary = typeof summary === 'string' ? summary : '';
    const now = Date.now();

    return inTransaction(() => {
      const existingRow = stmts.getContext.get(channelId, key);
      let entry;
      if (existingRow) {
        const existing = formatContextEntry(existingRow);
        const nextVersion = existing.version + 1;
        const nextTitle =
          title !== undefined && String(title).trim()
            ? String(title).trim()
            : existing.title;
        const nextTags =
          tags !== undefined ? normalizeTags(tags) : existing.tags;
        const nextPinned =
          pinned !== undefined ? Boolean(pinned) : existing.pinned;

        stmts.updateContext.run(
          nextTitle,
          content,
          JSON.stringify(nextTags),
          nextPinned ? 1 : 0,
          nextVersion,
          cleanUpdatedBy,
          now,
          channelId,
          key
        );
        stmts.insertRevision.run(
          channelId,
          key,
          nextVersion,
          content,
          cleanSummary,
          cleanUpdatedBy,
          now
        );
        entry = {
          channel_id: channelId,
          key,
          title: nextTitle,
          content,
          tags: nextTags,
          pinned: nextPinned,
          version: nextVersion,
          updated_by: cleanUpdatedBy,
          updated_at: now,
        };
      } else {
        const nextTitle =
          title !== undefined && String(title).trim()
            ? String(title).trim()
            : key;
        const nextTags = normalizeTags(tags);
        const nextPinned = Boolean(pinned);

        stmts.insertContext.run(
          channelId,
          key,
          nextTitle,
          content,
          JSON.stringify(nextTags),
          nextPinned ? 1 : 0,
          1,
          cleanUpdatedBy,
          now
        );
        stmts.insertRevision.run(
          channelId,
          key,
          1,
          content,
          cleanSummary,
          cleanUpdatedBy,
          now
        );
        entry = {
          channel_id: channelId,
          key,
          title: nextTitle,
          content,
          tags: nextTags,
          pinned: nextPinned,
          version: 1,
          updated_by: cleanUpdatedBy,
          updated_at: now,
        };
      }
      return entry;
    });
  }

  function deleteContext(channelId, key) {
    return inTransaction(() => {
      const res = stmts.deleteContext.run(channelId, key);
      if (res.changes > 0) {
        stmts.deleteRevisions.run(channelId, key);
        return true;
      }
      return false;
    });
  }

  function listMessages(channelId, { to, state, limit = 50 } = {}) {
    const clauses = ['channel_id = ?'];
    const params = [channelId];

    if (to) {
      const targets = [
        ...new Set(
          String(to)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        ),
      ];
      if (targets.length > MAX_FILTER_VALUES) {
        const err = new Error(`At most ${MAX_FILTER_VALUES} 'to' targets may be given`);
        err.code = 'validation_error';
        err.status = 400;
        throw err;
      }
      if (targets.length === 1) {
        clauses.push('to_target = ?');
        params.push(targets[0]);
      } else if (targets.length > 1) {
        clauses.push(`to_target IN (${targets.map(() => '?').join(', ')})`);
        params.push(...targets);
      }
    }

    if (state) {
      const states = String(state)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const st of states) {
        if (!VALID_MESSAGE_STATES.has(st)) {
          const err = new Error(
            `Invalid message state '${st}'. Must be one of: unread, delivered, read, dismissed`
          );
          err.code = 'validation_error';
          err.status = 400;
          throw err;
        }
      }
      if (states.length === 1) {
        clauses.push('state = ?');
        params.push(states[0]);
      } else if (states.length > 1) {
        clauses.push(`state IN (${states.map(() => '?').join(', ')})`);
        params.push(...states);
      }
    }

    let safeLimit = Number.parseInt(String(limit ?? 50), 10);
    if (!Number.isFinite(safeLimit) || safeLimit < 1) safeLimit = 50;
    if (safeLimit > 500) safeLimit = 500;
    params.push(safeLimit);

    const sql = `
      SELECT * FROM messages
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `;
    return sqlite.prepare(sql).all(...params).map(formatMessage);
  }

  function createMessage(
    channelId,
    { from_user, from_agent = 'human', from_name, to_target, body, reply_to = null }
  ) {
    const cleanFromUser =
      typeof from_user === 'string' ? from_user.trim() : '';
    const cleanToTarget =
      typeof to_target === 'string' ? to_target.trim() : '';
    const cleanBody = typeof body === 'string' ? body : '';

    if (!cleanFromUser) {
      const err = new Error('from_user is required');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    if (!cleanToTarget) {
      const err = new Error('to_target is required');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    if (!cleanBody.trim()) {
      const err = new Error('body is required');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }

    const cleanFromAgent =
      typeof from_agent === 'string' && from_agent.trim()
        ? from_agent.trim()
        : 'human';
    const cleanFromName =
      typeof from_name === 'string' && from_name.trim()
        ? from_name.trim()
        : cleanFromUser;
    const cleanReplyTo =
      typeof reply_to === 'string' && reply_to.trim() ? reply_to.trim() : null;

    const id = `msg_${crypto.randomBytes(8).toString('hex')}`;
    const now = Date.now();
    stmts.insertMessage.run(
      id,
      channelId,
      cleanFromUser,
      cleanFromAgent,
      cleanFromName,
      cleanToTarget,
      cleanBody,
      cleanReplyTo,
      now,
      now
    );

    return {
      id,
      channel_id: channelId,
      from_user: cleanFromUser,
      from_agent: cleanFromAgent,
      from_name: cleanFromName,
      to_target: cleanToTarget,
      body: cleanBody,
      reply_to: cleanReplyTo,
      state: 'unread',
      created_at: now,
      updated_at: now,
    };
  }

  function updateMessageState(channelId, msgId, state) {
    if (typeof state !== 'string' || !VALID_MESSAGE_STATES.has(state)) {
      const err = new Error(
        'state must be one of: unread, delivered, read, dismissed'
      );
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    const existing = stmts.getMessage.get(channelId, msgId);
    if (!existing) return null;

    const now = Date.now();
    stmts.updateMessageState.run(state, now, channelId, msgId);
    return formatMessage(stmts.getMessage.get(channelId, msgId));
  }

  function listClaims(channelId) {
    return stmts.listClaims.all(channelId).map(formatClaim);
  }

  function upsertClaim(channelId, { scope, owner, agent, note = '' }) {
    const cleanScope = typeof scope === 'string' ? scope.trim() : '';
    const cleanOwner = typeof owner === 'string' ? owner.trim() : '';
    const cleanAgent = typeof agent === 'string' ? agent.trim() : '';
    if (!cleanScope || !cleanOwner || !cleanAgent) {
      const err = new Error('scope, owner, and agent are required');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    const cleanNote = typeof note === 'string' ? note : '';
    const now = Date.now();
    stmts.upsertClaim.run(
      channelId,
      cleanScope,
      cleanOwner,
      cleanAgent,
      cleanNote,
      now
    );
    return {
      channel_id: channelId,
      scope: cleanScope,
      owner: cleanOwner,
      agent: cleanAgent,
      note: cleanNote,
      updated_at: now,
    };
  }

  function deleteClaim(channelId, scope) {
    const cleanScope = typeof scope === 'string' ? scope.trim() : '';
    if (!cleanScope) {
      const err = new Error('scope is required');
      err.code = 'validation_error';
      err.status = 400;
      throw err;
    }
    const res = stmts.deleteClaim.run(channelId, cleanScope);
    return res.changes > 0;
  }

  function getSnapshot(channelId) {
    const channel = getChannel(channelId);
    if (!channel) return null;
    return {
      channel,
      members: listMembers(channelId),
      context: listContext(channelId),
      messages: listMessages(channelId, { limit: 100 }),
      claims: listClaims(channelId),
    };
  }

  function exportMarkdown(channelId) {
    const channel = getChannel(channelId);
    if (!channel) return null;

    const entries = listContext(channelId);
    const claims = listClaims(channelId);
    const pinned = entries.filter((e) => e.pinned);
    const regular = entries.filter((e) => !e.pinned);

    const lines = [];
    lines.push(`# ${channel.title} (\`${channel.id}\`)`);
    lines.push('');
    if (channel.description) {
      lines.push(channel.description);
      lines.push('');
    }

    const renderEntry = (entry) => {
      lines.push(`### ${entry.title} (\`${entry.key}\`)`);
      const meta = [
        `v${entry.version}`,
        `updated by ${entry.updated_by}`,
        new Date(entry.updated_at).toISOString(),
      ];
      if (entry.tags.length > 0) {
        meta.push(`tags: ${entry.tags.map((t) => `\`${t}\``).join(', ')}`);
      }
      lines.push(`_${meta.join(' · ')}_`);
      lines.push('');
      lines.push(entry.content);
      lines.push('');
    };

    if (entries.length === 0) {
      lines.push('_No shared context notes yet._');
      lines.push('');
    } else {
      if (pinned.length > 0) {
        lines.push('## Pinned Context');
        lines.push('');
        for (const entry of pinned) renderEntry(entry);
      }
      if (regular.length > 0) {
        lines.push('## Shared Context');
        lines.push('');
        for (const entry of regular) renderEntry(entry);
      }
    }

    if (claims.length > 0) {
      lines.push('## Active Claims');
      lines.push('');
      for (const c of claims) {
        const notePart = c.note ? ` — ${c.note}` : '';
        lines.push(`- \`${c.scope}\` (${c.agent})${notePart}`);
      }
      lines.push('');
    }

    return lines.join('\n').trimEnd() + '\n';
  }

  function close() {
    sqlite.close();
  }

  return {
    sqlite,
    channelExists,
    listChannels,
    getChannel,
    createChannel,
    updateChannel,
    deleteChannel,
    listMembers,
    replacePresence,
    listContext,
    getContext,
    upsertContext,
    deleteContext,
    listMessages,
    createMessage,
    updateMessageState,
    listClaims,
    upsertClaim,
    deleteClaim,
    getSnapshot,
    exportMarkdown,
    close,
  };
}
