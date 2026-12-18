import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function hmacHex(secret: string, value: string): string {
  return crypto.createHmac('sha256', secret).update(value).digest('hex');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function newId(): string {
  return crypto.randomUUID();
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export interface AccessTokenPayload {
  sub: string;
  role: 'USER' | 'ADMIN';
  type: 'access';
  /** Session id (token family). Revoking the session invalidates the token. */
  sid: string;
}

export function signAccessToken(
  payload: { sub: string; role: 'USER' | 'ADMIN'; sid: string },
  secret: string,
  ttlSeconds: number,
): string {
  return jwt.sign({ ...payload, type: 'access' }, secret, { expiresIn: ttlSeconds });
}

export function verifyAccessToken(token: string, secret: string): AccessTokenPayload {
  const decoded = jwt.verify(token, secret) as AccessTokenPayload;
  if (decoded.type !== 'access' || !decoded.sub || !decoded.sid) {
    throw new Error('Invalid token type');
  }
  return decoded;
}

/** Constant-time string compare that tolerates different lengths. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function maskLast4(value: string): string {
  return value.slice(-4).padStart(4, '*');
}
