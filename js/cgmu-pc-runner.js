/**
 * cgmu-pc-runner.js
 * Mounts the real GitHub pc-v2 Data/* filesystem from IndexedDB into Emscripten MEMFS
 * inside Emscripten's preRun hook (BEFORE C++ static constructors like g_MixRecipeMgr run!),
 * then boots the compiled full PC Main.exe WebAssembly binary (cgmu_pc.wasm).
 */

export class CgmuPcRunner {
  constructor(storage, patcher, config, onStatus = () => {}) {
    this.storage = storage;
    this.patcher = patcher;
    this.config = config;
    this.onStatus = onStatus;
    this.module = null;
    this.started = false;
  }

  resolveWsBase() {
    if (location.protocol === 'https:' && this.config.productionGatewayWsBase) {
      return this.config.productionGatewayWsBase;
    }
    return this.config.gatewayWsBase || 'wss://cgmu-gateway.makeitredcorner.workers.dev';
  }

  async ensurePcScriptLoaded() {
    if (typeof window.CreateCgmuPcModule === 'function') return;
    const isMainSite = (location.hostname === 'www.cg-mu.com' || location.hostname === 'cg-mu.com');
    const candidates = isMainSite
      ? ['https://cgmu2026.github.io/cgmu-web-client/wasm/', './wasm/']
      : ['./wasm/'];
    let lastErr = null;
    for (const base of candidates) {
      try {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = `${base}cgmu_pc.js?v=${Date.now()}`;
          s.async = true;
          s.onload = () => resolve();
          s.onerror = () => reject(new Error(`Failed to load ${base}cgmu_pc.js`));
          document.head.appendChild(s);
        });
        this.activeWasmBase = base;
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Failed to load cgmu_pc.js');
  }

  async launch(canvas, signal, onBeforeStart = () => {}) {
    if (this.started) return;

    // 1. Ensure all GitHub pc-v2 Data/* files are synced & cached in IndexedDB
    this.onStatus({ phase: 'sync', percent: 5, message: 'Verifying PC Data packs from GitHub pc-v2...' });
    await this.patcher.syncFullClient(signal);

    // 2. Load compiled PC Main.exe WebAssembly engine (cgmu_pc.wasm)
    this.onStatus({ phase: 'wasm', percent: 92, message: 'Loading PC Main.exe WebAssembly Engine (cgmu_pc.wasm)...' });
    await this.ensurePcScriptLoaded();
    const wasmBase = this.activeWasmBase || './wasm/';

    let mountedCount = 0;
    const registeredPaths = [];

    // 3. Mount all IndexedDB Data/* files inside Emscripten preRun (BEFORE __wasm_call_ctors!)
    const mod = await window.CreateCgmuPcModule({
      canvas,
      noInitialRun: true,
      noExitRuntime: true,
      locateFile: (path) => `${wasmBase}${path}?v=${Date.now()}`,
      print: (txt) => {
        console.log('[CGMU-PC]', txt);
        this.onStatus({ phase: 'log', percent: 100, message: txt, logOnly: true });
      },
      printErr: (txt) => {
        console.warn('[CGMU-PC]', txt);
        this.onStatus({ phase: 'log', percent: 100, message: `[WARN] ${txt}`, logOnly: true });
      },
      preRun: [
        (m) => {
          m.addRunDependency('cgmu-vfs-mount');
          (async () => {
            try {
              this.onStatus({ phase: 'vfs', percent: 95, message: 'Mounting PC Data/ filesystem into WebAssembly VFS...' });
              const FS = m.FS;
              const createdDirs = new Set(['/']);
              const ensureDir = (dirPath) => {
                if (createdDirs.has(dirPath)) return;
                FS.mkdirTree(dirPath);
                createdDirs.add(dirPath);
              };

              await this.storage.forEachFile((relPath, bytes) => {
                const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
                const low = clean.toLowerCase();
                if (!low.startsWith('data/')) return;
                if (low.startsWith('data/music/') || low.startsWith('data/sound/')) return;
                const fullPath = '/' + clean;
                const slash = fullPath.lastIndexOf('/');
                if (slash > 0) ensureDir(fullPath.slice(0, slash));
                FS.writeFile(fullPath, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
                registeredPaths.push(fullPath);
                mountedCount++;
              });

              const cfgIni = '[LOGIN]\r\nVersion=1.04.10\r\n[Settings]\r\nResolution=4\r\nWindowMode=1\r\nSoundOnOff=0\r\nMusicOnOff=0\r\n';
              FS.writeFile('/config.ini', new TextEncoder().encode(cfgIni));
              registeredPaths.push('/config.ini');

              // Pre-select English language (LANG_ENG = 1) so browser players boot straight into English 3D MU
              ensureDir('/Data/Local/LangPacks');
              FS.writeFile('/Data/Local/LangPacks/selected_lang.cfg', new TextEncoder().encode('1\n'));
              registeredPaths.push('/Data/Local/LangPacks/selected_lang.cfg');

              console.log(`[CGMU-PC] preRun mounted ${mountedCount} PC Data/ files into MEMFS.`);
              this.onStatus({ phase: 'boot', percent: 98, message: `Mounted ${mountedCount.toLocaleString()} PC files • Initializing PC Engine...` });
            } catch (err) {
              console.error('[CGMU-PC] VFS mount error:', err);
              throw err;
            } finally {
              m.removeRunDependency('cgmu-vfs-mount');
            }
          })();
        },
      ],
    });
    this.module = mod;

    // 4. Register all mounted paths in O(1) case-insensitive index
    const registerPath = mod.cwrap('cgmu_vfs_register_path', null, ['string']);
    for (let i = 0; i < registeredPaths.length; i++) {
      registerPath(registeredPaths[i]);
    }

    // 5. Reveal fullscreen PC canvas right before WebGL2 context creation & WinMain start
    onBeforeStart();
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // 6. Boot real PC Main.exe WinMain -> OpenGL 1.1/WebGL2 -> Live ConnectServer & GameServer!
    const wsBase = this.resolveWsBase();
    const startPc = mod.cwrap('cgmu_pc_start', 'number', ['number', 'number', 'string']);
    let ok = 0;
    try {
      ok = startPc(1280, 720, wsBase);
    } catch (e) {
      if (e === 'unwind') ok = 1;
      else throw e;
    }
    if (!ok) {
      throw new Error('WebGL2 initialization failed for PC Main.exe canvas.');
    }

    this.started = true;
    this.onStatus({ phase: 'running', percent: 100, message: `CGMU PC Engine Running (${mountedCount.toLocaleString()} Data files, 1280x720 WebGL2)` });
  }
}
