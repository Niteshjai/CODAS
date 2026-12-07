import { encryptPII, decryptPII } from '../utils/encryption';

// ═══════════════════════════════════════════════════════════════
// Nominee name snapshots on nominee_update_tasks
// (pre_update_nominee / post_update_nominee)
//
// Both columns hold PII and are stored as encryptPII ciphertext (iv:authTag:ciphertext, hex).
// Rows written before this change may hold the plaintext name in pre_update_nominee, so
// readers go through readNomineeSnapshot(), which decrypts ciphertext and passes legacy
// plaintext through. Never log either value.
// ═══════════════════════════════════════════════════════════════

/** iv (16 bytes) : GCM tag (16 bytes) : ciphertext, all hex — the encryptPII output format. */
const CIPHERTEXT_RE = /^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]*$/i;

export function looksEncrypted(value: string): boolean {
  return CIPHERTEXT_RE.test(value);
}

/**
 * Ciphertext to store as a task's nominee snapshot, from a canonical_assets.nominee_name_enc
 * value. The name is decrypted and re-encrypted (fresh IV) so a malformed or foreign value is
 * never copied through; when it can't be read the snapshot is NULL rather than failing the
 * batch. Returns NULL for an empty input.
 */
export function snapshotFromCanonical(nomineeNameEnc: string | null | undefined): string | null {
  if (!nomineeNameEnc) return null;
  try {
    const name = decryptPII(nomineeNameEnc);
    return name ? encryptPII(name) : null;
  } catch {
    return null;
  }
}

/**
 * Plaintext nominee name from a stored snapshot. Handles both the encrypted format and legacy
 * plaintext rows; returns NULL when the value is empty or is ciphertext that can't be
 * decrypted (wrong key, tampered).
 */
export function readNomineeSnapshot(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!looksEncrypted(stored)) return stored; // legacy plaintext row
  try {
    return decryptPII(stored) || null;
  } catch {
    return null;
  }
}

/**
 * Ciphertext for a stored snapshot: unchanged when already encrypted, encrypted when it is a
 * legacy plaintext value. Used to re-encrypt old rows in place.
 */
export function encryptLegacySnapshot(stored: string | null | undefined): string | null {
  if (!stored) return null;
  return looksEncrypted(stored) ? stored : encryptPII(stored);
}
