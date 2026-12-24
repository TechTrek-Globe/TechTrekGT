/**
 * functions/utils/ebayWebhookCrypto.js - eBay Notification API asymmetric signature verification
 * and payload fingerprinting helpers using WebCrypto.
 */

import {
  fetchWithTimeout,
  getEbayApiBase,
  getEbayApplicationToken,
  isEbaySandbox
} from '../api/ebay/tokenHelper.js';

const PUBLIC_KEY_TTL_MS = 24 * 60 * 60 * 1000;
const PUBLIC_KEY_KV_TTL_SEC = 86400;
const MAX_PUBLIC_KEY_CACHE_SIZE = 64;
const publicKeyMemCache = new Map();

export function clearPublicKeyCache() {
  publicKeyMemCache.clear();
}

export function isValidEbayKeyId(kid) {
  return typeof kid === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(kid.trim());
}

/**
 * Computes lowercase SHA-256 hex digest of raw request bytes.
 * @param {ArrayBuffer|Uint8Array|string} rawBody
 * @returns {Promise<string>}
 */
export async function sha256Hex(rawBody) {
  const bytes = typeof rawBody === 'string'
    ? new TextEncoder().encode(rawBody)
    : (rawBody instanceof ArrayBuffer ? new Uint8Array(rawBody) : rawBody);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Parses eBay's Base64-encoded JSON X-EBAY-SIGNATURE envelope ({ alg, kid, signature, digest }).
 * Returns null when the header is a plain HMAC hex/base64 string so callers fall back to HMAC.
 * @param {string} signatureHeader
 * @returns {{ alg: string, kid: string, signature: string, digest: string } | null}
 */
export function parseEbaySignatureHeader(signatureHeader) {
  if (!signatureHeader || typeof signatureHeader !== 'string') return null;
  const trimmed = signatureHeader.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith('sha256=')) return null;

  try {
    const decoded = atob(trimmed);
    if (!decoded.startsWith('{')) return null;
    const parsed = JSON.parse(decoded);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.kid === 'string' &&
      typeof parsed.signature === 'string'
    ) {
      return {
        alg: typeof parsed.alg === 'string' ? parsed.alg.toUpperCase() : 'ECDSA',
        kid: parsed.kid.trim(),
        signature: parsed.signature.trim(),
        digest: typeof parsed.digest === 'string' ? parsed.digest.toUpperCase() : 'SHA256'
      };
    }
  } catch (_) {
    return null;
  }
  return null;
}

/**
 * Decodes a Base64 string into a Uint8Array.
 * @param {string} b64
 * @returns {Uint8Array}
 */
