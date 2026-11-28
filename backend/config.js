import { z } from 'zod';

const configSchema = z.object({
  databaseUrl: z.string().min(1, 'DATABASE_URL is required'),
  host: z.string().trim().min(1).default('0.0.0.0'),
  port: z.coerce.number().int().min(0).max(65535).default(3000),
  sessionTtlHours: z.coerce.number().positive().default(168),
  cookieSecure: z.boolean().default(false),
  frontendDistDir: z.string().optional(),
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
  });
}
