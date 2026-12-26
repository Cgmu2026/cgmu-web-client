/**
 * cgmu-patcher.js
 * Live GitHub Auto-Patch & Full-Client Sync Manager for CGMU Web Client.
 * Pulls directly from Cgmu2026/Cgmu-Auto-Patch (tag: pc-v2) via the CORS relay/Worker,
 * verifies RSA-2048 signatures, decrypts CGMUENC1 blobs & CGMUPK01 packs in-browser,
 * and caches decrypted Data/* files permanently in IndexedDB.
 */

import {
  verifyManifestSignature,
  deriveAesKey,
  unprotectBlob,
  extractEncryptedPack,
  sha256Hex,
} from './cgmu-crypto.js?v=2.0.42';

function flatAssetUrl(relayBase, relPath) {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const flat = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean;
  return relayBase.replace(/\/+$/, '') + '/' + encodeURIComponent(flat);
}

export class CgmuPatcher {
  constructor(config, storage, onProgress = () => {}) {
    this.config = config;
    this.storage = storage;
    this.onProgress = onProgress;
    this.manifest = null;
    this.manifestByPath = new Map();
    this.aesKey = null;
    this.signatureVerified = false;
  }

  async fetchBytes(url, signal, onChunk) {
    const res = await fetch(url, { signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    const total = Number(res.headers.get('Content-Length') || 0);
    if (!res.body || !onChunk) {
      const ab = await res.arrayBuffer();
      if (onChunk) onChunk(ab.byteLength, total || ab.byteLength);
      return new Uint8Array(ab);
    }
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onChunk(loaded, total);
    }
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  /**
   * 1. Fetch cgmu-release.json -> fetch release-X-Y-Z.json & .sig -> verify RSA-2048 signature!
   */
  async checkForUpdates(signal) {
    this.onProgress({ phase: 'pointer', message: 'Checking GitHub pc-v2 release pointer...', percent: 5 });
    const ptrUrl = flatAssetUrl(this.config.githubRelayBase, 'cgmu-release.json') + '?t=' + Date.now();
    const ptrBytes = await this.fetchBytes(ptrUrl, signal);
    const ptr = JSON.parse(new TextDecoder().decode(ptrBytes));
    if (!ptr.Manifest || !ptr.Signature) {
      throw new Error('Invalid cgmu-release.json pointer');
    }

    this.onProgress({ phase: 'manifest', message: `Downloading ${ptr.Manifest} + RSA-2048 signature...`, percent: 25 });
    const [manifestBytes, sigBytes] = await Promise.all([
      this.fetchBytes(flatAssetUrl(this.config.githubRelayBase, ptr.Manifest), signal),
      this.fetchBytes(flatAssetUrl(this.config.githubRelayBase, ptr.Signature), signal),
    ]);

    this.onProgress({ phase: 'verify', message: 'Verifying RSA-2048 SHA-256 signature...', percent: 55 });
    const ok = await verifyManifestSignature(manifestBytes, sigBytes, this.config.publicKeyXml);
    if (!ok) {
      throw new Error('SECURITY BLOCK: GitHub manifest RSA-2048 signature verification FAILED!');
    }
    this.signatureVerified = true;
    this.aesKey = await deriveAesKey(this.config.publicKeyXml);

    this.manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
    this.manifestByPath.clear();
    for (const f of this.manifest.files || []) {
      const norm = f.path.replace(/\\/g, '/');
      this.manifestByPath.set(norm, { ...f, path: norm });
    }

    const cached = await this.storage.getCachedIndex();
    const installedVersion = await this.storage.getMeta('installedVersion');

    // Only Data/* files are relevant for Web Client (skip Windows .exe/.dll)
    let webTotalFiles = 0;
    let webCachedFiles = 0;
    let missingBytes = 0;
    for (const [p, f] of this.manifestByPath.entries()) {
      if (!this.isWebAssetPath(p)) continue;
      webTotalFiles++;
      if (cached.index.get(p) === f.sha256.toLowerCase()) {
        webCachedFiles++;
      } else {
        missingBytes += f.size;
      }
    }

    this.onProgress({
      phase: 'ready',
      message: `Verified GitHub Release v${this.manifest.version} (RSA-2048 OK | ${this.manifest.files.length.toLocaleString()} manifest files)`,
      percent: 100,
    });

    return {
      version: this.manifest.version,
      date: this.manifest.date,
      news: this.manifest.news || '',
      totalManifestFiles: this.manifest.files.length,
      packCount: (this.manifest.packs || []).length,
      webTotalFiles,
      webCachedFiles,
      cachedBytes: cached.totalBytes,
      missingBytes,
      installedVersion,
      signatureVerified: true,
    };
  }

  isWebAssetPath(relPath) {
    const low = relPath.toLowerCase();
    if (!low.startsWith('data/')) return false;
    // Skip large MP3/WAV audio folders to keep browser MEMFS lightweight and fast
    if (low.startsWith('data/music/') || low.startsWith('data/sound/')) return false;
    return true;
  }

  /**
   * Instant On-Demand Fetch: returns decrypted bytes for ANY Data/* file directly from
   * IndexedDB cache or streams + decrypts + SHA-256-verifies its CGMUENC1 blob from GitHub pc-v2!
   */
  async getAsset(relPath, signal) {
    if (!this.manifest) await this.checkForUpdates(signal);
    const norm = relPath.replace(/\\/g, '/');
    let entry = this.manifestByPath.get(norm);
    if (!entry) {
      // Case-insensitive lookup (MU paths mix Data/Interface/*.OZJ and *.ozj)
      const low = norm.toLowerCase();
      for (const [k, v] of this.manifestByPath.entries()) {
        if (k.toLowerCase() === low) {
          entry = v;
          break;
        }
      }
    }
    if (!entry) throw new Error(`Asset not found in GitHub manifest: ${relPath}`);

    const cached = await this.storage.getFile(entry.path);
    if (cached && cached.sha256 === entry.sha256.toLowerCase()) {
      return { path: entry.path, bytes: cached.bytes, sha256: cached.sha256, fromCache: true };
    }

    const blobUrl = flatAssetUrl(this.config.githubRelayBase, entry.payload);
    let encBytes;
    try {
      encBytes = await this.fetchBytes(blobUrl, signal);
    } catch (err) {
      if (String(err.message).includes('HTTP 404')) {
        throw new Error(`${entry.path} is packaged inside GitHub Full-Client Packs (cgmu-pack-01..13.cgmupack). Click "Sync Full Client (13 Packs)" to unpack it into IndexedDB.`);
      }
      throw err;
    }
    const plainBytes = await unprotectBlob(encBytes, this.aesKey);
    const actualSha = await sha256Hex(plainBytes);
    if (actualSha !== entry.sha256.toLowerCase()) {
      throw new Error(`SHA-256 mismatch decrypting ${entry.path}: expected ${entry.sha256}, got ${actualSha}`);
    }
    await this.storage.putFile(entry.path, plainBytes, actualSha);
    return { path: entry.path, bytes: plainBytes, sha256: actualSha, fromCache: false };
  }

  /**
   * Sync Core Essential Assets (fast startup: live delta blobs on GitHub pc-v2).
   */
  async syncCoreAssets(signal) {
    if (!this.manifest) await this.checkForUpdates(signal);
    const targets = [...(this.config.corePreviewAssets || [])];

    let done = 0;
    const results = [];
    for (const p of targets) {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const res = await this.getAsset(p, signal);
      results.push(res);
      done++;
      this.onProgress({
        phase: 'core-sync',
        message: `Synced core asset ${done}/${targets.length}: ${p}`,
        percent: Math.round((done / targets.length) * 100),
      });
    }
    await this.storage.setMeta('installedVersion', this.manifest.version);
    return results;
  }

  /**
   * Full Client Sync Mode: downloads & unpacks all 13 CGMUPK01 packs + delta blobs
   * directly from GitHub pc-v2 into persistent IndexedDB storage.
   */
  async syncFullClient(signal) {
    if (!this.manifest) await this.checkForUpdates(signal);
    const cached = await this.storage.getCachedIndex();
    const manifestLowPaths = new Set();
    const needed = new Map();
    for (const [p, f] of this.manifestByPath.entries()) {
      if (!this.isWebAssetPath(p)) continue;
      manifestLowPaths.add(p.toLowerCase());
      if (cached.index.get(p) !== f.sha256.toLowerCase()) {
        needed.set(p, f);
      }
    }

    // Prune retired/removed assets (e.g. old deleted CGMSkins) from IndexedDB
    if (typeof this.storage.deleteFiles === 'function') {
      const stalePaths = [];
      for (const cachedPath of cached.index.keys()) {
        if (!manifestLowPaths.has(String(cachedPath).replace(/\\/g, '/').toLowerCase())) {
          stalePaths.push(cachedPath);
        }
      }
      if (stalePaths.length > 0) {
        await this.storage.deleteFiles(stalePaths);
      }
    }

    const totalNeeded = needed.size;
    if (totalNeeded === 0) {
      await this.storage.setMeta('installedVersion', this.manifest.version);
      this.onProgress({ phase: 'complete', message: `Full Client v${this.manifest.version} already 100% up to date!`, percent: 100 });
      return { extracted: 0, deltaDownloaded: 0 };
    }

    let extractedTotal = 0;
    const packs = this.manifest.packs || [];
    for (let i = 0; i < packs.length && needed.size > 0; i++) {
      const pk = packs[i];
      const packUrl = flatAssetUrl(this.config.githubRelayBase, pk.path);
      this.onProgress({
        phase: 'pack-download',
        message: `Downloading GitHub Full-Client Pack ${i + 1}/${packs.length} (${(pk.size / 1048576).toFixed(1)} MB)...`,
        percent: Math.round((i / packs.length) * 90),
      });

      const encPack = await this.fetchBytes(packUrl, signal, (loaded, total) => {
        const sub = total ? (loaded / total) : 0;
        this.onProgress({
          phase: 'pack-download',
          message: `Pack ${i + 1}/${packs.length}: ${(loaded / 1048576).toFixed(1)} / ${(pk.size / 1048576).toFixed(1)} MB`,
          percent: Math.round(((i + sub) / packs.length) * 90),
        });
      });

      const actualPackSha = await sha256Hex(encPack);
      if (actualPackSha !== pk.sha256.toLowerCase()) {
        throw new Error(`Pack SHA-256 mismatch on ${pk.path}`);
      }

      this.onProgress({
        phase: 'pack-extract',
        message: `Decrypting & caching Pack ${i + 1}/${packs.length}...`,
        percent: Math.round(((i + 0.95) / packs.length) * 90),
      });

      const count = await extractEncryptedPack(
        encPack,
        this.aesKey,
        needed,
        async (relPath, bytes, sha) => {
          await this.storage.putFile(relPath, bytes, sha);
        },
        signal
      );
      extractedTotal += count;
    }

    // Download any remaining delta blobs (newer patches since base packs were cut)
    let deltaDone = 0;
    const remaining = Array.from(needed.values());
    for (const f of remaining) {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      await this.getAsset(f.path, signal);
      deltaDone++;
      this.onProgress({
        phase: 'delta',
        message: `Patching delta file ${deltaDone}/${remaining.length}: ${f.path}`,
        percent: 90 + Math.round((deltaDone / remaining.length) * 10),
      });
    }

    await this.storage.setMeta('installedVersion', this.manifest.version);
    this.onProgress({
      phase: 'complete',
      message: `Full Client v${this.manifest.version} ready! (${extractedTotal} from packs + ${deltaDone} patched blobs)`,
      percent: 100,
    });
    return { extracted: extractedTotal, deltaDownloaded: deltaDone };
  }
}
