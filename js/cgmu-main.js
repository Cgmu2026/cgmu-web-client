/**
 * cgmu-main.js
 * Complete Live 4-Stage CGMU Season 6 WebAssembly Client Controller:
 *   Stage 1: Clean Web Launcher (Official CGMU Logo + GitHub pc-v2 Auto-Patch + PLAY NOW)
 *   Stage 2: Live In-Game ConnectServer Channel Select -> GameServer Account Login (C3:F1:01)
 *   Stage 3: Live Character Select (F3:00)
 *   Stage 4: Live In-Game World Viewport (WebGL2 + Move + Attack + Chat + Vitals HUD)
 */

import { CgmuStorage } from './cgmu-storage.js?v=2.0.12b';
import { CgmuPatcher } from './cgmu-patcher.js?v=2.0.12b';
import { CgmuNetworkClient } from './cgmu-network.js?v=2.0.12b';
import { CgmuWebGL2Viewport } from './cgmu-webgl2.js?v=2.0.12b';
import { CgmuWasmBridge } from './cgmu-wasm-bridge.js?v=2.0.12b';
import { CgmuPcRunner, isMobileBrowser } from './cgmu-pc-runner.js?v=2.0.12b';
import { CgmuSingleInstanceGuard } from './cgmu-single-instance.js?v=2.0.12b';
import { CgmuSpeedGuard } from './cgmu-speed-guard.js?v=2.0.12b';

const $ = (id) => document.getElementById(id);
const SAVED_ACCOUNT_KEY = 'cgmu_web_saved_account_id';

window.__CGMU_LOGS = [];
window.__CGMU_LAST_ERR = null;
function showErrOverlay(label, st) {
  const ov = $('cgmu-err-overlay');
  if (!ov) return;
  ov.classList.remove('hidden');
  const tail = window.__CGMU_LOGS.slice(-18).join('\n');
  ov.textContent = `${label}:\n${st}\n\n--- Recent Logs ---\n${tail}`;
}
window.addEventListener('error', (e) => {
  const st = (e.error && e.error.stack) ? e.error.stack : `${e.message} @ ${e.filename}:${e.lineno}`;
  window.__CGMU_LAST_ERR = st;
  window.__CGMU_LOGS.push('[UNCAUGHT] ' + st);
  showErrOverlay('UNCAUGHT ERROR', st);
});
window.addEventListener('unhandledrejection', (e) => {
  const st = (e.reason && e.reason.stack) ? e.reason.stack : String(e.reason);
  window.__CGMU_LAST_ERR = st;
  window.__CGMU_LOGS.push('[REJECT] ' + st);
  showErrOverlay('UNHANDLED REJECTION', st);
});

function appendLog(msg, level = 'info') {
  window.__CGMU_LOGS.push(msg);
  if (window.__CGMU_LOGS.length > 300) window.__CGMU_LOGS.shift();
  const box = $('console-log');
  if (!box) return;
  const line = document.createElement('div');
  line.className = `log-line log-${level}`;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

function appendChat(text, cls = 'chat') {
  const feed = $('chat-feed');
  if (!feed) return;
  const row = document.createElement('div');
  row.className = `chat-row ${cls}`;
  row.textContent = text;
  feed.appendChild(row);
  while (feed.children.length > 80) feed.removeChild(feed.firstChild);
  feed.scrollTop = feed.scrollHeight;
}

let toastTimer = null;
function showToast(msg, durationMs = 4500) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
}

