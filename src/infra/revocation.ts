import { loggerFor } from "../logging/logger.js";
import { getRedisPubClient } from "./redis.js";

const logger = loggerFor("revocation");

// discordia-users escribe password_revoked:{user_id} = <epoch en segundos> al
// resetear la contraseña (con un TTL igual a la vida de un access token). Un
// access token emitido antes de esa marca ya no vale, aunque su firma y su
// expiracion sigan siendo validas.
export const isTokenRevoked = async (
  userId: string,
  issuedAt: number | undefined,
): Promise<boolean> => {
  if (issuedAt === undefined) {
    return false;
  }

  try {
    const revokedAt = await getRedisPubClient().get(
      `password_revoked:${userId}`,
    );
    return revokedAt !== null && issuedAt < Number(revokedAt);
  } catch (error) {
    // Mismo criterio que el gateway: si Redis no responde, no tiramos abajo el realtime.
    logger.warn(
      { err: error, userId },
      "revocation check failed, allowing the connection",
    );
    return false;
  }
};
