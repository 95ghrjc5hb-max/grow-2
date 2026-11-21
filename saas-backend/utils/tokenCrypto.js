// saas-backend/utils/tokenCrypto.js
import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // 96-bit IV (24 hex chars)
const AUTH_TAG_BYTES = 16; // 128-bit GCM auth tag (32 hex chars)

// Strict format: 24-hex IV : 32-hex authTag : even-length hex ciphertext
const ENCRYPTED_FORMAT_REGEX = /^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]{2,}$/i;

function getMasterKey() {
  const rawKey = (process.env.ENCRYPTION_KEY || '').trim().replace(/^["']|["']$/g, '');
  if (!/^[0-9a-fA-F]{64}$/.test(rawKey)) {
    throw new Error(
      '[tokenCrypto] Invalid or missing ENCRYPTION_KEY. Must be a 64-character hex string (32 bytes).'
    );
  }
  return Buffer.from(rawKey, 'hex');
}

/**
 * Checks if a value is already in iv:authTag:ciphertext format.
 * Plain tokens (IGAA..., shpat_..., EAA...) always return false.
 */
export function isEncrypted(value) {
  if (!value || typeof value !== 'string') return false;
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  return ENCRYPTED_FORMAT_REGEX.test(value) && parts[2].length % 2 === 0;
}

/**
 * Encrypts a plain token using AES-256-GCM with a random 12-byte IV.
 * Idempotent: if already encrypted, returns as-is (prevents double encryption).
 */
export function encryptToken(plainText) {
  if (plainText === null || plainText === undefined || plainText === '') return plainText;
  if (typeof plainText !== 'string') return plainText;

  if (isEncrypted(plainText)) return plainText;

  const key = getMasterKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts an iv:authTag:ciphertext string back to plain text.
 * Backward compatible: if the input is a plain token (IGAA..., shpat_..., EAA...), returns it as-is.
 */
export function decryptToken(tokenOrCipher) {
  if (tokenOrCipher === null || tokenOrCipher === undefined || tokenOrCipher === '') {
    return tokenOrCipher;
  }
  if (typeof tokenOrCipher !== 'string') return tokenOrCipher;

  if (!isEncrypted(tokenOrCipher)) {
    return tokenOrCipher;
  }

  const [ivHex, authTagHex, encryptedHex] = tokenOrCipher.split(':');
  const key = getMasterKey();
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const encryptedText = Buffer.from(encryptedHex, 'hex');

  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new Error('[tokenCrypto] Malformed encrypted token payload.');
  }

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(encryptedText), decipher.final()]);
  return decrypted.toString('utf8');
}