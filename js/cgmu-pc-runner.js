/**
 * cgmu-pc-runner.js
 * Mounts the real GitHub pc-v2 Data/* filesystem from IndexedDB into Emscripten MEMFS
 * inside Emscripten's preRun hook (BEFORE C++ static constructors like g_MixRecipeMgr run!),
 * then boots the compiled full PC Main.exe WebAssembly binary (cgmu_pc.wasm).
 */

export function isMobileBrowser() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile|Opera Mini|IEMobile/i.test(ua)) return true;
  if (navigator.maxTouchPoints > 1 && typeof window !== 'undefined' && Math.min(window.screen.width, window.screen.height) <= 920) return true;
  return false;
}

export class CgmuPcRunner {
  constructor(storage, patcher, config, onStatus = () => {}, instanceGuard = null) {
    this.storage = storage;
    this.patcher = patcher;
    this.config = config;
    this.onStatus = onStatus;
    this.instanceGuard = instanceGuard;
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
    if (this.instanceGuard) this.instanceGuard.assertOwner();

    const mobile = isMobileBrowser();
    const renderW = mobile ? 960 : 1280;
    const renderH = mobile ? 540 : 720;

    // 1. Ensure all GitHub pc-v2 Data/* files are synced & cached in IndexedDB
    this.onStatus({ phase: 'sync', percent: 5, message: 'Verifying PC Data packs from GitHub pc-v2...' });
    await this.patcher.syncFullClient(signal);
    if (this.instanceGuard) this.instanceGuard.assertOwner();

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
        if (!this.started || (typeof txt === 'string' && txt.startsWith('[CGMU-'))) {
          console.log('[CGMU-PC]', txt);
          this.onStatus({ phase: 'log', percent: 100, message: txt, logOnly: true });
        }
      },
      printErr: (txt) => {
        console.warn('[CGMU-PC]', txt);
        if (!this.started || (typeof txt === 'string' && txt.startsWith('[CGMU-'))) {
          this.onStatus({ phase: 'log', percent: 100, message: `[WARN] ${txt}`, logOnly: true });
        }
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

              const allowedLow = new Set();
              if (this.patcher && this.patcher.manifestByPath) {
                for (const k of this.patcher.manifestByPath.keys()) {
                  allowedLow.add(k.replace(/\\/g, '/').toLowerCase());
                }
              }

              await this.storage.forEachFile((relPath, bytes) => {
                const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
                const low = clean.toLowerCase();
                if (!low.startsWith('data/')) return;
                if (low.startsWith('data/music/') || low.startsWith('data/sound/')) return;
                if (allowedLow.size > 0 && !allowedLow.has(low)) return;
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
    if (this.instanceGuard) {
      this.instanceGuard.assertOwner();
      this.instanceGuard.markInGame(true);
    }
    canvas.width = renderW;
    canvas.height = renderH;
    onBeforeStart();
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    this._setupMobileImeBridge(mod, canvas);

    // 6. Boot real PC Main.exe WinMain -> OpenGL 1.1/WebGL2 -> Live ConnectServer & GameServer!
    const wsBase = this.resolveWsBase();
    const startPc = mod.cwrap('cgmu_pc_start', 'number', ['number', 'number', 'string']);
    let ok = 0;
    try {
      ok = startPc(renderW, renderH, wsBase);
    } catch (e) {
      if (e === 'unwind') ok = 1;
      else throw e;
    }
    if (!ok) {
      if (this.instanceGuard) this.instanceGuard.markInGame(false);
      throw new Error('WebGL2 initialization failed for PC Main.exe canvas.');
    }

    this.started = true;
    this.onStatus({ phase: 'running', percent: 100, message: `CGMU PC Engine Running (${mountedCount.toLocaleString()} Data files, ${renderW}x${renderH} WebGL2)` });
  }

  _setupMobileImeBridge(mod, canvas) {
    const ime = document.getElementById('cgmu-mobile-ime');
    const sendChar = mod.cwrap('cgmu_edit_char_input', null, ['number']);
    const sendKey = mod.cwrap('cgmu_edit_keydown', null, ['number']);
    const ptrEvent = mod.cwrap('cgmu_pointer_event', null, ['number', 'number', 'number', 'number']);
    const hasFocusedEdit = mod.cwrap('cgmu_has_focused_edit', 'number', []);

    if (ime) {
      ime.addEventListener('input', () => {
        const val = ime.value;
        ime.value = '';
        for (let i = 0; i < val.length; i++) {
          const cp = val.charCodeAt(i);
          if (cp >= 32 && cp < 127) sendChar(cp);
        }
      });
      ime.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace') {
          e.preventDefault();
          sendKey(8);
          sendChar(8);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          sendKey(13);
          sendChar(13);
          ime.blur();
          canvas.focus();
        } else if (e.key === 'Tab') {
          e.preventDefault();
          sendKey(9);
          sendChar(9);
        }
      });
    }

