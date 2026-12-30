# ADR-0001: Encrypted Backup Format

- Status: Accepted
- Date: 2026-12-30
- Scope: Finance OS client-side JSON export/restore

## Context

Plaintext JSON backups expose personal financial data to anyone who obtains the file. FIN-SEC-04 requires a passphrase-protected export that round-trips through the existing JSON restore flow, without adding any dependency.

## Decision

Encrypted backups use native WebCrypto (`crypto.subtle`) with AES-GCM (256-bit) authenticated encryption and PBKDF2-HMAC-SHA256 key derivation. The on-disk artifact is a versioned JSON envelope so future algorithm changes remain backward-compatible.

## Format contract

```json
{
  "format": "techtrek-encrypted-backup",
  "version": 1,
  "kdf": "PBKDF2",
  "hash": "SHA-256",
  "iterations": 210000,
  "alg": "AES-GCM",
  "salt": "<base64, 16 bytes>",
  "iv": "<base64, 12 bytes>",
  "ciphertext": "<base64 AES-GCM authenticated ciphertext>"
}
```

- `format` discriminates encrypted envelopes from plaintext budget JSON on restore.
- `salt` and `iv` are generated fresh per export via `crypto.getRandomValues`.
- `iterations` is stored in the header and validated on decrypt (minimum 1000).
- Plaintext is `JSON.stringify(budget)` encoded as UTF-8 before encryption.

## Consequences

- Wrong passphrase and tampered ciphertext both fail AES-GCM authentication and surface as the same opaque error (no oracle).
- Passphrases, derived keys, and plaintext payloads are never logged.
- Restore first attempts decryption only when `format === 'techtrek-encrypted-backup'`; plaintext JSON restore remains available behind an explicit warning.
- Implementation: `src/utils/encryptedBackup.js`, consumed by `src/context/LedgerDataContext.jsx` (export) and `src/components/settings/datasync/ImportExportSubPanel.jsx` (restore).
