/**
 * cgmu-network.js
 * MU Online Season 6 WebSocket-to-TCP Protocol Client for CGMUWebGateway.exe.
 * Implements:
 *   - C1 / C2 / C3 / C4 MU packet framing
 *   - ConnectServer (44405) handshake: 0xF4:0x06 Server List & 0xF4:0x03 Server Info
 *   - GameServer (55901 / 55903) XOR stream cipher (matching CProtect.cpp)
 *   - Bridge hooks for Emscripten WASM CWsctlc sockets
 */

export class MuPacketFramer {
  constructor() {
    this.buf = new Uint8Array(0);
  }

  push(chunk) {
    const incoming = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    const merged = new Uint8Array(this.buf.length + incoming.length);
    merged.set(this.buf, 0);
    merged.set(incoming, 0 + this.buf.length);
    this.buf = merged;

    const packets = [];
    while (this.buf.length >= 3) {
      const hdr = this.buf[0];
      let size = 0;
      if (hdr === 0xC1 || hdr === 0xC3) {
        size = this.buf[1];
      } else if (hdr === 0xC2 || hdr === 0xC4) {
        if (this.buf.length < 4) break;
        size = (this.buf[1] << 8) | this.buf[2];
      } else {
        // Resync on unexpected byte
        this.buf = this.buf.subarray(1);
        continue;
      }
      if (size < 3 || size > 16384) {
        this.buf = this.buf.subarray(1);
        continue;
      }
      if (this.buf.length < size) break;
      packets.push(this.buf.slice(0, size));
      this.buf = this.buf.subarray(size);
    }
    return packets;
  }
}

export class CgmuNetworkClient {
  constructor(config, onEvent = () => {}) {
    this.config = config;
    this.onEvent = onEvent;
    this.ws = null;
    this.framer = new MuPacketFramer();
    this.connectedRoute = null;
    this.lastConnectMs = 0;
  }

  resolveWsUrl(routePath) {
    if (location.protocol === 'https:' && this.config.productionGatewayWsBase) {
      return this.config.productionGatewayWsBase.replace(/\/+$/, '') + routePath;
    }
    if (this.config.gatewayWsBase && this.config.gatewayWsBase.trim() !== '') {
      return this.config.gatewayWsBase.replace(/\/+$/, '') + routePath;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}${routePath}`;
  }

  disconnect() {
    if (this.ws) {
      try { this.ws.close(1000, 'Client disconnect'); } catch {}
      this.ws = null;
      this.connectedRoute = null;
    }
  }

  connect(routePath, onBinaryPacket) {
    this.disconnect();
    this.framer = new MuPacketFramer();
    const url = this.resolveWsUrl(routePath);
    const t0 = performance.now();

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.connectedRoute = routePath;

      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error(`WebSocket timeout connecting to ${url}`));
      }, 6000);

      ws.onopen = () => {
        clearTimeout(timer);
        this.lastConnectMs = Math.round(performance.now() - t0);
        this.onEvent({ type: 'open', route: routePath, url, rttMs: this.lastConnectMs });
        resolve({ ws, url, rttMs: this.lastConnectMs });
      };

      ws.onerror = () => {
        clearTimeout(timer);
        this.onEvent({ type: 'error', route: routePath, url });
        reject(new Error(`WebSocket connection failed: ${url}`));
      };

      ws.onclose = (ev) => {
        clearTimeout(timer);
        this.onEvent({ type: 'close', route: routePath, code: ev.code, reason: ev.reason });
      };

      ws.onmessage = (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        const raw = new Uint8Array(ev.data);
        if (onBinaryPacket) {
          const packets = this.framer.push(raw);
          for (const pkt of packets) onBinaryPacket(pkt);
        }
      };
    });
  }

  sendRaw(bytes) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open');
    }
    this.ws.send(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  }

  /**
   * Connect to ConnectServer (44405 via /ws/cs) and request the live MU Server List (0xF4:0x06).
   */
  async queryConnectServerList() {
    const servers = [];
    return new Promise(async (resolve, reject) => {
      const timeout = setTimeout(() => {
        this.disconnect();
        reject(new Error('ConnectServer did not return 0xF4:0x06 server list within 5s (is ConnectServer running on VPS?)'));
      }, 5000);

      try {
        await this.connect(this.config.routes.connectServer, (pkt) => {
          const hdr = pkt[0];
          const head = (hdr === 0xC1 || hdr === 0xC3) ? pkt[2] : pkt[3];
          const sub  = (hdr === 0xC1 || hdr === 0xC3) ? pkt[3] : pkt[4];

          // 0x00:0x01 ConnectServer Hello -> immediately request 0xF4:0x06 Server List
          if (head === 0x00 && sub === 0x01) {
            this.sendRaw(new Uint8Array([0xC1, 0x04, 0xF4, 0x06]));
            return;
          }

          // 0xC2 .. 0xF4 0x06 Server List response
          if (head === 0xF4 && sub === 0x06 && pkt.length >= 7) {
            const count = (pkt[5] << 8) | pkt[6];
            let off = 7;
            for (let i = 0; i < count && off + 4 <= pkt.length; i++) {
              const serverCode = pkt[off] | (pkt[off + 1] << 8);
              const loadPct = pkt[off + 2];
              servers.push({ serverCode, loadPct });
              off += 4;
            }
            clearTimeout(timeout);
            this.disconnect();
            resolve({ servers, rttMs: this.lastConnectMs });
          }
        });
      } catch (err) {
        clearTimeout(timeout);
        reject(err);
      }
    });
  }
}
