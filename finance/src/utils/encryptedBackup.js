// @ts-nocheck
/**
 * Passphrase-encrypted JSON backup envelope (FIN-SEC-04).
 * Uses native WebCrypto AES-GCM + PBKDF2 with zero new dependencies.
 *
 * On-disk format contract (docs/adr/0001-encrypted-backup-format.md):
 *   {
 *     format: 'techtrek-encrypted-backup',
 *     version: 1,
 *     kdf: 'PBKDF2',
 *     hash: 'SHA-256',
 *     iterations: 210000,
 *     alg: 'AES-GCM',
 *     salt: <base64 16 bytes>,
 *     iv: <base64 12 bytes>,
 *     ciphertext: <base64 AES-GCM authenticated ciphertext>
 *   }
 *
 * Invariants:
 * - Never logs passphrases, derived keys, or plaintext financial payloads.
 * - Wrong passphrase and tampered ciphertext both fail AES-GCM authentication
 *   and surface as the same opaque error (no oracle).
 */

export const ENCRYPTED_BACKUP_FORMAT = 'techtrek-encrypted-backup';
export const ENCRYPTED_BACKUP_VERSION = 1;
export const KDF = 'PBKDF2';
export const KDF_HASH = 'SHA-256';
export const ENCRYPTION_ALG = 'AES-GCM';
export const KEY_LENGTH_BITS = 256;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const PBKDF2_ITERATIONS = 210000;
export const MIN_PBKDF2_ITERATIONS = 1000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function deriveKey(passphrase, salt, iterations) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: KDF, salt, iterations, hash: KDF_HASH },
    keyMaterial,
    { name: ENCRYPTION_ALG, length: KEY_LENGTH_BITS },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Returns true when data is an encrypted envelope rather than a plaintext budget.
 * @param {any} data
 * @returns {boolean}
 */
export function isEncryptedBackupEnvelope(data) {
  return Boolean(
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    data.format === ENCRYPTED_BACKUP_FORMAT &&
    typeof data.ciphertext === 'string'
  );
}

/**
 * Encrypts a budget object into a versioned JSON envelope string.
 * @param {Object} budget
 * @param {string} passphrase
 * @returns {Promise<string>}
 */
export async function encryptBackupJson(budget, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('A passphrase is required to encrypt the backup.');
  }
  if (budget === undefined || budget === null) {
    throw new Error('No budget data to encrypt.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const plaintext = encoder.encode(JSON.stringify(budget));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: ENCRYPTION_ALG, iv },
    key,
    plaintext
  ));
  const envelope = {
    format: ENCRYPTED_BACKUP_FORMAT,
    version: ENCRYPTED_BACKUP_VERSION,
    kdf: KDF,
    hash: KDF_HASH,
    iterations: PBKDF2_ITERATIONS,
    alg: ENCRYPTION_ALG,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ciphertext)
  };
  return JSON.stringify(envelope);
}

/**
 * Decrypts an encrypted backup envelope (string or object) back into a budget object.
 * @param {string|Object} envelopeInput
 * @param {string} passphrase
 * @returns {Promise<Object>}
 */
export async function decryptBackupJson(envelopeInput, passphrase) {
  let envelope = envelopeInput;
  if (typeof envelope === 'string') {
    try {
      envelope = JSON.parse(envelope);
    } catch {
      throw new Error('Invalid encrypted backup file.');
    }
  }
  if (!isEncryptedBackupEnvelope(envelope)) {
    throw new Error('Invalid encrypted backup file.');
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('A passphrase is required to decrypt the backup.');
  }
  if (envelope.version !== ENCRYPTED_BACKUP_VERSION) {
    throw new Error('Unsupported encrypted backup version.');
  }
  if (envelope.kdf !== KDF || envelope.hash !== KDF_HASH || envelope.alg !== ENCRYPTION_ALG) {
    throw new Error('Unsupported encryption algorithm.');
  }
  const iterations = Number(envelope.iterations);
  if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS) {
    throw new Error('Invalid key derivation parameters.');
  }
  let salt;
  let iv;
  let ciphertext;
  try {
    salt = base64ToBytes(envelope.salt);
    iv = base64ToBytes(envelope.iv);
    ciphertext = base64ToBytes(envelope.ciphertext);
  } catch {
    throw new Error('Invalid encrypted backup file.');
  }
  let key;
  try {
    key = await deriveKey(passphrase, salt, iterations);
  } catch {
    throw new Error('Failed to derive key from passphrase.');
  }
  let plaintext;
  try {
    plaintext = await crypto.subtle.decrypt({ name: ENCRYPTION_ALG, iv }, key, ciphertext);
  } catch {
    throw new Error('Incorrect passphrase or corrupted backup file.');
  }
  try {
    return JSON.parse(decoder.decode(plaintext));
  } catch {
    throw new Error('Incorrect passphrase or corrupted backup file.');
  }
}
