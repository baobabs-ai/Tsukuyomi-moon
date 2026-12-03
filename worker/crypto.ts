/**
 * Web Crypto helpers for Cloudflare Workers (PBKDF2-SHA256, SHA-256, HKDF + AES-256-GCM).
 * Note: Cloudflare Workers caps PBKDF2 iterations at 100,000.
 */

const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_HASH_BITS = 256;
const SALT_BYTES = 16;
const AES_IV_BYTES = 12;
const ENCRYPTED_PREFIX = 'enc:v1:';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return bytesToBase64Url(new Uint8Array(digest));
}

export async function computeEtag(input: string): Promise<string> {
  const hash = await sha256Hex(input);
  return `"${hash.slice(0, 32)}"`;
}

async function derivePasswordBytes(password: string, salt: Uint8Array): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    PBKDF2_HASH_BITS,
  );
  return new Uint8Array(derived);
}

export async function hashPassword(password: string): Promise<{ hash: string; salt: string }> {
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const derived = await derivePasswordBytes(password, salt);
  return {
    hash: bytesToBase64(derived),
    salt: bytesToBase64(salt),
  };
}

export async function verifyPassword(
  password: string,
  expectedHashBase64: string,
  saltBase64: string,
): Promise<boolean> {
  try {
    const salt = base64ToBytes(saltBase64);
    const expected = base64ToBytes(expectedHashBase64);
    const actual = await derivePasswordBytes(password, salt);
    return constantTimeEqual(actual, expected);
  } catch {
    return false;
  }
}

async function deriveUserEncryptionKey(
  masterKeyBase64: string,
  userId: string,
): Promise<CryptoKey> {
  const rawMaster = base64ToBytes(masterKeyBase64.trim());
  const hkdfKey = await crypto.subtle.importKey(
    'raw',
    rawMaster as BufferSource,
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: textEncoder.encode('saltedfish-sync-v1'),
      info: textEncoder.encode(`user:${userId}`),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Optional application-layer AES-256-GCM encryption for R2 entry blobs when SYNC_ENCRYPTION_KEY is set.
 */
export async function encodeBlobForStorage(
  plaintext: string,
  masterKeyBase64: string | undefined,
  userId: string,
): Promise<string> {
  if (!masterKeyBase64?.trim()) return plaintext;
  const key = await deriveUserEncryptionKey(masterKeyBase64, userId);
  const iv = new Uint8Array(AES_IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    textEncoder.encode(plaintext),
  );
  return `${ENCRYPTED_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ciphertext))}`;
}

export async function decodeBlobFromStorage(
  stored: string,
  masterKeyBase64: string | undefined,
  userId: string,
): Promise<string> {
  if (!stored.startsWith(ENCRYPTED_PREFIX)) return stored;
  if (!masterKeyBase64?.trim()) {
    throw new Error('SYNC_ENCRYPTION_KEY_MISSING');
  }
  const body = stored.slice(ENCRYPTED_PREFIX.length);
  const separator = body.indexOf(':');
  if (separator <= 0) throw new Error('ENCRYPTED_BLOB_MALFORMED');
  const iv = base64ToBytes(body.slice(0, separator));
  const ciphertext = base64ToBytes(body.slice(separator + 1));
  const key = await deriveUserEncryptionKey(masterKeyBase64, userId);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ciphertext as BufferSource,
  );
  return textDecoder.decode(plaintext);
}
