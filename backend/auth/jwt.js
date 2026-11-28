import crypto from 'node:crypto';

const JWT_HEADER_PART = Buffer.from(
  JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
  'utf8',
).toString('base64url');

/**
 * Signs an HS256 JWT with `iat` and `exp` claims using a Project-scoped secret.
 */
export function signJwt(payload, secret, { ttlSeconds }) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('JWT secret is required');
  }
  const nowSeconds = Date.now() / 1000;
  const iat = Math.floor(nowSeconds);
  const exp = ttlSeconds < 1 ? nowSeconds + ttlSeconds : iat + Math.floor(ttlSeconds);

  const claims = {
    ...payload,
    iat,
    exp,
  };
  const payloadPart = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signingInput = `${JWT_HEADER_PART}.${payloadPart}`;
  const signaturePart = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64url');

  return `${signingInput}.${signaturePart}`;
}

/**
 * Verifies an HS256 JWT's signature, expiration, and optional type/audience claims.
 */
export function verifyJwt(token, secret, { expectedType, expectedAudience } = {}) {
  if (typeof token !== 'string' || typeof secret !== 'string' || secret.length === 0) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    return null;
  }

  const [headerPart, payloadPart, signaturePart] = parts;
  let header;
  try {
    header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') {
    return null;
  }

  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(`${headerPart}.${payloadPart}`)
    .digest('base64url');
  const actualBuf = Buffer.from(signaturePart, 'utf8');
  const expectedBuf = Buffer.from(expectedSignature, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!claims || typeof claims !== 'object' || typeof claims.exp !== 'number') {
    return null;
  }
  if (Date.now() / 1000 >= claims.exp) {
    return null;
  }
  if (expectedType && claims.type !== expectedType) {
    return null;
  }
  if (expectedAudience && claims.aud !== expectedAudience) {
    return null;
  }

  return claims;
}

/**
 * Decodes a JWT payload without verifying its signature (for rejecting End User JWTs on portal routes).
 */
export function decodeJwtPayloadUnsafe(token) {
  if (typeof token !== 'string') {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}
