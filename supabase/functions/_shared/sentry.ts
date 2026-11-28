// Minimal Sentry reporter for Edge Functions (T7.8). No SDK: one POST to the
// project's store endpoint built from SENTRY_DSN. Without a DSN it only logs.
// Never send phone, email or names (N7): ids and codes only.

export type Level = 'error' | 'warning' | 'info';

export interface SentryEvent {
  message: string;
  level?: Level;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
}

export interface ParsedDsn {
  storeUrl: string;
  publicKey: string;
}

/** https://<key>@<host>/<project> -> store endpoint + key (null if not a DSN). */
export function parseDsn(dsn: string | undefined | null): ParsedDsn | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const project = u.pathname.replace(/^\/+/, '').split('/').pop();
    if (!u.username || !project) return null;
    return {
      storeUrl: `${u.protocol}//${u.host}/api/${project}/store/`,
      publicKey: u.username,
    };
  } catch {
    return null;
  }
}

/** The JSON body Sentry's store API takes. */
export function buildSentryBody(ev: SentryEvent, environment: string, now = new Date()) {
  return {
    event_id: crypto.randomUUID().replace(/-/g, ''),
    timestamp: now.toISOString(),
    platform: 'javascript',
    level: ev.level ?? 'error',
    logger: 'edge-function',
    environment,
    message: { formatted: ev.message },
    tags: ev.tags ?? {},
    extra: ev.extra ?? {},
  };
}

export async function captureEvent(
  ev: SentryEvent,
  fetchFn: typeof fetch = fetch,
  env: { get(k: string): string | undefined } = Deno.env,
): Promise<boolean> {
  console.error(`[sentry] ${ev.level ?? 'error'}: ${ev.message} ${JSON.stringify(ev.tags ?? {})}`);
  const dsn = parseDsn(env.get('SENTRY_DSN'));
  if (!dsn) return false;
  try {
    const res = await fetchFn(dsn.storeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=food-rescue-edge/1.0, sentry_key=${dsn.publicKey}`,
      },
      body: JSON.stringify(buildSentryBody(ev, env.get('APP_ENV') ?? 'local')),
    });
    return res.ok;
  } catch {
    return false;
  }
}