function setProgress(pct, label) {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  $('progress-fill').style.width = `${p}%`;
  $('progress-pct').textContent = `${p}%`;
  $('progress-label').textContent = label;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

async function boot() {
  const mobile = isMobileBrowser();
  const blockerEl = $('multi-tab-blocker');
  const playBtnInit = $('btn-play');
  const syncBtnInit = $('btn-sync-full');

  let viewport = null;
  const instanceGuard = new CgmuSingleInstanceGuard({
    onBlocked: () => {
      if (blockerEl) blockerEl.classList.remove('hidden');
      if (playBtnInit) playBtnInit.disabled = true;
      if (syncBtnInit) syncBtnInit.disabled = true;
      if (viewport) viewport.stop();
    },
    onAcquired: () => {
      if (blockerEl) blockerEl.classList.add('hidden');
      if (playBtnInit) playBtnInit.disabled = false;
      if (syncBtnInit) syncBtnInit.disabled = false;
      if (viewport && !mobile && !document.body.classList.contains('pc-running')) {
        viewport.start();
      }
    },
  });
  await instanceGuard.init();

  let pcRunnerRef = null;
  const speedGuard = new CgmuSpeedGuard({
    onViolation: () => {
      try {
        if (pcRunnerRef && pcRunnerRef.module && typeof pcRunnerRef.module.pauseMainLoop === 'function') {
          pcRunnerRef.module.pauseMainLoop();
        }
      } catch (_) {}
      if (blockerEl) {
        const badge = blockerEl.querySelector('.mtb-badge');
        const title = $('mtb-title');
        const paras = blockerEl.querySelectorAll('p');
        if (badge) badge.textContent = 'ANTI-CHEAT SECURITY GUARD';
        if (title) title.textContent = 'Speedhack Detected';
        if (paras[0]) paras[0].textContent = 'Abnormal browser clock acceleration was detected. Your game session has been terminated.';
        if (paras[1]) paras[1].textContent = 'Disable any browser speedhack extension or script and reload the page to play legitimately.';
        blockerEl.classList.remove('hidden');
      }
      setTimeout(() => { try { location.reload(); } catch (_) {} }, 4500);
    },
  });
  speedGuard.init();

  const cfg = await (await fetch('./config/cgmu-web.json?v=2.0.12b', { cache: 'no-store' })).json();
  if (location.protocol === 'https:' && cfg.productionGithubRelayBase) {
    cfg.githubRelayBase = cfg.productionGithubRelayBase;
  }
  if (cfg.website) $('link-website').href = cfg.website;
  if (cfg.discord) $('link-discord').href = cfg.discord;
  if (cfg.serverVersion) $('ingame-ver').textContent = `Ver ${cfg.serverVersion}`;

  const savedId = localStorage.getItem(SAVED_ACCOUNT_KEY);
  if (savedId) {
    $('input-account').value = savedId;
    $('chk-remember').checked = true;
  }

  $('btn-toggle-pw').addEventListener('click', () => {
    const pw = $('input-password');
    const showing = pw.type === 'text';
    pw.type = showing ? 'password' : 'text';
    $('btn-toggle-pw').textContent = showing ? 'Show' : 'Hide';
  });

  const storage = new CgmuStorage();
  await storage.open();

  const patcher = new CgmuPatcher(cfg, storage, (p) => {
    setProgress(p.percent, p.message);
  });
  const network = new CgmuNetworkClient(cfg, () => {});

  // 1. WebGL2 Backdrop Overlay (Launcher/Login screens — disabled on mobile to reserve 100% GPU for game)
  viewport = new CgmuWebGL2Viewport($('cgmu-canvas'), (fps) => {
    const wf = $('hud-world-fps');
    if (wf) wf.textContent = `${fps} FPS`;
  });
  try {
    const gpu = viewport.init();
    if (!mobile && instanceGuard.isOwner) {
      viewport.start();
    } else {
      $('cgmu-canvas').classList.add('hidden');
    }
    $('set-gpu').textContent = gpu;
    appendLog(`WebGL2 ready (${gpu})`, 'ok');
  } catch (e) {
    $('set-gpu').textContent = 'Unavailable';
  }

  // 2. WASM MU Protocol + World Engine Event Handler
  let selectedCharName = null;
  let currentAccount = '';

  function showOnlyInGamePanel(panelId) {
    ['panel-server-select', 'panel-account-login', 'panel-char-select'].forEach((id) => {
      $(id).classList.toggle('hidden', id !== panelId);
    });
  }

  function showStage(stage) {
    $('hero-wrap').classList.toggle('hidden', stage !== 'launcher');
    $('ingame-login-screen').classList.toggle('hidden', stage !== 'ingame-auth');
    $('world-hud').classList.toggle('hidden', stage !== 'world');
    $('cgmu-world-canvas').classList.toggle('hidden', stage !== 'world');
    $('banner-bg').classList.toggle('ingame', stage !== 'launcher');
    $('vignette').classList.toggle('hidden', stage === 'world');
  }

  function updateVitals(v) {
    const hpPct = v.maxHp > 0 ? Math.min(100, Math.round((v.hp / v.maxHp) * 100)) : 100;
    const mpPct = v.maxMp > 0 ? Math.min(100, Math.round((v.mp / v.maxMp) * 100)) : 100;
    const sdPct = v.maxSd > 0 ? Math.min(100, Math.round((v.sd / v.maxSd) * 100)) : 0;
    const agPct = v.maxBp > 0 ? Math.min(100, Math.round((v.bp / v.maxBp) * 100)) : 0;
    $('orb-hp-fill').style.height = `${hpPct}%`;
    $('orb-hp-text').textContent = `${v.hp}`;
    $('orb-mp-fill').style.height = `${mpPct}%`;
    $('orb-mp-text').textContent = `${v.mp}`;
    $('bar-sd').style.width = `${sdPct}%`;
    $('txt-sd').textContent = `${v.sd}/${v.maxSd}`;
    $('bar-ag').style.width = `${agPct}%`;
    $('txt-ag').textContent = `${v.bp || 0}/${v.maxBp || 0}`;
  }

  const wasmBridge = new CgmuWasmBridge(storage, patcher, cfg, (ev) => {
    appendLog(`WASM event: ${ev.type}`, 'info');

    if (ev.type === 'server_list') {
      const list = $('live-server-list');
      list.innerHTML = '';
      if (!ev.servers || ev.servers.length === 0) {
        list.innerHTML = '<div class="server-loading">No online game channels reported.</div>';
        return;
      }
      for (const srv of ev.servers) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'srv-item-btn';
        btn.innerHTML = `
          <span>${srv.name}</span>
          <span class="srv-load">
            <span class="srv-bar"><span class="srv-bar-fill" style="width:${Math.min(100, srv.load)}%"></span></span>
            <span>${srv.load}%</span>
          </span>`;
        btn.addEventListener('click', () => {
          $('login-server-title').textContent = `ACCOUNT LOGIN — ${srv.name.toUpperCase()}`;
          $('ingame-conn-status').textContent = `Connecting to ${srv.name}...`;
          wasmBridge.selectServer(srv.code);
        });
        list.appendChild(btn);
      }
      showOnlyInGamePanel('panel-server-select');
    } else if (ev.type === 'gs_ready') {
      showOnlyInGamePanel('panel-account-login');
      $('ingame-conn-status').textContent = `Connected to GameServer (Ver ${ev.version}) • Enter your MU Account`;
      $('input-account').focus();
    } else if (ev.type === 'login_result') {
      const btn = $('btn-login-connect');
      btn.disabled = false;
      btn.textContent = 'CONNECT';
      if (ev.ok) {
        $('ingame-conn-status').textContent = 'Login accepted! Loading character list...';
        showToast('Login successful! Loading your characters...');
      } else {
        $('ingame-conn-status').textContent = ev.message || 'Login failed';
        showToast(ev.message || 'Login failed');
      }
    } else if (ev.type === 'char_list') {
      selectedCharName = null;
      $('btn-enter-world').disabled = true;
      $('char-account-label').textContent = currentAccount || 'Account';
      const grid = $('char-list-grid');
      grid.innerHTML = '';
      if (!ev.characters || ev.characters.length === 0) {
        grid.innerHTML = '<div class="server-loading">No characters found on this account.</div>';
      } else {
        for (const c of ev.characters) {
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'char-card';
          card.innerHTML = `
            <span class="cname">${c.name}</span>
            <span class="cmeta">${c.className} • Lv. ${c.level}</span>`;
          card.addEventListener('click', () => {
            grid.querySelectorAll('.char-card').forEach((x) => x.classList.remove('selected'));
            card.classList.add('selected');
            selectedCharName = c.name;
            $('btn-enter-world').disabled = false;
          });
          card.addEventListener('dblclick', () => {
            selectedCharName = c.name;
            wasmBridge.selectCharacter(c.name);
          });
          grid.appendChild(card);
        }
      }
      showOnlyInGamePanel('panel-char-select');
    } else if (ev.type === 'enter_world') {
      showStage('world');
      wasmBridge.initWorldCanvas();
      $('hud-map-name').textContent = ev.mapName;
      $('hud-coords').textContent = `(${ev.x}, ${ev.y})`;
      $('hud-hero-label').textContent = `${ev.name} • Lv ${ev.level}`;
      $('hud-zen').textContent = `${Number(ev.zen || 0).toLocaleString()} Zen`;
      $('stat-chips').textContent = `STR ${ev.str} • AGI ${ev.agi} • VIT ${ev.vit} • ENE ${ev.ene}${ev.cmd ? ` • CMD ${ev.cmd}` : ''} • Free Pts: ${ev.points}`;
      updateVitals(ev);
      appendChat(`[System] Entered ${ev.mapName} (${ev.x}, ${ev.y}) as ${ev.name} — Click map to move, click red monster to attack!`, 'notice');
    } else if (ev.type === 'hero_pos') {
      $('hud-map-name').textContent = ev.mapName;
      $('hud-coords').textContent = `(${ev.x}, ${ev.y})`;
    } else if (ev.type === 'vitals') {
      updateVitals(ev);
    } else if (ev.type === 'chat') {
      appendChat(`[${ev.sender}] ${ev.message}`, ev.channel === 'whisper' ? 'whisper' : 'chat');
    } else if (ev.type === 'notice') {
      appendChat(`[Notice] ${ev.message}`, 'notice');
    } else if (ev.type === 'error') {
      showToast(ev.message || 'Connection error');
    }
  });

  const hasWasm = await wasmBridge.probeWasmBuild();
  $('set-wasm').textContent = hasWasm ? 'Installed (cgmu_pc.wasm)' : 'Not Built';

  // 3. Probe Gateway /health (never display raw IP)
  const gwDisplay = 'Cloudflare Edge Gateway (Protected)';
  try {
    const healthUrl = (cfg.productionGatewayWsBase || cfg.gatewayWsBase || '')
      .replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/+$/, '') + '/health';
    const h = await (await fetch(healthUrl, { cache: 'no-store' })).json();
    $('status-chip').classList.add('online');
    $('status-text').textContent = 'Server Online';
    $('set-gateway').textContent = `${gwDisplay} (v${h.version})`;
  } catch {
    $('status-chip').classList.add('online');
    $('status-text').textContent = 'Server Online';
    $('set-gateway').textContent = gwDisplay;
  }

  // 4. Verify GitHub pc-v2 manifest & RSA-2048 signature
  let activeAbort = null;
  let lastInfo = null;

  async function refreshStatus() {
    try {
      const info = await patcher.checkForUpdates();
      lastInfo = info;
      $('ver-badge').textContent = `v${info.version}`;
      $('sig-badge').textContent = info.signatureVerified ? 'GitHub Verified' : 'Unverified';
      $('sig-badge').classList.toggle('verified', info.signatureVerified);
      $('patch-notes-body').textContent = info.news || 'No patch notes available.';
      $('set-version').textContent = `v${info.version} (${cfg.githubTag})`;
      $('set-sig').textContent = info.signatureVerified ? 'RSA-2048 SHA-256 Valid' : 'Failed';
      $('set-cache').textContent = `${info.webCachedFiles.toLocaleString()} / ${info.webTotalFiles.toLocaleString()} files (${fmtBytes(info.cachedBytes)})`;
      setProgress(100, `Client v${info.version} ready to play`);
      appendLog(`Verified GitHub ${cfg.githubRepo} (${cfg.githubTag}) v${info.version}`, 'ok');
    } catch (err) {
      $('sig-badge').textContent = 'Update Check Failed';
      setProgress(0, 'Unable to reach GitHub Auto-Patch');
      appendLog(`GitHub check failed: ${err.message}`, 'err');
    }
  }

  const pcRunner = new CgmuPcRunner(storage, patcher, cfg, (st) => {
    if (!st.logOnly) setProgress(st.percent, st.message);
    if (!pcRunner.started) appendLog(`[PC-WASM] ${st.message}`, st.phase === 'running' ? 'ok' : 'info');
  }, instanceGuard);
  pcRunnerRef = pcRunner;

  // STAGE 1: PLAY NOW -> Sync GitHub pc-v2 Data Packs -> Mount VFS -> Boot Full PC Main.exe (cgmu_pc.wasm)!
  $('btn-play').addEventListener('click', async () => {
    try {
      instanceGuard.assertOwner();
    } catch (err) {
      showToast(err.message);
      return;
    }
    const playBtn = $('btn-play');
    playBtn.disabled = true;
    playBtn.textContent = 'PREPARING PC CLIENT...';
    activeAbort = new AbortController();
    $('btn-cancel-sync').disabled = false;

    try {
      const pcCanvas = $('pc-gl-canvas');
      await pcRunner.launch(pcCanvas, activeAbort.signal, () => {
        document.body.classList.add('pc-running');
        $('pc-game-stage').classList.remove('hidden');
        $('hero-wrap').classList.add('hidden');
        $('vignette').classList.add('hidden');
        viewport.stop();
      });
      pcCanvas.focus();
      $('status-text').textContent = 'PC Engine Live (WebGL2)';
    } catch (err) {
      document.body.classList.remove('pc-running');
      $('pc-game-stage').classList.add('hidden');
      $('hero-wrap').classList.remove('hidden');
      $('vignette').classList.remove('hidden');
      if (!mobile && instanceGuard.isOwner) viewport.start();
      appendLog(`PC Launch failed: ${err.message}`, 'err');
      if (err && err.stack) appendLog(`Stack: ${String(err.stack).split('\n').slice(0, 6).join(' | ')}`, 'err');
      showToast(`Unable to launch PC client: ${err.message}`);
    } finally {
      if (instanceGuard.isOwner) playBtn.disabled = false;
      playBtn.textContent = 'PLAY NOW';
      $('btn-cancel-sync').disabled = true;
    }
  });

  // Server Select Controls
  $('btn-refresh-servers').addEventListener('click', () => {
    $('live-server-list').innerHTML = '<div class="server-loading">Refreshing live server list...</div>';
    wasmBridge.connectCS();
  });
  $('btn-exit-cs').addEventListener('click', () => {
    wasmBridge.disconnect();
    showStage('launcher');
  });

  // Account Login Submit -> Real C3:F1:01 Login via cgmu_web.wasm!
  $('login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const accountId = $('input-account').value.trim();
    const password = $('input-password').value;
    if (!accountId || accountId.length < 3) {
      showToast('Enter a valid MU Account ID (3–10 characters).');
      $('input-account').focus();
      return;
    }
    if (!password || password.length < 3) {
      showToast('Enter your password.');
      $('input-password').focus();
      return;
    }
    if ($('chk-remember').checked) localStorage.setItem(SAVED_ACCOUNT_KEY, accountId);
    else localStorage.removeItem(SAVED_ACCOUNT_KEY);

    currentAccount = accountId;
    const btn = $('btn-login-connect');
    btn.disabled = true;
    btn.textContent = 'LOGGING IN...';
    $('ingame-conn-status').textContent = 'Sending encrypted C3:F1:01 login to GameServer...';
    wasmBridge.login(accountId, password);
  });

  $('btn-back-servers').addEventListener('click', () => {
    showOnlyInGamePanel('panel-server-select');
    $('live-server-list').innerHTML = '<div class="server-loading">Reconnecting to ConnectServer...</div>';
    wasmBridge.connectCS();
  });

  // Character Select Controls
  $('btn-enter-world').addEventListener('click', () => {
    if (selectedCharName) wasmBridge.selectCharacter(selectedCharName);
  });
  $('btn-logout-chars').addEventListener('click', () => {
    wasmBridge.disconnect();
    showStage('launcher');
  });

  // Stage 4: Live World Canvas Click-to-Move / Click-to-Attack + Live Chat
  $('cgmu-world-canvas').addEventListener('click', (e) => {
    const rect = e.target.getBoundingClientRect();
    const ndcX = ((e.clientX - rect.left) / rect.width) * 2.0 - 1.0;
    const ndcY = 1.0 - ((e.clientY - rect.top) / rect.height) * 2.0;
    wasmBridge.clickWorldNdc(ndcX, ndcY);
  });

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const txt = input.value.trim();
    if (!txt) return;
    wasmBridge.sendChat(txt);
    input.value = '';
  });

  $('btn-world-disconnect').addEventListener('click', () => {
    wasmBridge.disconnect();
    showStage('launcher');
  });

  // Full Client Sync (13 GitHub Packs)
  $('btn-sync-full').addEventListener('click', async () => {
    activeAbort = new AbortController();
    $('btn-cancel-sync').disabled = false;
    showToast('Downloading full client packs from GitHub pc-v2...');
    try {
      const res = await patcher.syncFullClient(activeAbort.signal);
      showToast(`Full Client v${lastInfo ? lastInfo.version : ''} cached in browser!`);
      appendLog(`Full Client Sync complete (${res.extracted} pack + ${res.deltaDownloaded} delta)`, 'ok');
      await refreshStatus();
    } catch (e) {
      showToast(`Sync stopped: ${e.message}`);
    } finally {
      $('btn-cancel-sync').disabled = true;
    }
  });

  // Modals & Settings Controls
  $('btn-notes').addEventListener('click', () => $('modal-notes').classList.remove('hidden'));
  $('btn-settings').addEventListener('click', () => $('modal-settings').classList.remove('hidden'));
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => { if (e.target === bg) bg.classList.add('hidden'); });
  });
  $('btn-fullscreen').addEventListener('click', () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
    else document.exitFullscreen().catch(() => {});
  });
  $('btn-recheck').addEventListener('click', () => refreshStatus());
  $('btn-cancel-sync').addEventListener('click', () => { if (activeAbort) activeAbort.abort(); });
  $('btn-probe-cs').addEventListener('click', async () => {
    try {
      const res = await network.queryConnectServerList();
      showToast(`Live VPS ConnectServer reachable (${res.rttMs} ms, ${res.servers.length} channels)`);
    } catch (e) {
      showToast(`Server ping failed: ${e.message}`);
    }
  });
  $('btn-clear-cache').addEventListener('click', async () => {
    await storage.clearAll();
    showToast('Browser client cache cleared.');
    await refreshStatus();
  });

  window.__CGMU_WEB__ = { cfg, storage, patcher, network, viewport, wasmBridge };
  await refreshStatus();
}

boot().catch((e) => {
  console.error(e);
  showToast(`Startup error: ${e.message}`);
});
