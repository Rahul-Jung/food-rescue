import { Stack, useRouter, useSegments } from 'expo-router';
import { useEffect, useRef } from 'react';

import { readPendingPayment } from '../../src/lib/payments';

export default function CustomerLayout() {
  useResumePayment();
  return <Stack screenOptions={{ headerShown: false }} />;
}

/**
 * T7.6 resume on app open: if the app was killed while the customer was in
 * the wallet, go back to C-14, which reads the order status from the server.
 */
function useResumePayment() {
  const router = useRouter();
  const segments = useSegments() as string[];
  const checked = useRef(false);

  useEffect(() => {
    if (checked.current) return;
    checked.current = true;
    const pending = readPendingPayment();
    if (!pending || segments.includes('verify')) return;
    router.push({ pathname: '/checkout/verify', params: { order: pending.orderId } });
  }, [router, segments]);
}
