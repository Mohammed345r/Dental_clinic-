import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';

export interface TokenClaims { sid: string; sub: string; kind: 'tenant' | 'platform' | 'patient'; tid?: string }

export async function signToken(c: TokenClaims): Promise<string> {
  return new SignJWT({ sid: c.sid, kind: c.kind, tid: c.tid })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(c.sub)
    .setIssuedAt()
    .setExpirationTime(config.tokenTtl)
    .sign(config.jwtSecret);
}

export async function verifyToken(token: string): Promise<TokenClaims | null> {
  try {
    const { payload } = await jwtVerify(token, config.jwtSecret);
    return { sid: String(payload.sid), sub: String(payload.sub), kind: payload.kind as TokenClaims['kind'], tid: payload.tid as string | undefined };
  } catch {
    return null;
  }
}
