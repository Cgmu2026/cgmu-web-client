/**
 * cgmu-wasm-bridge.js
 * Loads and controls the compiled Emscripten WebAssembly MU Online Season 6 engine
 * (wasm/cgmu_web.js + wasm/cgmu_web.wasm) and forwards live protocol events to the UI.
 */

export class CgmuWasmBridge {
  constructor(storage, patcher, config, onEvent = () => {}) {
    this.storage = storage;
    this.patcher = patcher;
    this.config = config;
    this.onEvent = onEvent;
    this.module = null;
    this.available = false;
  }

  async probeWasmBuild() {
    try {
      const res = await fetch('./wasm/cgmu_web.js', { method: 'HEAD', cache: 'no-store' });
      this.available = res.ok;
    } catch {
      this.available = false;
    }
    return this.available;
  }

  resolveGatewayBase() {
    if (location.protocol === 'https:' && this.config.productionGatewayWsBase) {
      return this.config.productionGatewayWsBase.replace(/\/+$/, '');
    }
    if (this.config.gatewayWsBase && this.config.gatewayWsBase.trim() !== '') {
      return this.config.gatewayWsBase.replace(/\/+$/, '');
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}`;
  }

  async mount() {
    if (this.module) return { mounted: true };
    if (!await this.probeWasmBuild()) {
      return { mounted: false, reason: 'cgmu_web.wasm not found.' };
    }

    window.__CGMU_WASM_EVENT__ = (ev) => {
      try { this.onEvent(ev); } catch (e) { console.error('[CGMU-WASM]', e); }
    };

    const { default: createCgmuModule } = await import('../wasm/cgmu_web.js?v=' + Date.now());
    this.module = await createCgmuModule({
      locateFile: (p) => './wasm/' + p,
      print: (txt) => console.log('[CGMU-WASM]', txt),
      printErr: (txt) => console.warn('[CGMU-WASM]', txt),
    });

    // Configure live VPS WebSocket Gateway base inside WASM
    const wsBase = this.resolveGatewayBase();
    this.module.ccall('cgmu_set_gateway', null, ['string'], [wsBase]);

    // Hydrate cached GitHub Data/* files into Emscripten MEMFS
    if (this.module.FS) {
      const cached = await this.storage.getCachedIndex();
      for (const relPath of cached.index.keys()) {
        const rec = await this.storage.getFile(relPath);
        if (rec) this.writeToMemfs(relPath, rec.bytes);
      }
    }
    return { mounted: true, wsBase };
  }

  writeToMemfs(relPath, bytes) {
    if (!this.module || !this.module.FS) return;
    const parts = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += '/' + parts[i];
      try { this.module.FS.mkdir(cur); } catch {}
    }
    this.module.FS.writeFile('/' + parts.join('/'), bytes);
  }

  initWorldCanvas() {
    if (this.module) this.module.ccall('cgmu_init_world_canvas', null, [], []);
  }
  connectCS() {
    if (this.module) this.module.ccall('cgmu_connect_cs', null, [], []);
  }
  selectServer(code) {
    if (this.module) this.module.ccall('cgmu_select_server', null, ['number'], [code]);
  }
  login(account, password) {
    if (this.module) this.module.ccall('cgmu_login', null, ['string', 'string'], [account, password]);
  }
  selectCharacter(name) {
    if (this.module) this.module.ccall('cgmu_select_character', null, ['string'], [name]);
  }
  sendChat(msg) {
    if (this.module) this.module.ccall('cgmu_send_chat', null, ['string'], [msg]);
  }
  clickWorldNdc(ndcX, ndcY) {
    if (this.module) this.module.ccall('cgmu_click_world_ndc', null, ['number', 'number'], [ndcX, ndcY]);
  }
  disconnect() {
    if (this.module) this.module.ccall('cgmu_disconnect', null, [], []);
  }
}
