import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const KEY_LENGTH = 32;

/** Format stocké : scrypt$sel$empreinte. Le mot de passe lui-même n'est jamais conservé. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password.normalize('NFKC'), salt, KEY_LENGTH);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [, salt, expected] = stored.split('$');
  if (!salt || !expected) return false;
  const key = await derive(password.normalize('NFKC'), Buffer.from(salt, 'base64'), KEY_LENGTH);
  const reference = Buffer.from(expected, 'base64');
  return reference.length === key.length && timingSafeEqual(key, reference);
}