    // Zero-latency mobile touch -> PC WndProc pointer bridge (eliminates 300ms synthetic click lag)
    const mapTouch = (touch) => {
      const r = canvas.getBoundingClientRect();
      const cw = r.width > 1 ? r.width : canvas.width;
      const ch = r.height > 1 ? r.height : canvas.height;
      const x = Math.round((touch.clientX - r.left) * (canvas.width / cw));
      const y = Math.round((touch.clientY - r.top) * (canvas.height / ch));
      return { x, y };
    };

    let primaryTouchId = null;
    let twoFingerStartMs = 0;
    let lastPinchDist = 0;
    let twoFingerPinched = false;

    canvas.addEventListener('touchstart', (e) => {
      e.preventDefault();
      if (e.touches.length === 1) {
        const t = e.touches[0];
        primaryTouchId = t.identifier;
        const p = mapTouch(t);
        ptrEvent(1, p.x, p.y, 0); // Left button down
      } else if (e.touches.length === 2) {
        if (primaryTouchId !== null) {
          const p0 = mapTouch(e.touches[0]);
          ptrEvent(2, p0.x, p0.y, 0); // Release left drag before 2-finger gesture
          primaryTouchId = null;
        }
        twoFingerStartMs = performance.now();
        twoFingerPinched = false;
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        lastPinchDist = Math.hypot(dx, dy);
      }
    }, { passive: false });

    canvas.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (e.touches.length === 1 && primaryTouchId !== null) {
        const t = e.touches[0];
        const p = mapTouch(t);
        ptrEvent(0, p.x, p.y, 0); // Instant cursor drag/move
      } else if (e.touches.length === 2 && lastPinchDist > 0) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        if (Math.abs(dist - lastPinchDist) > 22) {
          twoFingerPinched = true;
          const mid = mapTouch(e.touches[0]);
          ptrEvent(3, mid.x, mid.y, dist > lastPinchDist ? 1 : -1); // Zoom wheel
          lastPinchDist = dist;
        }
      }
    }, { passive: false });

    const onTouchFinish = (e) => {
      e.preventDefault();
      if (twoFingerStartMs > 0 && e.touches.length < 2) {
        const elapsed = performance.now() - twoFingerStartMs;
        twoFingerStartMs = 0;
        if (!twoFingerPinched && elapsed < 320 && e.changedTouches.length > 0) {
          // 2-finger quick tap = Right Click (cast active skill / equip or use item!)
          const p = mapTouch(e.changedTouches[0]);
          ptrEvent(1, p.x, p.y, 2);
          ptrEvent(2, p.x, p.y, 2);
        }
      }
      if (primaryTouchId !== null) {
        let stillDown = false;
        for (let i = 0; i < e.touches.length; i++) {
          if (e.touches[i].identifier === primaryTouchId) { stillDown = true; break; }
        }
        if (!stillDown) {
          let ct = null;
          for (let i = 0; i < e.changedTouches.length; i++) {
            if (e.changedTouches[i].identifier === primaryTouchId) { ct = e.changedTouches[i]; break; }
          }
          if (!ct && e.changedTouches.length > 0) ct = e.changedTouches[0];
          if (ct) {
            const p = mapTouch(ct);
            ptrEvent(2, p.x, p.y, 0); // Left button up
          }
          primaryTouchId = null;
        }
      }
      // Inside real user-gesture handler: pop up mobile keyboard if an in-game Edit control is focused
      if (ime) {
        if (hasFocusedEdit()) {
          ime.focus({ preventScroll: true });
        } else if (document.activeElement === ime) {
          ime.blur();
        }
      }
    };

    canvas.addEventListener('touchend', onTouchFinish, { passive: false });
    canvas.addEventListener('touchcancel', onTouchFinish, { passive: false });
  }
}
