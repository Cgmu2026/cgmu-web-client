/**
 * cgmu-single-instance.js
 * Strict 1-Client-Per-Browser enforcement (blocks multi-tab / multi-window in the same browser).
 *
 * Uses 3 coordinated browser mechanisms:
 *   1. Web Locks API (navigator.locks) — kernel/browser-managed exclusive lock (zero stale lock on crash/close)
 *   2. BroadcastChannel ('cgmu_single_client_bc_v1') — instant cross-tab active session enforcement
 *   3. localStorage heartbeat ('cgmu_single_client_hb_v1') — fallback for mobile WebViews without Web Locks
 */

const LOCK_NAME = 'cgmu_web_single_client_lock_v1';
const BC_NAME = 'cgmu_single_client_bc_v1';
const LS_KEY = 'cgmu_single_client_hb_v1';
const HB_INTERVAL_MS = 2000;
const HB_STALE_MS = 5500;

export class CgmuSingleInstanceGuard {
  constructor({ onBlocked = () => {}, onAcquired = () => {} } = {}) {
    this.tabId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    this.claimedAt = Date.now();
    this.isOwner = false;
    this.inGame = false;
    this.onBlocked = onBlocked;
    this.onAcquired = onAcquired;
    this.bc = null;
    this.hbTimer = null;
    this.pollTimer = null;
    this._releaseLock = null;
  }

