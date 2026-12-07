import { config } from '../config/index.js';
import { loggerFor } from '../logging/logger.js';

const logger = loggerFor('premium');

export class PremiumAuthorizationError extends Error {
  constructor(public readonly status: 403 | 503, public readonly code: string) {
    super(code === 'premium_required' ? 'Premium is required for external custom emojis' :
      'Premium cannot be verified right now');
  }
}

/** Private Billing contract; never accept actor identity or URL from the request body. */
export const requirePremium = async (
  userId: string,
  request: typeof fetch = fetch,
): Promise<void> => {
  const started = Date.now();
  let reason = 'not_configured';
  let status: number | undefined;
  try {
    const token = process.env.INTERNAL_SERVICE_TOKEN;
    if (!config.billingServiceUrl || !Number.isSafeInteger(config.billingTimeoutMs) ||
        config.billingTimeoutMs < 1) throw new Error();
    const url = new URL(config.billingServiceUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash) throw new Error();
    reason = 'request_failed';
    const response = await request(`${config.billingServiceUrl}/billing/me/premium/benefits`, {
      headers: {
        accept: 'application/json', 'x-user-id': userId,
        ...(token ? { 'x-internal-token': token } : {}),
      },
      signal: AbortSignal.timeout(config.billingTimeoutMs),
      redirect: 'error',
    });
    status = response.status;
    reason = 'invalid_response';
    if (status !== 200) throw new Error();
    const body: unknown = await response.json();
    const data = body && typeof body === 'object' && 'data' in body ? body.data : null;
    if (!data || typeof data !== 'object' || !('active' in data) || !('validUntil' in data)) {
      throw new Error();
    }
    if (data.active === false && data.validUntil === null) {
      reason = 'inactive';
      throw new PremiumAuthorizationError(403, 'premium_required');
    }
    // Billing emits Date.toISOString(); reject impossible dates normalized by Date.parse.
    if (data.active !== true || typeof data.validUntil !== 'string' ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(data.validUntil) ||
        !Number.isFinite(Date.parse(data.validUntil)) ||
        new Date(data.validUntil).toISOString() !== data.validUntil) throw new Error();
    if (Date.parse(data.validUntil) <= Date.now()) {
      reason = 'expired';
      throw new PremiumAuthorizationError(403, 'premium_required');
    }
    reason = 'verified';
  } catch (error) {
    if (error instanceof PremiumAuthorizationError) throw error;
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) reason = 'timeout';
    throw new PremiumAuthorizationError(503, 'premium_verification_unavailable');
  } finally {
    logger.info({ reason, status, durationMs: Date.now() - started }, 'custom emoji Premium authorization');
  }
};
