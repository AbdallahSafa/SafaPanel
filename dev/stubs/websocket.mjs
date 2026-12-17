// Herdr's promise-style WebSocket (connect / read / write / close) over Node's built-in one.
export class WebSocket {
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(url);
      const sock = new WebSocket(ws);
      ws.addEventListener("open", () => resolve(sock), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket connect failed")), { once: true });
    });
  }

  constructor(ws) {
    this.ws = ws;
    this.frames = [];
    this.waiting = [];
    this.closed = false;
    ws.addEventListener("message", (e) => this.push(e.data));
    ws.addEventListener("close", () => { this.closed = true; this.push(null); });
  }

  push(frame) {
    const next = this.waiting.shift();
    if (next) next(frame); else this.frames.push(frame);
  }

  // Next frame, or null once the peer closed.
  read() {
    if (this.frames.length) return Promise.resolve(this.frames.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  async write(text) { this.ws.send(text); }

  async close() { if (!this.closed) this.ws.close(); }
}
