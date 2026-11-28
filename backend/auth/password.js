import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);
const KEY_LENGTH = 64;

/**
 * Hashes a plaintext password with a random 16-byte salt using scrypt.
 */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, KEY_LENGTH);
  return `${salt}:${derived.toString('hex')}`;
}

/**
 * Verifies a plaintext password against a stored `salt:hash` string in constant time.
 */
export async function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split(':');
  if (parts.length !== 2) {
    return false;
  }
  const [salt, keyHex] = parts;
  if (!salt || !/^[0-9a-f]+$/i.test(keyHex)) {
    return false;
  }
  const expectedBuffer = Buffer.from(keyHex, 'hex');
  if (expectedBuffer.length !== KEY_LENGTH) {
    return false;
  }
  const actualBuffer = await scryptAsync(password, salt, expectedBuffer.length);
  return crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}