  async init() {
    this._setupBroadcastChannel();
    this._setupUnloadCleanup();

    // Primary path: Browser-managed exclusive Web Lock (Chrome, Edge, Firefox, Safari iOS 15.4+, Android)
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
      let checkedImmediate = false;
      navigator.locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
        checkedImmediate = true;
        if (!lock) {
          this._becomeBlocked();
          this._waitForWebLockQueue();
          return;
        }
        this._becomeOwner();
        await new Promise((resolve) => {
          this._releaseLock = resolve;
        });
      }).catch(() => {
        if (!checkedImmediate) this._initFallbackLock();
      });

      // Give immediate lock callback a microtask tick to settle before boot proceeds
      await new Promise((r) => setTimeout(r, 30));
      return this.isOwner;
    }

    // Fallback path for older mobile WebViews without navigator.locks
    return this._initFallbackLock();
  }

  _waitForWebLockQueue() {
    if (!navigator.locks || typeof navigator.locks.request !== 'function') return;
    navigator.locks.request(LOCK_NAME, async (lock) => {
      if (!lock) return;
      this._becomeOwner();
      await new Promise((resolve) => {
        this._releaseLock = resolve;
      });
    }).catch(() => {});
  }

  async _initFallbackLock() {
    const existing = this._readHeartbeat();
    const now = Date.now();
    if (existing && existing.tabId !== this.tabId && (now - existing.ts) < HB_STALE_MS) {
      this._becomeBlocked();
      this._startFallbackWaitPoll();
      return false;
    }

    // Probe via BroadcastChannel for 160ms in case localStorage was cleared
    let activePeer = false;
    const onPong = (ev) => {
      const d = ev.data;
      if (d && d.type === 'ACTIVE_OWNER' && d.tabId !== this.tabId) {
        activePeer = true;
      }
    };
    if (this.bc) {
      this.bc.addEventListener('message', onPong);
      try { this.bc.postMessage({ type: 'PING_OWNER', tabId: this.tabId }); } catch {}
      await new Promise((r) => setTimeout(r, 160));
      this.bc.removeEventListener('message', onPong);
    }

    if (activePeer) {
      this._becomeBlocked();
      this._startFallbackWaitPoll();
      return false;
    }

    this._becomeOwner();
    return true;
  }

  _startFallbackWaitPoll() {
    clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (this.isOwner) {
        clearInterval(this.pollTimer);
        return;
      }
      const hb = this._readHeartbeat();
      if (!hb || (Date.now() - hb.ts) >= HB_STALE_MS) {
        clearInterval(this.pollTimer);
        this._becomeOwner();
      }
    }, 1500);
  }

  _setupBroadcastChannel() {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      this.bc = new BroadcastChannel(BC_NAME);
      this.bc.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || msg.tabId === this.tabId) return;

        if (msg.type === 'PING_OWNER' && this.isOwner) {
          try {
            this.bc.postMessage({
              type: 'ACTIVE_OWNER',
              tabId: this.tabId,
              claimedAt: this.claimedAt,
              inGame: this.inGame,
            });
          } catch {}
        } else if (msg.type === 'OWNER_CLOSED' && !this.isOwner) {
          // If fallback mode is active, try claiming immediately
          if (!navigator.locks) {
            clearInterval(this.pollTimer);
            this._initFallbackLock();
          }
        } else if (msg.type === 'CLAIM_OWNER' && this.isOwner) {
          // Tie-breaker if two fallback tabs raced simultaneously: in-game or earlier claimedAt wins
          const iWin = (this.inGame && !msg.inGame) ||
                       (this.inGame === msg.inGame && this.claimedAt <= msg.claimedAt);
          if (iWin) {
            try {
              this.bc.postMessage({
                type: 'ACTIVE_OWNER',
                tabId: this.tabId,
                claimedAt: this.claimedAt,
                inGame: this.inGame,
              });
            } catch {}
          } else if (!this.inGame) {
            this._becomeBlocked();
          }
        } else if (msg.type === 'ACTIVE_OWNER' && this.isOwner && !this.inGame && !navigator.locks) {
          const theyWin = msg.inGame || msg.claimedAt < this.claimedAt;
          if (theyWin) {
            this._becomeBlocked();
            this._startFallbackWaitPoll();
          }
        }
      };
    } catch {
      this.bc = null;
    }
  }

  _becomeOwner() {
    if (this.isOwner) return;
    this.isOwner = true;
    this.claimedAt = Date.now();
    this._writeHeartbeat();
    clearInterval(this.hbTimer);
    this.hbTimer = setInterval(() => this._writeHeartbeat(), HB_INTERVAL_MS);
    if (this.bc) {
      try {
        this.bc.postMessage({
          type: 'CLAIM_OWNER',
          tabId: this.tabId,
          claimedAt: this.claimedAt,
          inGame: this.inGame,
        });
      } catch {}
    }
    this.onAcquired();
  }

  _becomeBlocked() {
    this.isOwner = false;
    clearInterval(this.hbTimer);
    this.hbTimer = null;
    this.onBlocked();
  }

  markInGame(active = true) {
    this.inGame = Boolean(active);
    if (this.isOwner) this._writeHeartbeat();
  }

  assertOwner() {
    if (!this.isOwner) {
      this.onBlocked();
      throw new Error('1 Client Per Browser Only: Close the other open CGMU tab first.');
    }
  }

  _readHeartbeat() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  _writeHeartbeat() {
    if (!this.isOwner) return;
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        tabId: this.tabId,
        claimedAt: this.claimedAt,
        inGame: this.inGame,
        ts: Date.now(),
      }));
    } catch {}
  }

  _setupUnloadCleanup() {
    const cleanup = () => {
      clearInterval(this.hbTimer);
      clearInterval(this.pollTimer);
      if (this.isOwner) {
        try {
          const cur = this._readHeartbeat();
          if (cur && cur.tabId === this.tabId) localStorage.removeItem(LS_KEY);
        } catch {}
        if (this.bc) {
          try { this.bc.postMessage({ type: 'OWNER_CLOSED', tabId: this.tabId }); } catch {}
        }
      }
      if (this._releaseLock) {
        const rel = this._releaseLock;
        this._releaseLock = null;
        rel();
      }
    };
    window.addEventListener('pagehide', cleanup);
    window.addEventListener('beforeunload', cleanup);
  }
}
