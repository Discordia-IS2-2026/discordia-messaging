import 'dotenv/config';

export type NodeEnv = 'development' | 'test' | 'production';

const NODE_ENV = (process.env.NODE_ENV ?? 'development') as NodeEnv;

export interface AppConfig {
  nodeEnv: NodeEnv;
  logLevel: string;
  port: number;
  healthPort: number;
  cassandra: {
    contactPoints: ReadonlyArray<string>;
    port: number;
    keyspace: string;
    localDatacenter: string;
  };
  rabbitmq: {
    url: string;
    serversExchange: string;
  };
  redis: {
    url: string;
  };
  /** URL base de discordia-servers para check-membership. undefined si no está seteada. */
  serversServiceUrl: string | undefined;
  billingServiceUrl: string | undefined;
  billingTimeoutMs: number;
  usersServiceUrl: string;
  /** discordia-media: metadatos reales de los adjuntos y borrado de archivos. */
  mediaServiceUrl: string;
  /**
   * Base pública de las URLs de media (STORAGE_PUBLIC_BASE_URL de media). Un
   * adjunto tiene que estar bajo `<base>/attachment/`; sin base no se aceptan.
   */
  mediaPublicBaseUrl: string | undefined;
  skipMembershipCheck: boolean;
  /**
   * GIPHY: búsqueda de GIFs y validación del GIF de un mensaje. Sin apiKey,
   * /gifs/* responde 503 y los mensajes no aceptan `gif`.
   */
  giphy: {
    apiKey: string | undefined;
    baseUrl: string;
    /** Rating máximo (g, pg, pg-13, r). */
    rating: string;
    /** Idioma de la búsqueda (código de 2 letras). */
    lang: string;
  };
  /** Vista previa de links (src/infra/unfurl.ts). */
  linkPreviews: {
    enabled: boolean;
    /** Tiempo total para armar una tarjeta, redirecciones incluidas. */
    timeoutMs: number;
    /** Cuánto HTML (descomprimido) se lee como máximo. */
    maxBytes: number;
  };
  /** Primer bucket (año*100+mes) que se purga al borrar un canal cuando el evento
   * channel.deleted no trae channelCreatedAt (eventos viejos). */
  purgeFloorBucket: number;
  /** Mismo secreto compartido con discordia-gateway y discordia-users, para
   * verificar el access_token que el cliente manda en el handshake del socket. */
  jwtSecret: string;
}

const intFromEnv = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (Number.isNaN(value)) {
    throw new Error(`Invalid value for ${name}: expected an integer, got "${raw}"`);
  }
  return value;
};

const boolFromEnv = (name: string, fallback: boolean): boolean => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  return raw === 'true' || raw === '1';
};

const contactPoints = (process.env.CASSANDRA_CONTACT_POINTS ?? '127.0.0.1')
  .split(',')
  .map((point) => point.trim())
  .filter((point) => point.length > 0);

export const config: AppConfig = {
  nodeEnv: NODE_ENV,
  logLevel: process.env.LOG_LEVEL ?? 'info',
  port: intFromEnv('PORT', 4030),
  healthPort: intFromEnv('HEALTH_PORT', 4031),
  cassandra: {
    contactPoints,
    port: intFromEnv('CASSANDRA_PORT', 9042),
    keyspace: process.env.CASSANDRA_KEYSPACE ?? 'discordia_messaging',
    localDatacenter: process.env.CASSANDRA_LOCAL_DATACENTER ?? 'datacenter1',
  },
  rabbitmq: {
    url: process.env.RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672',
    serversExchange: process.env.RABBITMQ_SERVERS_EXCHANGE ?? 'discordia.servers',
  },
  redis: {
    url: process.env.REDIS_URL ?? 'redis://localhost:6379',
  },
  serversServiceUrl: process.env.SERVERS_SERVICE_URL,
  billingServiceUrl: process.env.BILLING_SERVICE_URL?.replace(/\/+$/, '') || undefined,
  billingTimeoutMs: intFromEnv('BILLING_TIMEOUT_MS', 2000),
  usersServiceUrl: process.env.USERS_SERVICE_URL ?? 'http://localhost:8000',
  mediaServiceUrl: process.env.MEDIA_SERVICE_URL ?? 'http://localhost:8001',
  mediaPublicBaseUrl: process.env.MEDIA_PUBLIC_BASE_URL?.replace(/\/+$/, '') || undefined,
  skipMembershipCheck: boolFromEnv('SKIP_MEMBERSHIP_CHECK', false),
  giphy: {
    apiKey: process.env.GIPHY_API_KEY || undefined,
    baseUrl: (process.env.GIPHY_BASE_URL || 'https://api.giphy.com').replace(/\/+$/, ''),
    rating: process.env.GIPHY_RATING || 'pg-13',
    lang: process.env.GIPHY_LANG || 'es',
  },
  linkPreviews: {
    enabled: boolFromEnv('LINK_PREVIEWS_ENABLED', true),
    timeoutMs: intFromEnv('UNFURL_TIMEOUT_MS', 3000),
    maxBytes: intFromEnv('UNFURL_MAX_BYTES', 512 * 1024),
  },
  // 202601: antes de que existiera el servicio, así que ningún mensaje queda afuera.
  purgeFloorBucket: intFromEnv('MESSAGING_PURGE_FLOOR_BUCKET', 202601),
  jwtSecret:
    process.env.JWT_SECRET ??
    (() => {
      throw new Error('JWT_SECRET is not set');
    })(),
};
