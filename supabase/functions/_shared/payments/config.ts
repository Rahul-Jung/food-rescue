// Gateway settings from function secrets (never in the apps).
//   ESEWA_ENV (test | live), ESEWA_SECRET, ESEWA_PRODUCT_CODE
//   KHALTI_ENV (test | live), KHALTI_SECRET
//   PAYMENT_RETURN_BASE: the functions base the phone's browser can reach,
//     e.g. https://<ref>.supabase.co/functions/v1 (locally http://<PC LAN IP>:54321/functions/v1)
//   APP_RETURN_URL: the app deep link (default foodrescue://checkout/result)
//   PAYMENT_WEBSITE_URL: merchant website Khalti asks for
//   PAYMENT_VERIFY_SECRET: shared secret the cron sends to payment-verify
import { ESEWA_URLS, esewaAdapter } from './esewa.ts';
import { KHALTI_URLS, khaltiAdapter } from './khalti.ts';
import type { PaymentAdapter, Provider } from './types.ts';

type Env = { get(k: string): string | undefined };

export function adaptersFromEnv(env: Env = Deno.env): Record<Provider, PaymentAdapter> {
  const esewaUrls = env.get('ESEWA_ENV') === 'live' ? ESEWA_URLS.live : ESEWA_URLS.test;
  return {
    esewa: esewaAdapter({
      secretKey: env.get('ESEWA_SECRET') ?? '',
      productCode: env.get('ESEWA_PRODUCT_CODE') ?? '',
      ...esewaUrls,
    }),
    khalti: khaltiAdapter({
      secretKey: env.get('KHALTI_SECRET') ?? '',
      baseUrl: env.get('KHALTI_ENV') === 'live' ? KHALTI_URLS.live : KHALTI_URLS.test,
    }),
  };
}

export function paymentUrls(env: Env = Deno.env) {
  const base = (
    env.get('PAYMENT_RETURN_BASE') || `${env.get('SUPABASE_URL') ?? ''}/functions/v1`
  ).replace(/\/+$/, '');
  return {
    /** payment-return on a URL the phone's browser can open. */
    returnBase: `${base}/payment-return`,
    appReturn: env.get('APP_RETURN_URL') || 'foodrescue://checkout/result',
    website: env.get('PAYMENT_WEBSITE_URL') || 'https://foodrescue.app',
  };
}
