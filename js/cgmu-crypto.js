/**
 * cgmu-crypto.js
 * Exact browser WebCrypto implementation of CGMU.Patcher.CryptoTools (Core.cs):
 *   1. RSA-2048 SHA-256 PKCS#1 v1.5 manifest signature verification (release-*.json vs release-*.sig)
 *   2. CGMUENC1 AES-256-CBC + GZip blob decryption
 *   3. CGMUPK01 encrypted full-client pack streaming extraction + SHA-256 verification
 */

const MAGIC_ENC = new Uint8Array([0x43, 0x47, 0x4D, 0x55, 0x45, 0x4E, 0x43, 0x31]); // "CGMUENC1"
const INNER_PACK_MAGIC = 'CGMUPK01';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

function base64ToBase64Url(b64) {
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function bytesToHex(buf) {
  const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256Hex(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return bytesToHex(hash);
}

/**
 * Parse .NET <RSAKeyValue><Modulus>...</Modulus><Exponent>...</Exponent></RSAKeyValue>
 * and import into WebCrypto RSASSA-PKCS1-v1_5 SHA-256 verify key.
 */
export async function importRsaPublicKeyFromXml(publicKeyXml) {
  const modMatch = /<Modulus>([^<]+)<\/Modulus>/i.exec(publicKeyXml);
  const expMatch = /<Exponent>([^<]+)<\/Exponent>/i.exec(publicKeyXml);
  if (!modMatch || !expMatch) {
    throw new Error('Invalid RSAKeyValue XML public key');
  }
  const jwk = {
    kty: 'RSA',
    n: base64ToBase64Url(modMatch[1].trim()),
    e: base64ToBase64Url(expMatch[1].trim()),
    alg: 'RS256',
    ext: true,
  };
  return crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
}

/**
 * Verify release-*.json bytes against RSA-2048 SHA-256 release-*.sig bytes.
 */
export async function verifyManifestSignature(manifestBytes, sigBytes, publicKeyXml) {
  const rsaKey = await importRsaPublicKeyFromXml(publicKeyXml);
  return crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    rsaKey,
    sigBytes,
    manifestBytes
  );
}

/**
 * Derive exact AES-256 key matching Core.cs CryptoTools.DeriveKey(publicKeyXml):
 *   SHA256("CGMU-2026-AES256-KEY-V1::" + publicKeyXml.Trim())
 */
export async function deriveAesKey(publicKeyXml) {
  const material = 'CGMU-2026-AES256-KEY-V1::' + (publicKeyXml || '').trim();
  const rawKey = await crypto.subtle.digest('SHA-256', textEncoder.encode(material));
  return crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
}

function hasMagicEnc(u8) {
  if (u8.length < 24) return false;
  for (let i = 0; i < 8; i++) {
    if (u8[i] !== MAGIC_ENC[i]) return false;
  }
  return true;
}

async function gunzipBytes(gzipBytes) {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(gzipBytes).then(() => writer.close());
  const chunks = [];
  const reader = ds.readable.getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Decrypt a single CGMUENC1 blob (AES-256-CBC + GZip) -> plaintext Uint8Array.
 * If not prefixed with CGMUENC1, returns the original bytes unchanged (matching Core.cs).
 */
export async function unprotectBlob(encBytes, aesKey) {
  const u8 = encBytes instanceof Uint8Array ? encBytes : new Uint8Array(encBytes);
  if (!hasMagicEnc(u8)) {
    return u8;
  }
  const iv = u8.subarray(8, 24);
  const cipher = u8.subarray(24);
  const gzBuf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, aesKey, cipher);
  return gunzipBytes(new Uint8Array(gzBuf));
}

/**
 * BinaryReader helper matching .NET BinaryReader (7-bit LEB128 string + LE Int32/Int64).
 */
class DotNetBinaryReader {
  constructor(u8) {
    this.u8 = u8;
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.pos = 0;
  }
  read7BitEncodedInt() {
    let count = 0;
    let shift = 0;
    while (shift < 35) {
      if (this.pos >= this.u8.length) throw new Error('Unexpected EOF reading 7-bit int');
      const b = this.u8[this.pos++];
      count |= (b & 0x7F) << shift;
      if ((b & 0x80) === 0) return count;
      shift += 7;
    }
    throw new Error('Malformed 7-bit encoded int');
  }
  readString() {
    const len = this.read7BitEncodedInt();
    if (this.pos + len > this.u8.length) throw new Error('Unexpected EOF reading string');
    const s = textDecoder.decode(this.u8.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }
  readInt32() {
    const v = this.dv.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }
  readInt64AsNumber() {
    const lo = this.dv.getUint32(this.pos, true);
    const hi = this.dv.getInt32(this.pos + 4, true);
    this.pos += 8;
    return hi * 4294967296 + lo;
  }
  readBytes(len) {
    if (this.pos + len > this.u8.length) throw new Error('Unexpected EOF reading payload bytes');
    const slice = this.u8.slice(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }
  skip(len) {
    this.pos += len;
  }
}

/**
 * Decrypt and extract a CGMUPK01 encrypted pack (packs/cgmu-pack-XX.cgmupack).
 * Only yields & SHA-256-verifies entries present in neededByPath Map<relPath, PatchFile>.
 */
export async function extractEncryptedPack(encPackBytes, aesKey, neededByPath, onFileExtracted, signal) {
  const rawPack = await unprotectBlob(encPackBytes, aesKey);
  const r = new DotNetBinaryReader(rawPack);
  const magic = r.readString();
  if (magic !== INNER_PACK_MAGIC) {
    throw new Error(`Invalid inner pack magic: ${magic}`);
  }
  const count = r.readInt32();
  let extracted = 0;

  for (let i = 0; i < count; i++) {
    if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const relPath = r.readString().replace(/\\/g, '/');
    const rawSize = r.readInt64AsNumber();
    const expectedSha = r.readString().toLowerCase();

    const needed = neededByPath.get(relPath);
    if (needed && needed.sha256.toLowerCase() === expectedSha && needed.size === rawSize) {
      const fileBytes = r.readBytes(rawSize);
      const actualSha = await sha256Hex(fileBytes);
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 mismatch inside pack for ${relPath}`);
      }
      await onFileExtracted(relPath, fileBytes, expectedSha);
      neededByPath.delete(relPath);
      extracted++;
    } else {
      r.skip(rawSize);
    }
  }
  return extracted;
}
