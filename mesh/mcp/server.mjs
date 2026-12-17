import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  loadConfig,
  resolveAuthorizedChannel,
  resolveIdentity,
} from "./identity.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = {
  name: "safa-mesh",
  version: "0.1.0",
};
const HTTP_TIMEOUT_MS = 15_000;
const INBOX_LIMIT = 100;
// Mirrors CONTEXT_KEY_RE in mesh/hub/db.mjs. Checked before the key reaches a
// URL: "." or ".." would otherwise be resolved as dot-segments by fetch and hit
// a different hub route.
export const CONTEXT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

export const TOOLS = [
  {
    name: "mesh_status",
    description:
      "Check this Herdr terminal's Safa Mesh link status, resolved identity, linked channels, and hub configuration. Always callable even when unlinked.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "mesh_roster",
    description:
      "List linked agents currently participating in a Safa Mesh channel along with all active file/subsystem claims.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description:
            "Optional channel slug (defaults to this terminal's first linked channel). Must be a channel this terminal is linked to.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_context_list",
    description:
      "List shared context notes in a Safa Mesh channel (keys, titles, tags, pinned state, version, updated_by, updated_at).",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description:
            "Optional channel slug (defaults to this terminal's first linked channel).",
        },
        tag: {
          type: "string",
          description: "Optional tag filter to return only context notes carrying this tag.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_context_read",
    description:
      "Read the full content (and optional revision history) of a shared context note by key.",
    inputSchema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "Context note key/slug (e.g. 'api-contract').",
        },
        channel: {
          type: "string",
          description:
            "Optional channel slug (defaults to this terminal's first linked channel).",
        },
        include_revisions: {
          type: "boolean",
          description: "If true, include historical revisions of this note.",
        },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "mesh_context_write",
    description:
      "Create or update a shared context note in a Safa Mesh channel. Increments version and appends a revision.",
    inputSchema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "Context note key/slug (e.g. 'api-contract').",
        },
        title: {
          type: "string",
          description: "Human-readable title for the note.",
        },
        content: {
          type: "string",
          description: "Full Markdown/text content of the note.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of string tags.",
        },
        pinned: {
          type: "boolean",
          description: "Whether to pin this note near the top of the channel.",
        },
        summary: {
          type: "string",
          description: "Optional short change summary recorded on the revision.",
        },
        channel: {
          type: "string",
          description:
            "Optional channel slug (defaults to this terminal's first linked channel).",
        },
      },
      required: ["key", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "mesh_send",
    description:
      "Send a message to the Safa Mesh channel. Targets can be 'all', 'user:<handle>', or '<owner>/<terminal>'.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description:
            "Recipient target: 'all', 'user:<handle>', or '<owner>/<terminal>' (e.g. 'partner/t4').",
        },
        message: {
          type: "string",
          description: "Message body text.",
        },
        reply_to: {
          type: "string",
          description: "Optional message ID this message replies to.",
        },
        channel: {
          type: "string",
          description:
            "Optional channel slug (defaults to this terminal's first linked channel).",
        },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
  },
  {
    name: "mesh_inbox",
    description:
      "List messages in the channel addressed to this agent, 'user:<me>', or 'all' (excluding self-sent unless requested). Optionally mark messages addressed to this agent as read.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description:
            "Optional channel slug (defaults to this terminal's first linked channel).",
        },
        include_read: {
          type: "boolean",
          description: "If true, include already-read messages as well as unread/delivered.",
        },
        mark_read: {
          type: "boolean",
          description:
            "If true, transition returned unread/delivered messages addressed to this agent to 'read'.",
        },
        include_self: {
          type: "boolean",
          description: "If true, include messages sent by this agent itself.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mesh_claim",
    description:
      "Set or release a soft ownership claim on a file path, glob, or subsystem scope so collaborators avoid editing conflicts.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description: "File, glob, or subsystem scope (e.g. 'src/auth/*' or 'api/session').",
        },
        note: {
          type: "string",
          description: "Optional note explaining what you are working on in this scope.",
        },
        release: {
          type: "boolean",
          description: "If true, release the claim on this scope instead of claiming it.",
        },
        channel: {
          type: "string",
          description:
            "Optional channel slug (defaults to this terminal's first linked channel).",
        },
      },
      required: ["scope"],
      additionalProperties: false,
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

function textOk(data) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function textError(message) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: String(message),
      },
    ],
  };
}

function normalizeTags(raw) {
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((t) => String(t).trim()).filter(Boolean);
      }
    } catch {
      return raw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
    }
  }
  return [];
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  return {
    ...entry,
    tags: normalizeTags(entry.tags),
    pinned: Boolean(entry.pinned),
  };
}

