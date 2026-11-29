import { z } from 'zod';

const configSchema = z.object({
  databaseUrl: z.string().min(1, 'DATABASE_URL is required'),
  host: z.string().trim().min(1).default('0.0.0.0'),
  port: z.coerce.number().int().min(0).max(65535).default(3000),
  sessionTtlHours: z.coerce.number().positive().default(168),
  cookieSecure: z.boolean().default(false),
  frontendDistDir: z.string().optional(),
  dockerSocketPath: z.string().trim().min(1).default('/var/run/docker.sock'),
  dockerNetworkName: z.string().trim().min(1).default('leodb-internal'),
  postgresImage: z.string().trim().min(1).default('postgres:16-alpine'),
  restDefaultLimit: z.coerce.number().int().min(1).max(10000).default(100),
  restMaxLimit: z.coerce.number().int().min(1).max(10000).default(1000),
  restEmbedLimit: z.coerce.number().int().min(1).max(10000).optional(),
  restMaxJoinDepth: z.coerce.number().int().min(1).max(20).default(3),
  endUserJwtTtlSeconds: z.coerce.number().positive().default(900),
  endUserRefreshTtlHours: z.coerce.number().positive().default(720),
  projectIdleTimeoutMs: z.coerce.number().int().positive().default(900000),
  projectIdleReapIntervalMs: z.coerce.number().int().min(0).default(60000),
});

function nonEmpty(value) {
  return value === '' ? undefined : value;
}

/**
 * Parses and validates runtime configuration from environment variables and explicit overrides.
 */
export function loadConfig(overrides = {}) {
  const rawCookieSecure =
    overrides.cookieSecure ??
    (process.env.COOKIE_SECURE === undefined
      ? false
      : process.env.COOKIE_SECURE === 'true');

  return configSchema.parse({
    databaseUrl: nonEmpty(overrides.databaseUrl ?? process.env.DATABASE_URL),
    host: nonEmpty(overrides.host ?? process.env.HOST),
    port: nonEmpty(overrides.port ?? process.env.PORT),
    sessionTtlHours: nonEmpty(overrides.sessionTtlHours ?? process.env.SESSION_TTL_HOURS),
    cookieSecure: rawCookieSecure,
    frontendDistDir: nonEmpty(overrides.frontendDistDir ?? process.env.FRONTEND_DIST_DIR),
    dockerSocketPath: nonEmpty(overrides.dockerSocketPath ?? process.env.DOCKER_SOCKET_PATH),
    dockerNetworkName: nonEmpty(overrides.dockerNetworkName ?? process.env.DOCKER_NETWORK_NAME),
    postgresImage: nonEmpty(overrides.postgresImage ?? process.env.POSTGRES_IMAGE),
    restDefaultLimit: nonEmpty(overrides.restDefaultLimit ?? process.env.REST_DEFAULT_LIMIT),
    restMaxLimit: nonEmpty(overrides.restMaxLimit ?? process.env.REST_MAX_LIMIT),
    restEmbedLimit: nonEmpty(overrides.restEmbedLimit ?? process.env.REST_EMBED_LIMIT),
    restMaxJoinDepth: nonEmpty(overrides.restMaxJoinDepth ?? process.env.REST_MAX_JOIN_DEPTH),
    endUserJwtTtlSeconds: nonEmpty(
      overrides.endUserJwtTtlSeconds ?? process.env.END_USER_JWT_TTL_SECONDS,
    ),
    endUserRefreshTtlHours: nonEmpty(
      overrides.endUserRefreshTtlHours ?? process.env.END_USER_REFRESH_TTL_HOURS,
    ),
    projectIdleTimeoutMs: nonEmpty(
      overrides.projectIdleTimeoutMs ?? process.env.PROJECT_IDLE_TIMEOUT_MS,
    ),
    projectIdleReapIntervalMs: nonEmpty(
      overrides.projectIdleReapIntervalMs ?? process.env.PROJECT_IDLE_REAP_INTERVAL_MS,
    ),
  });
}
