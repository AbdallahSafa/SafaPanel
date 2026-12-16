import crypto from 'node:crypto';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024; // 8 MiB of unsent frames per client

export const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

// RFC 6455 Section 7.4: codes a peer may legitimately send in a close frame.
// 1004-1006 and 1015 are reserved and MUST NOT appear on the wire.
export function isValidCloseCode(code) {
  return (
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  );
}

export function timingSafeTokenEqual(expected, provided) {
  if (
    typeof expected !== 'string' ||
    typeof provided !== 'string' ||
    expected.length === 0 ||
    provided.length === 0
  ) {
    return false;
  }
  const hashA = crypto.createHash('sha256').update(expected).digest();
  const hashB = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^\s*Bearer\s+(\S+)\s*$/i);
  return match ? match[1] : null;
}

export function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(secWebSocketKey + WS_GUID)
    .digest('base64');
}

export function encodeFrame(opcode, payload = Buffer.alloc(0), fin = true) {
  const data = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return len === 0 ? header : Buffer.concat([header, data]);
}

export function encodeClosePayload(code = 1000, reason = '') {
  const reasonBuf = reason ? Buffer.from(String(reason), 'utf8') : Buffer.alloc(0);
  // RFC 6455: control frame payload max 125 bytes
  const truncated = reasonBuf.subarray(0, 123);
  const buf = Buffer.allocUnsafe(2 + truncated.length);
  buf.writeUInt16BE(code, 0);
  if (truncated.length > 0) truncated.copy(buf, 2);
  return buf;
}

function rejectUpgrade(socket, statusCode, statusText, body = '', extraHeaders = '') {
  try {
    if (!socket.destroyed && socket.writable) {
      const headers = [
        `HTTP/1.1 ${statusCode} ${statusText}`,
        'Connection: close',
        ...(body
          ? [
              'Content-Type: application/json; charset=utf-8',
              `Content-Length: ${Buffer.byteLength(body)}`,
            ]
          : []),
        ...(extraHeaders ? [extraHeaders] : []),
        '',
        '',
      ].join('\r\n');
      socket.resume();
      socket.end(headers + body, () => {
        if (!socket.destroyed) socket.destroy();
      });
    } else {
      socket.destroy();
    }
  } catch {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  }
}