/**
 * Strip a bearer token (and any URL credentials/query) from text that is about
 * to be shown to an agent, so a misbehaving hub or proxy echoing the
 * Authorization header can never leak the shared secret into a transcript.
 */
export function redactSecrets(text, token) {
  let out = String(text ?? "");
  if (typeof token === "string" && token.length >= 4) {
    out = out.split(token).join("[REDACTED]");
  }
  return out.replace(/(Bearer\s+)\S+/gi, "$1[REDACTED]");
}

export function displayHubUrl(rawUrl) {
  if (!rawUrl) return rawUrl;
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return String(rawUrl).replace(/\/\/[^/@]*@/, "//").replace(/[?#].*$/, "");
  }
}

async function hubRequest(config, method, apiPath, body) {
  if (!config.url) {
    throw new Error(
      "Safa Mesh hub URL is not configured. Configure it in SafaPanel (PAIR tab) or ~/.config/safa-mesh/config.json."
    );
  }
  if (!config.token) {
    throw new Error(
      "Safa Mesh bearer token is not configured. Save it in SafaPanel (Keychain), ~/.config/safa-mesh/config.json, or SAFA_MESH_TOKEN."
    );
  }

  const url = `${config.url}${apiPath}`;
  const headers = {
    Authorization: `Bearer ${config.token}`,
    Accept: "application/json",
  };
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  };

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new Error(
      `Failed to reach Safa Mesh hub at ${displayHubUrl(config.url)}: ${err?.message ?? err}`
    );
  }

  const rawText = await res.text();
  let parsed = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const apiMsg =
      parsed?.error?.message ||
      parsed?.message ||
      rawText.slice(0, 300) ||
      res.statusText ||
      "Request failed";
    const code = parsed?.error?.code ? ` [${parsed.error.code}]` : "";
    throw new Error(`Hub error (HTTP ${res.status}${code}): ${apiMsg}`);
  }

  return parsed ?? {};
}

