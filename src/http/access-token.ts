import jwt from 'jsonwebtoken';

import { config } from '../config/index.js';
import { isTokenRevoked } from '../infra/revocation.js';
import { UUID_RE } from '../validation.js';

/**
 * Usuario de un `Authorization: Bearer <access token>` válido y no revocado, o
 * null. Para los endpoints que no pasan por la membresía de un canal (búsqueda y
 * galería del servidor), que verifican el token ellos mismos.
 */
export async function userIdFromAuthorization(
  authorization: string | undefined,
): Promise<string | null> {
  try {
    if (!authorization?.startsWith('Bearer ')) return null;
    const payload = jwt.verify(authorization.slice(7), config.jwtSecret, {
      algorithms: ['HS256'],
    });
    if (
      typeof payload === 'string' ||
      payload.type !== 'access' ||
      typeof payload.sub !== 'string' ||
      !UUID_RE.test(payload.sub) ||
      (await isTokenRevoked(payload.sub, payload.iat))
    )
      return null;
    return payload.sub.toLowerCase();
  } catch {
    return null;
  }
}