export function attachWebSocketServer(
  httpServer,
  {
    path: wsPath = '/ws',
    token,
    maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
    heartbeatIntervalMs = 30000,
    maxBufferedBytes = DEFAULT_MAX_BUFFERED_BYTES,
    version = '0.1',
    onMessage,
    onConnect,
    onClose,
  } = {}
) {
  const clients = new Set();

  let heartbeatTimer = null;
  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      for (const client of clients) {
        if (!client.isAlive) {
          client.terminate();
          continue;
        }
        client.isAlive = false;
        client.ping();
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();
  }

  function createClient(socket) {
    let buffer = Buffer.alloc(0);
    let closed = false;
    let closeSent = false;
    let fragOpcode = null;
    let fragChunks = [];
    let fragBytes = 0;

    const client = {
      socket,
      isAlive: true,
      get readyState() {
        return closed ? 3 : 1;
      },
      sendRaw(frameBuf) {
        if (closed || socket.destroyed || !socket.writable) return false;
        try {
          socket.write(frameBuf);
        } catch {
          client.terminate();
          return false;
        }
        // A client that stops reading would otherwise make every broadcast
        // grow its unsent queue without bound.
        if (maxBufferedBytes > 0 && socket.writableLength > maxBufferedBytes) {
          client.terminate();
          return false;
        }
        return true;
      },
      sendText(text) {
        return client.sendRaw(encodeFrame(OPCODE.TEXT, text, true));
      },
      sendJson(obj) {
        return client.sendText(JSON.stringify(obj));
      },
      ping(payload = Buffer.alloc(0)) {
        return client.sendRaw(encodeFrame(OPCODE.PING, payload, true));
      },
      pong(payload = Buffer.alloc(0)) {
        return client.sendRaw(encodeFrame(OPCODE.PONG, payload, true));
      },
      close(code = 1000, reason = '') {
        if (closed) return;
        if (!closeSent && !socket.destroyed && socket.writable) {
          closeSent = true;
          try {
            socket.end(encodeFrame(OPCODE.CLOSE, encodeClosePayload(code, reason), true), () => {
              if (!socket.destroyed) socket.destroy();
            });
          } catch {
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          }
        }
        cleanup(code);
      },
      terminate() {
        cleanup(1006);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      },
    };

    function cleanup(code = 1000) {
      if (closed) return;
      closed = true;
      clients.delete(client);
      buffer = Buffer.alloc(0);
      fragOpcode = null;
      fragChunks = [];
      fragBytes = 0;
      try {
        onClose?.(client, code);
      } catch {
        // ignore callback error
      }
    }

    function deliverDataMessage(opcode, payloadBuf) {
      if (opcode === OPCODE.TEXT) {
        let text;
        try {
          text = utf8Decoder.decode(payloadBuf);
        } catch {
          client.close(1007, 'Invalid UTF-8 in text frame');
          return;
        }
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && parsed.type === 'ping') {
            client.sendJson({ type: 'pong', ts: Date.now() });
          }
        } catch {
          // Not JSON; still pass raw text to onMessage
        }
        try {
          onMessage?.(client, text, opcode);
        } catch {
          // ignore callback error
        }
      } else if (opcode === OPCODE.BINARY) {
        try {
          onMessage?.(client, payloadBuf, opcode);
        } catch {
          // ignore callback error
        }
      }
    }

    function processBuffer() {
      let offset = 0;

      while (!closed && buffer.length - offset >= 2) {
        const b0 = buffer[offset];
        const b1 = buffer[offset + 1];

        const fin = (b0 & 0x80) !== 0;
        const rsv = b0 & 0x70;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;

        if (rsv !== 0) {
          client.close(1002, 'Reserved bits must be 0');
          return;
        }

        // RFC 6455 Section 5.1: client-to-server frames MUST be masked
        if (!masked) {
          client.close(1002, 'Client frames must be masked');
          return;
        }

        const isControl = (opcode & 0x08) !== 0;
        if (isControl && (!fin || payloadLen > 125)) {
          client.close(1002, 'Control frames must not be fragmented or >125 bytes');
          return;
        }

        let headerLen = 2;
        if (payloadLen === 126) {
          if (buffer.length - offset < 4) break;
          payloadLen = buffer.readUInt16BE(offset + 2);
          headerLen = 4;
        } else if (payloadLen === 127) {
          if (buffer.length - offset < 10) break;
          const len64 = buffer.readBigUInt64BE(offset + 2);
          if ((len64 >> 63n) !== 0n) {
            client.close(1002, 'Invalid 64-bit payload length');
            return;
          }
          if (len64 > BigInt(maxPayloadBytes)) {
            client.close(1009, 'Payload too large');
            return;
          }
          payloadLen = Number(len64);
          headerLen = 10;
        }

        if (payloadLen > maxPayloadBytes) {
          client.close(1009, 'Payload too large');
          return;
        }

        const frameTotalLen = headerLen + 4 + payloadLen;
        if (buffer.length - offset < frameTotalLen) {
          break; // Wait for more bytes
        }

        const maskOffset = offset + headerLen;
        const payloadOffset = maskOffset + 4;
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = buffer[payloadOffset + i] ^ buffer[maskOffset + (i & 3)];
        }
        offset += frameTotalLen;

        client.isAlive = true;

        // Handle control frames (allowed to interleave fragmented data frames)
        if (opcode === OPCODE.PING) {
          client.pong(unmasked);
          continue;
        }
        if (opcode === OPCODE.PONG) {
          continue;
        }
        if (opcode === OPCODE.CLOSE) {
          if (unmasked.length === 1) {
            client.close(1002, 'Invalid close frame');
            return;
          }
          const closeCode = unmasked.length >= 2 ? unmasked.readUInt16BE(0) : 1000;
          if (unmasked.length >= 2) {
            let reasonOk = true;
            try {
              utf8Decoder.decode(unmasked.subarray(2));
            } catch {
              reasonOk = false;
            }
            if (!isValidCloseCode(closeCode) || !reasonOk) {
              client.close(1002, 'Invalid close frame');
              return;
            }
          }
          if (!closeSent && !socket.destroyed && socket.writable) {
            closeSent = true;
            try {
              const replyPayload =
                unmasked.length >= 2 ? unmasked.subarray(0, 2) : Buffer.alloc(0);
              socket.end(encodeFrame(OPCODE.CLOSE, replyPayload, true), () => {
                if (!socket.destroyed) socket.destroy();
              });
            } catch {
              try {
                socket.destroy();
              } catch {
                // ignore
              }
            }
          }
          cleanup(closeCode);
          return;
        }

        // Data frames
        if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
          if (fragOpcode !== null) {
            client.close(1002, 'Unexpected new data frame during fragmented message');
            return;
          }
          if (fin) {
            deliverDataMessage(opcode, unmasked);
          } else {
            fragOpcode = opcode;
            fragChunks = [unmasked];
            fragBytes = unmasked.length;
          }
          continue;
        }

        if (opcode === OPCODE.CONTINUATION) {
          if (fragOpcode === null) {
            client.close(1002, 'Unexpected continuation frame');
            return;
          }
          fragBytes += unmasked.length;
          if (fragBytes > maxPayloadBytes) {
            client.close(1009, 'Fragmented message too large');
            return;
          }
          fragChunks.push(unmasked);
          if (fin) {
            const full = Buffer.concat(fragChunks, fragBytes);
            const msgOpcode = fragOpcode;
            fragOpcode = null;
            fragChunks = [];
            fragBytes = 0;
            deliverDataMessage(msgOpcode, full);
          }
          continue;
        }

        client.close(1002, `Unsupported opcode ${opcode}`);
        return;
      }

      if (offset > 0) {
        buffer =
          offset >= buffer.length
            ? Buffer.alloc(0)
            : Buffer.from(buffer.subarray(offset));
      }
    }

    function feed(chunk) {
      if (closed || !chunk || chunk.length === 0) return;
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
      processBuffer();
    }

    socket.on('data', feed);
    // http.Server sockets are allowHalfOpen, so a peer FIN without a close
    // frame would leave our side open forever: tear it down.
    socket.on('end', () => client.terminate());
    socket.on('close', () => cleanup(1006));
    socket.on('error', () => cleanup(1006));

    return { client, feed };
  }

  function handleUpgrade(req, socket, head) {
    // node:http drops its own error listener before emitting 'upgrade'; an
    // ECONNRESET on an unguarded socket would crash the whole hub.
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (url.pathname !== wsPath) {
      rejectUpgrade(
        socket,
        404,
        'Not Found',
        JSON.stringify({ error: { code: 'not_found', message: 'WebSocket endpoint not found' } })
      );
      return;
    }

    if (req.method !== 'GET') {
      rejectUpgrade(socket, 405, 'Method Not Allowed');
      return;
    }

    // Auth check: Authorization: Bearer <token> OR ?token=<token>
    const authHeader = req.headers.authorization;
    const providedToken =
      authHeader !== undefined
        ? extractBearerToken(authHeader)
        : url.searchParams.get('token');

    if (!timingSafeTokenEqual(token, providedToken)) {
      rejectUpgrade(
        socket,
        401,
        'Unauthorized',
        JSON.stringify({ error: { code: 'unauthorized', message: 'Invalid or missing token' } })
      );
      return;
    }

    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const connectionTokens = String(req.headers.connection || '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim());
    const secKey =
      typeof req.headers['sec-websocket-key'] === 'string'
        ? req.headers['sec-websocket-key'].trim()
        : '';
    const secVersion = req.headers['sec-websocket-version'];

    if (secVersion !== undefined && String(secVersion).trim() !== '13') {
      rejectUpgrade(
        socket,
        426,
        'Upgrade Required',
        '',
        'Sec-WebSocket-Version: 13'
      );
      return;
    }

    if (
      upgradeHeader !== 'websocket' ||
      !connectionTokens.includes('upgrade') ||
      !secKey
    ) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    const acceptKey = computeAcceptKey(secKey);
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '',
      '',
    ].join('\r\n');

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    socket.write(responseHeaders);

    const { client, feed } = createClient(socket);
    clients.add(client);

    // Send hello frame per SPEC section 6
    client.sendJson({ type: 'hello', version, ts: Date.now() });

    try {
      onConnect?.(client, req);
    } catch {
      // ignore callback error
    }

    if (head && head.length > 0) {
      feed(head);
    }
  }

  httpServer.on('upgrade', handleUpgrade);

  function broadcastText(text) {
    if (clients.size === 0) return;
    const frame = encodeFrame(OPCODE.TEXT, text, true);
    for (const client of clients) {
      client.sendRaw(frame);
    }
  }

  function broadcast(obj) {
    if (clients.size === 0) return;
    broadcastText(JSON.stringify(obj));
  }

  function closeAll() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const client of [...clients]) {
      client.close(1001, 'Server shutting down');
      try {
        client.socket.destroy();
      } catch {
        // ignore
      }
    }
    clients.clear();
  }

  return {
    clients,
    broadcast,
    broadcastText,
    closeAll,
    handleUpgrade,
  };
}
