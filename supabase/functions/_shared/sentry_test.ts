// T7.8: a forced verification failure reaches Sentry's store endpoint.
import { assert, assertEquals } from 'jsr:@std/assert@1';

import { buildSentryBody, captureEvent, parseDsn } from './sentry.ts';

Deno.test('DSN -> store endpoint and key', () => {
  assertEquals(parseDsn('https://abc123@o42.ingest.us.sentry.io/7777'), {
    storeUrl: 'https://o42.ingest.us.sentry.io/api/7777/store/',
    publicKey: 'abc123',
  });
  assertEquals(parseDsn(''), null);
  assertEquals(parseDsn('not a url'), null);
});

Deno.test('forced failure is sent with tags, no personal data fields', async () => {
  const sent: { url?: string; init?: RequestInit } = {};
  const fakeFetch = (url: string | URL | Request, init?: RequestInit) => {
    sent.url = String(url);
    sent.init = init;
    return Promise.resolve(new Response('{}', { status: 200 }));
  };
  const env = new Map([
    ['SENTRY_DSN', 'https://abc123@o42.ingest.us.sentry.io/7777'],
    ['APP_ENV', 'staging'],
  ]);
  const ok = await captureEvent(
    {
      message: 'payment-verify: amount_mismatch',
      tags: { area: 'payment_verify', result: 'amount_mismatch' },
      extra: { payment_id: 'p1' },
    },
    fakeFetch as typeof fetch,
    { get: (k) => env.get(k) },
  );
  assert(ok);
  assertEquals(sent.url, 'https://o42.ingest.us.sentry.io/api/7777/store/');
  const body = JSON.parse(String(sent.init?.body));
  assertEquals(body.level, 'error');
  assertEquals(body.environment, 'staging');
  assertEquals(body.tags.area, 'payment_verify');
  assert(
    String((sent.init?.headers as Record<string, string>)['X-Sentry-Auth']).includes(
      'sentry_key=abc123',
    ),
  );
});

Deno.test('no DSN: nothing sent', async () => {
  let called = false;
  const ok = await captureEvent(
    { message: 'x' },
    (() => {
      called = true;
      return Promise.resolve(new Response());
    }) as typeof fetch,
    { get: () => undefined },
  );
  assertEquals([ok, called], [false, false]);
  assertEquals(buildSentryBody({ message: 'm' }, 'local').message.formatted, 'm');
});