export function createMcpHandler(options = {}) {
  const getConfig = options.loadConfig ?? (() => loadConfig({ env: options.env }));
  // The terminal this process lives in never changes, but finding it by walking
  // parent PIDs costs one `hc get` per live terminal (Codex strips HC_TERMINAL_ID
  // from MCP server envs). Remember it; labels are still re-read on every call so
  // unlinking takes effect immediately.
  let cachedTerminal = null;
  const getIdentity =
    options.resolveIdentity ??
    ((config) => {
      const identity = resolveIdentity({
        env: options.env,
        exec: options.exec,
        hcBin: options.hcBin,
        config,
        terminalHint: cachedTerminal,
      });
      if (identity.terminal) cachedTerminal = identity.terminal;
      return identity;
    });
  const requestHub = options.hubRequest ?? hubRequest;

  async function callTool(name, args = {}) {
    const config = getConfig();
    try {
      return await callToolInner(name, args, config);
    } catch (err) {
      return textError(redactSecrets(err?.message ?? String(err), config?.token));
    }
  }

  async function callToolInner(name, args, config) {
    const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const identity = getIdentity(config);

    if (name === "mesh_status") {
      return textOk({
        linked: identity.linked,
        user: identity.user,
        terminal: identity.terminal,
        agentName: identity.agentName,
        role: identity.role,
        branch: identity.branch,
        channels: identity.channels,
        defaultChannel: identity.defaultChannel,
        inherited_from: identity.inheritedFrom ?? null,
        memberId: identity.memberId,
        hubUrl: displayHubUrl(identity.hubUrl),
        configured: Boolean(config.url && config.token),
      });
    }

    // Strict opt-in and channel membership check for every other tool
    const auth = resolveAuthorizedChannel(identity, safeArgs.channel);
    if (!auth.ok) {
      return textError(auth.message);
    }
    const channel = auth.channel;
    const chEnc = encodeURIComponent(channel);
    const memberId = identity.memberId || `${identity.user}/${identity.terminal ?? "unknown"}`;
    const authorTag = `${identity.user}/${identity.agentName || identity.terminal || "agent"}`;

    try {
      switch (name) {
        case "mesh_roster": {
          const snapshot = await requestHub(config, "GET", `/api/channels/${chEnc}/snapshot`);
          return textOk({
            channel: snapshot.channel ?? { id: channel },
            members: Array.isArray(snapshot.members) ? snapshot.members : [],
            claims: Array.isArray(snapshot.claims) ? snapshot.claims : [],
          });
        }

        case "mesh_context_list": {
          const data = await requestHub(config, "GET", `/api/channels/${chEnc}/context`);
          const rawEntries = Array.isArray(data.entries) ? data.entries : [];
          const tagFilter =
            typeof safeArgs.tag === "string" && safeArgs.tag.trim()
              ? safeArgs.tag.trim().toLowerCase()
              : null;

          const entries = rawEntries
            .map((e) => ({
              key: e.key,
              title: e.title,
              tags: normalizeTags(e.tags),
              pinned: Boolean(e.pinned),
              version: e.version,
              updated_by: e.updated_by,
              updated_at: e.updated_at,
            }))
            .filter((e) =>
              tagFilter ? e.tags.some((t) => t.toLowerCase() === tagFilter) : true
            );

          return textOk({ channel, entries });
        }

        case "mesh_context_read": {
          const key = typeof safeArgs.key === "string" ? safeArgs.key.trim() : "";
          if (!key) {
            return textError("Parameter 'key' is required and must be a non-empty string.");
          }
          if (!CONTEXT_KEY_RE.test(key)) {
            return textError(`Invalid context key "${key}". Keys must match ${CONTEXT_KEY_RE}.`);
          }
          const data = await requestHub(
            config,
            "GET",
            `/api/channels/${chEnc}/context/${encodeURIComponent(key)}`
          );
          const result = {
            channel,
            entry: normalizeEntry(data.entry ?? data),
          };
          if (safeArgs.include_revisions === true) {
            result.revisions = Array.isArray(data.revisions) ? data.revisions : [];
          }
          return textOk(result);
        }

        case "mesh_context_write": {
          const key = typeof safeArgs.key === "string" ? safeArgs.key.trim() : "";
          if (!key) {
            return textError("Parameter 'key' is required and must be a non-empty string.");
          }
          if (!CONTEXT_KEY_RE.test(key)) {
            return textError(`Invalid context key "${key}". Keys must match ${CONTEXT_KEY_RE}.`);
          }
          if (typeof safeArgs.content !== "string") {
            return textError("Parameter 'content' is required and must be a string.");
          }

          const payload = {
            content: safeArgs.content,
            updated_by: authorTag,
          };
          if (safeArgs.title !== undefined) payload.title = String(safeArgs.title);
          if (Array.isArray(safeArgs.tags)) {
            payload.tags = safeArgs.tags.map((t) => String(t).trim()).filter(Boolean);
          }
          if (typeof safeArgs.pinned === "boolean") payload.pinned = safeArgs.pinned;
          if (safeArgs.summary !== undefined) payload.summary = String(safeArgs.summary);

          const data = await requestHub(
            config,
            "PUT",
            `/api/channels/${chEnc}/context/${encodeURIComponent(key)}`,
            payload
          );
          return textOk({
            channel,
            entry: normalizeEntry(data.entry ?? data),
          });
        }

        case "mesh_send": {
          const to = typeof safeArgs.to === "string" ? safeArgs.to.trim() : "";
          const bodyText = typeof safeArgs.message === "string" ? safeArgs.message : "";
          if (!to) {
            return textError("Parameter 'to' is required (e.g. 'all', 'user:<handle>', or '<owner>/<terminal>').");
          }
          if (!bodyText.trim()) {
            return textError("Parameter 'message' is required and must be non-empty.");
          }

          const payload = {
            from_user: identity.user,
            from_agent: memberId,
            from_name: identity.agentName || identity.terminal || identity.user,
            to_target: to,
            body: bodyText,
          };
          if (typeof safeArgs.reply_to === "string" && safeArgs.reply_to.trim()) {
            payload.reply_to = safeArgs.reply_to.trim();
          }

          const data = await requestHub(
            config,
            "POST",
            `/api/channels/${chEnc}/messages`,
            payload
          );
          return textOk({
            channel,
            message: data.message ?? data,
          });
        }

        case "mesh_inbox": {
          const includeRead = safeArgs.include_read === true;
          const markRead = safeArgs.mark_read === true;
          const includeSelf = safeArgs.include_self === true;

          const userTarget = `user:${identity.user}`;
          // Filter on the hub: fetching the newest N channel messages and
          // filtering here silently dropped direct messages (including ones
          // from this user's other local agents) once N newer messages piled up.
          const query = new URLSearchParams({
            to: [memberId, userTarget, "all"].join(","),
            state: includeRead ? "unread,delivered,read" : "unread,delivered",
            limit: String(INBOX_LIMIT),
          });
          const data = await requestHub(
            config,
            "GET",
            `/api/channels/${chEnc}/messages?${query}`
          );
          const allMessages = Array.isArray(data.messages) ? data.messages : [];

          const matched = allMessages.filter((m) => {
            if (!m || typeof m !== "object") return false;
            const targetMatch =
              m.to_target === memberId ||
              m.to_target === userTarget ||
              m.to_target === "all";
            if (!targetMatch) return false;
            if (!includeSelf && m.from_agent === memberId) return false;
            if (m.state === "dismissed") return false;
            if (!includeRead && m.state === "read") return false;
            return true;
          });

          const markedRead = [];
          if (markRead) {
            for (let i = 0; i < matched.length; i++) {
              const msg = matched[i];
              if (
                msg.to_target === memberId &&
                (msg.state === "unread" || msg.state === "delivered") &&
                msg.id
              ) {
                const updated = await requestHub(
                  config,
                  "PATCH",
                  `/api/channels/${chEnc}/messages/${encodeURIComponent(msg.id)}`,
                  { state: "read" }
                );
                matched[i] = updated.message ?? { ...msg, state: "read" };
                markedRead.push(msg.id);
              }
            }
          }

          return textOk({
            channel,
            messages: matched,
            marked_read: markedRead,
          });
        }

        case "mesh_claim": {
          const scope = typeof safeArgs.scope === "string" ? safeArgs.scope.trim() : "";
          if (!scope) {
            return textError("Parameter 'scope' is required and must be a non-empty string.");
          }

          if (safeArgs.release === true) {
            await requestHub(
              config,
              "DELETE",
              `/api/channels/${chEnc}/claims?scope=${encodeURIComponent(scope)}`
            );
            return textOk({
              channel,
              released: true,
              scope,
              ok: true,
            });
          }

          const payload = {
            scope,
            owner: identity.user,
            agent: memberId,
            note: typeof safeArgs.note === "string" ? safeArgs.note : "",
          };
          const data = await requestHub(
            config,
            "PUT",
            `/api/channels/${chEnc}/claims`,
            payload
          );
          return textOk({
            channel,
            released: false,
            claim: data.claim ?? data,
          });
        }

        default:
          return textError(`Unknown tool: ${name}`);
      }
    } catch (err) {
      return textError(redactSecrets(err?.message ?? String(err), config?.token));
    }
  }

  /**
   * Handle a single parsed JSON-RPC 2.0 request object.
   * Returns a JSON-RPC 2.0 response object, or `null` for notifications.
   */
  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = msg.method;

    if (typeof method !== "string") {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" },
      };
    }

    // Notifications do not receive a response
    if (!hasId) {
      return null;
    }

    try {
      switch (method) {
        case "initialize": {
          const requested = msg.params?.protocolVersion;
          const protocolVersion =
            typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
              ? requested
              : DEFAULT_PROTOCOL_VERSION;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: {
                  listChanged: false,
                },
              },
              serverInfo: SERVER_INFO,
            },
          };
        }

        case "ping": {
          return { jsonrpc: "2.0", id, result: {} };
        }

        case "tools/list": {
          return {
            jsonrpc: "2.0",
            id,
            result: { tools: TOOLS },
          };
        }

        case "tools/call": {
          const toolName = msg.params?.name;
          const toolArgs = msg.params?.arguments ?? {};
          if (typeof toolName !== "string" || !TOOL_NAMES.has(toolName)) {
            return {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32602,
                message: `Unknown tool: ${String(toolName)}`,
              },
            };
          }
          const result = await callTool(toolName, toolArgs);
          return { jsonrpc: "2.0", id, result };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Method not found: ${method}`,
            },
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err?.message ?? "Internal error",
        },
      };
    }
  }

  return { handleMessage, callTool };
}

/**
 * Start reading newline-delimited JSON-RPC 2.0 messages from `input` and writing responses to `output`.
 * NEVER writes non-protocol logs to `output` (diagnostics go strictly to `stderr`).
 */
export function startStdioServer(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const { handleMessage } = createMcpHandler(options);

  let buffer = "";
  let pending = Promise.resolve();

  const writeResponse = (resp) => {
    if (!resp) return;
    output.write(`${JSON.stringify(resp)}\n`);
  };

  const processLine = async (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const resp = await handleMessage(msg);
    writeResponse(resp);
  };

  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      pending = pending.then(() => processLine(line)).catch((err) => {
        stderr.write(`[safa-mcp] unhandled error: ${err?.stack ?? err}\n`);
      });
    }
  });

  input.on("end", () => {
    if (buffer.trim()) {
      const remaining = buffer;
      buffer = "";
      pending = pending.then(() => processLine(remaining)).catch((err) => {
        stderr.write(`[safa-mcp] unhandled error: ${err?.stack ?? err}\n`);
      });
    }
  });

  input.on("error", (err) => {
    stderr.write(`[safa-mcp] stdin error: ${err?.message ?? err}\n`);
  });

  return {
    get pending() {
      return pending;
    },
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isMainModule()) {
  startStdioServer();
}