export function base64ToUint8Array(b64) {
  const normalized = String(b64 || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

/**
 * Extracts SPKI DER bytes from a PEM-encoded public key.
 * @param {string} pem
 * @returns {ArrayBuffer|null}
 */
export function pemToArrayBuffer(pem) {
  if (!pem || typeof pem !== 'string') return null;
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  if (!body) return null;
  try {
    return base64ToUint8Array(body).buffer;
  } catch (_) {
    return null;
  }
}

function readDerLength(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if ((first & 0x80) === 0) {
    return { length: first, nextOffset: offset + 1 };
  }
  const numBytes = first & 0x7f;
  if (numBytes === 0 || numBytes > 4 || offset + 1 + numBytes > bytes.length) {
    return null;
  }
  let length = 0;
  for (let i = 0; i < numBytes; i++) {
    length = (length << 8) | bytes[offset + 1 + i];
  }
  return { length, nextOffset: offset + 1 + numBytes };
}

function normalizeDerInteger(intBytes, componentLen) {
  let start = 0;
  // Strip any ASN.1 positive-sign leading 0x00 bytes (e.g. 33-byte integers)
  while (start < intBytes.length - 1 && intBytes[start] === 0x00) {
    start++;
  }
  const stripped = intBytes.subarray(start);
  if (stripped.length > componentLen) {
    return null;
  }
  const out = new Uint8Array(componentLen);
  out.set(stripped, componentLen - stripped.length);
  return out;
}

/**
 * Converts an ASN.1 DER-encoded ECDSA signature (SEQUENCE { INTEGER r, INTEGER s })
 * into IEEE P1363 raw format (r || s, 2 * componentLen bytes) for WebCrypto.
 * Handles 33-byte leading-0x00 integers and <32-byte integers cleanly.
 *
 * @param {Uint8Array} derBytes
 * @param {number} [componentLen=32]
 * @returns {Uint8Array|null}
 */
export function derToP1363(derBytes, componentLen = 32) {
  if (!(derBytes instanceof Uint8Array) || derBytes.length < 8) return null;
  if (derBytes[0] !== 0x30) return null;

  const seqLenInfo = readDerLength(derBytes, 1);
  if (!seqLenInfo) return null;
  const seqEnd = seqLenInfo.nextOffset + seqLenInfo.length;
  if (seqEnd > derBytes.length) return null;

  let pos = seqLenInfo.nextOffset;
  if (pos >= seqEnd || derBytes[pos] !== 0x02) return null;
  const rLenInfo = readDerLength(derBytes, pos + 1);
  if (!rLenInfo) return null;
  const rStart = rLenInfo.nextOffset;
  const rEnd = rStart + rLenInfo.length;
  if (rEnd > seqEnd || rLenInfo.length === 0) return null;

  pos = rEnd;
  if (pos >= seqEnd || derBytes[pos] !== 0x02) return null;
  const sLenInfo = readDerLength(derBytes, pos + 1);
  if (!sLenInfo) return null;
  const sStart = sLenInfo.nextOffset;
  const sEnd = sStart + sLenInfo.length;
  if (sEnd !== seqEnd || sLenInfo.length === 0) return null;

  const rNorm = normalizeDerInteger(derBytes.subarray(rStart, rEnd), componentLen);
  const sNorm = normalizeDerInteger(derBytes.subarray(sStart, sEnd), componentLen);
  if (!rNorm || !sNorm) return null;

  const out = new Uint8Array(componentLen * 2);
  out.set(rNorm, 0);
  out.set(sNorm, componentLen);
  return out;
}

/**
 * Fetches and caches an eBay Notification API public key by kid.
 * Uses L1 isolate Map + L2 RATE_LIMIT_KV (86400s TTL) and AbortSignal.timeout(15000).
 *
 * @param {object} env
 * @param {string} kid
 * @param {{ fetchPublicKey?: Function }} [options]
 * @returns {Promise<{ key: string, algorithm: string, digest: string } | null>}
 */
export async function fetchEbayNotificationPublicKey(env, kid, options = {}) {
  if (!isValidEbayKeyId(kid)) return null;
  const cleanKid = kid.trim();
  const envTag = isEbaySandbox(env) ? 'sbx' : 'prod';
  const memKey = `${envTag}:${cleanKid}`;
  const kvKey = `ebay_notif_pubkey:v1:${envTag}:${cleanKid}`;
  const now = Date.now();

  const memCached = publicKeyMemCache.get(memKey);
  if (memCached && memCached.expiresAt > now) {
    return memCached.record;
  }

  if (env?.RATE_LIMIT_KV) {
    try {
      const kvCached = await env.RATE_LIMIT_KV.get(kvKey, { type: 'json' });
      if (kvCached && kvCached.key) {
        const record = {
          key: kvCached.key,
          algorithm: kvCached.algorithm || 'ECDSA',
          digest: kvCached.digest || 'SHA256'
        };
        if (publicKeyMemCache.size >= MAX_PUBLIC_KEY_CACHE_SIZE) {
          publicKeyMemCache.clear();
        }
        publicKeyMemCache.set(memKey, { record, expiresAt: now + PUBLIC_KEY_TTL_MS });
        return record;
      }
    } catch (_) {
      // Fail-open on KV read errors
    }
  }

  let record = null;
  if (typeof options.fetchPublicKey === 'function') {
    record = await options.fetchPublicKey(cleanKid, env);
  } else {
    let appToken;
    try {
      appToken = await getEbayApplicationToken(env);
    } catch (_) {
      return null;
    }

    const url = `${getEbayApiBase(env)}/commerce/notification/v1/public_key/${encodeURIComponent(cleanKid)}`;
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${appToken}`,
        Accept: 'application/json'
      }
    }, 15000);

    if (!res.ok) {
      await res.body?.cancel?.();
      return null;
    }
    record = await res.json().catch(() => null);
  }

  if (!record || typeof record.key !== 'string' || !record.key.trim()) {
    return null;
  }

  const normalized = {
    key: record.key.trim(),
    algorithm: typeof record.algorithm === 'string' ? record.algorithm.toUpperCase() : 'ECDSA',
    digest: typeof record.digest === 'string' ? record.digest.toUpperCase() : 'SHA256'
  };

  if (publicKeyMemCache.size >= MAX_PUBLIC_KEY_CACHE_SIZE) {
    publicKeyMemCache.clear();
  }
  publicKeyMemCache.set(memKey, { record: normalized, expiresAt: now + PUBLIC_KEY_TTL_MS });

  if (env?.RATE_LIMIT_KV) {
    try {
      await env.RATE_LIMIT_KV.put(kvKey, JSON.stringify(normalized), { expirationTtl: PUBLIC_KEY_KV_TTL_SEC });
    } catch (_) {
      // Fail-open on KV write errors
    }
  }

  return normalized;
}

function resolveDigestName(digest) {
  const d = String(digest || 'SHA256').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (d === 'SHA1') return 'SHA-1';
  if (d === 'SHA384') return 'SHA-384';
  if (d === 'SHA512') return 'SHA-512';
  return 'SHA-256';
}

/**
 * Verifies an eBay Commerce Notification asymmetric signature against raw request bytes.
 * @param {ArrayBuffer|Uint8Array|string} rawBody
 * @param {{ alg?: string, kid: string, signature: string, digest?: string }} parsedEnvelope
 * @param {object} env
 * @param {{ fetchPublicKey?: Function }} [options]
 * @returns {Promise<{ valid: boolean, scheme: string, error?: string }>}
 */
export async function verifyEbayAsymmetricSignature(rawBody, parsedEnvelope, env, options = {}) {
  if (!parsedEnvelope || !isValidEbayKeyId(parsedEnvelope.kid) || !parsedEnvelope.signature) {
    return { valid: false, scheme: 'ebay_ecdsa', error: 'Invalid eBay signature envelope' };
  }

  const rawBytes = typeof rawBody === 'string'
    ? new TextEncoder().encode(rawBody)
    : (rawBody instanceof ArrayBuffer ? new Uint8Array(rawBody) : rawBody);

  let pubRecord;
  try {
    pubRecord = await fetchEbayNotificationPublicKey(env, parsedEnvelope.kid, options);
  } catch (e) {
    return { valid: false, scheme: 'ebay_ecdsa', error: e?.message || 'Public key lookup failed' };
  }

  if (!pubRecord) {
    return { valid: false, scheme: 'ebay_ecdsa', error: 'eBay public key unavailable' };
  }

  const spkiBuf = pemToArrayBuffer(pubRecord.key);
  if (!spkiBuf) {
    return { valid: false, scheme: 'ebay_ecdsa', error: 'Invalid SPKI public key format' };
  }

  const alg = String(parsedEnvelope.alg || pubRecord.algorithm || 'ECDSA').toUpperCase();
  const hashName = resolveDigestName(parsedEnvelope.digest || pubRecord.digest);
  const scheme = alg.includes('RSA') ? 'ebay_rsa' : 'ebay_ecdsa';

  let sigBytes;
  try {
    sigBytes = base64ToUint8Array(parsedEnvelope.signature);
  } catch (_) {
    return { valid: false, scheme, error: 'Malformed base64 signature' };
  }

  try {
    if (scheme === 'ebay_rsa') {
      const key = await crypto.subtle.importKey(
        'spki',
        spkiBuf,
        { name: 'RSASSA-PKCS1-v1_5', hash: hashName },
        false,
        ['verify']
      );
      const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sigBytes, rawBytes);
      return { valid: Boolean(valid), scheme };
    }

    const key = await crypto.subtle.importKey(
      'spki',
      spkiBuf,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const p1363Sig = sigBytes.length === 64 ? sigBytes : derToP1363(sigBytes, 32);
    if (!p1363Sig) {
      return { valid: false, scheme, error: 'Malformed ECDSA DER signature' };
    }
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: hashName },
      key,
      p1363Sig,
      rawBytes
    );
    return { valid: Boolean(valid), scheme };
  } catch (e) {
    return { valid: false, scheme, error: e?.message || 'Asymmetric verification failed' };
  }
}
