/**
 * cgmu-speed-guard.js
 * Lag-Safe Browser Anti-Speedhack Guard for Chronicle Global Mu S6 Web Edition.
 *  1. Seals performance.now / Performance.prototype.now / Date.now against runtime
 *     console, bookmarklet, Eruda, and userscript speedhack monkey-patching.
 *  2. Cross-checks active foreground frame clock (performance.now) against the OS
 *     hardware WebAudio crystal (AudioContext.currentTime) to catch document_start
 *     browser speedhack extensions without ever punishing ISP lag or background tabs.
 */

export class CgmuSpeedGuard {
  constructor({ onViolation = () => {} } = {}) {
    this.onViolation = onViolation;
    this.audioCtx = null;
    this.timerId = null;
    this.wasHiddenInWindow = false;
    this.strikes = 0;
    this.triggered = false;
    this.basePerfMs = 0;
    this.baseAudioMs = 0;
    this.nativeFnToString = Function.prototype.toString;
  }

  sealBrowserClocks() {
    try {
      if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
        const boundPerfNow = performance.now.bind(performance);
        try {
          Object.defineProperty(performance, 'now', {
            value: boundPerfNow,
            writable: false,
            configurable: false,
          });
        } catch (_) {}
      }
      if (typeof Performance !== 'undefined' && Performance.prototype && typeof Performance.prototype.now === 'function') {
        try {
          Object.defineProperty(Performance.prototype, 'now', {
            value: Performance.prototype.now,
            writable: false,
            configurable: false,
          });
        } catch (_) {}
      }
      if (typeof Date !== 'undefined' && typeof Date.now === 'function') {
        const boundDateNow = Date.now.bind(Date);
        try {
          Object.defineProperty(Date, 'now', {
            value: boundDateNow,
            writable: false,
            configurable: false,
          });
        } catch (_) {}
      }
    } catch (_) {}
  }

  ensureAudioClock() {
    if (this.audioCtx) {
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      this.audioCtx = new Ctx();
      this.basePerfMs = performance.now();
      this.baseAudioMs = this.audioCtx.currentTime * 1000;
    } catch (_) {
      this.audioCtx = null;
    }
  }

  init() {
    this.sealBrowserClocks();

    document.addEventListener('visibilitychange', () => {
      this.wasHiddenInWindow = true;
      this.resetBaseline();
    });

    const unlock = () => {
      this.ensureAudioClock();
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('touchstart', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });

    this.timerId = window.setInterval(() => this.checkWindow(), 4000);
  }

  resetBaseline() {
    this.basePerfMs = performance.now();
    this.baseAudioMs = this.audioCtx ? (this.audioCtx.currentTime * 1000) : 0;
  }

  checkWindow() {
    if (this.triggered) return;
    if (!document.body.classList.contains('pc-running')) {
      this.resetBaseline();
      return;
    }
    if (document.hidden || this.wasHiddenInWindow) {
      this.wasHiddenInWindow = false;
      this.resetBaseline();
      return;
    }
    if (!this.audioCtx || this.audioCtx.state !== 'running') {
      this.resetBaseline();
      return;
    }

    const nowPerf = performance.now();
    const nowAudio = this.audioCtx.currentTime * 1000;
    const perfDelta = nowPerf - this.basePerfMs;
    const audioDelta = nowAudio - this.baseAudioMs;
    this.basePerfMs = nowPerf;
    this.baseAudioMs = nowAudio;

    // Require a healthy, unthrottled 3.2s..60s hardware audio window so tab throttling/ISP lag never triggers
    if (audioDelta < 3200 || audioDelta > 60000 || perfDelta > 300000 || perfDelta < 0) {
      return;
    }

    // Match VPS SpeedHackGuard Layer B2 tolerance: >35% + 1500ms FASTER than hardware time
    const maxAllowedPerf = audioDelta * 1.35 + 1500;
    if (perfDelta > maxAllowedPerf) {
      this.strikes++;
      if (this.strikes >= 3) {
        this.triggered = true;
        this.onViolation({
          reason: 'CLOCK_SPEEDHACK',
          perfDelta: Math.round(perfDelta),
          audioDelta: Math.round(audioDelta),
          strikes: this.strikes,
        });
      }
    } else if (this.strikes > 0) {
      this.strikes--;
    }
  }
}
