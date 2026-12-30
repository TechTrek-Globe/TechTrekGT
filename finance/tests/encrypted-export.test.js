// tests/encrypted-export.test.js
// FIN-SEC-04: passphrase-encrypted JSON backup round-trip + rejection.
// Uses native WebCrypto (crypto.subtle), no network, no IndexedDB.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  encryptBackupJson,
  decryptBackupJson,
  isEncryptedBackupEnvelope,
  ENCRYPTED_BACKUP_FORMAT,
  ENCRYPTED_BACKUP_VERSION
} from '../src/utils/encryptedBackup.js';

const sampleBudget = {
  schemaVersion: 9,
  accounts: [{ id: 'acc-1', name: 'Checking', startingBalance: 100.5 }],
  people: [{ id: 'person-1', name: 'Alex' }],
  bills: [{ id: 'bill-1', name: 'Rent', amount: 1850 }],
  dailyMatrix: { 'acc-1_2026-01_1_other_desc': 'manual note' }
};

describe('FIN-SEC-04: encrypted backup export round-trip', () => {
  it('round-trips a budget through AES-GCM + PBKDF2 with a matching passphrase', async () => {
    const envelope = await encryptBackupJson(sampleBudget, 'correct horse battery staple');
    assert.ok(typeof envelope === 'string');

    const parsed = JSON.parse(envelope);
    assert.equal(parsed.format, ENCRYPTED_BACKUP_FORMAT);
    assert.equal(parsed.version, ENCRYPTED_BACKUP_VERSION);
    assert.equal(parsed.kdf, 'PBKDF2');
    assert.equal(parsed.alg, 'AES-GCM');
    assert.ok(parsed.salt);
    assert.ok(parsed.iv);
    assert.ok(parsed.ciphertext);

    const decrypted = await decryptBackupJson(envelope, 'correct horse battery staple');
    assert.deepEqual(decrypted, sampleBudget);
  });

  it('rejects a wrong passphrase with an opaque error', async () => {
    const envelope = await encryptBackupJson(sampleBudget, 'correct horse battery staple');
    await assert.rejects(
      () => decryptBackupJson(envelope, 'wrong passphrase'),
      /Incorrect passphrase or corrupted backup file/
    );
  });

  it('rejects a tampered ciphertext (AES-GCM authentication failure)', async () => {
    const envelope = await encryptBackupJson(sampleBudget, 'correct horse battery staple');
    const tampered = JSON.parse(envelope);
    // Flip a base64 character in the ciphertext without changing length.
    const cipherBytes = tampered.ciphertext;
    const first = cipherBytes[0] === 'A' ? 'B' : 'A';
    tampered.ciphertext = first + cipherBytes.slice(1);
    await assert.rejects(
      () => decryptBackupJson(JSON.stringify(tampered), 'correct horse battery staple'),
      /Incorrect passphrase or corrupted backup file/
    );
  });

  it('rejects an unsupported envelope version', async () => {
    const envelope = await encryptBackupJson(sampleBudget, 'correct horse battery staple');
    const bad = JSON.parse(envelope);
    bad.version = 999;
    await assert.rejects(
      () => decryptBackupJson(JSON.stringify(bad), 'correct horse battery staple'),
      /Unsupported encrypted backup version/
    );
  });

  it('detects encrypted envelopes vs plaintext budgets', async () => {
    const envelope = JSON.parse(await encryptBackupJson(sampleBudget, 'pass'));
    assert.equal(isEncryptedBackupEnvelope(envelope), true);
    assert.equal(isEncryptedBackupEnvelope(sampleBudget), false);
    assert.equal(isEncryptedBackupEnvelope(null), false);
    assert.equal(isEncryptedBackupEnvelope('{}'), false);
  });

  it('rejects a missing passphrase without deriving a key', async () => {
    await assert.rejects(
      () => encryptBackupJson(sampleBudget, ''),
      /A passphrase is required/
    );
  });
});
