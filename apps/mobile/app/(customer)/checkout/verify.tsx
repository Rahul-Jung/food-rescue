import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, EmptyState, Text } from '../../../src/components';
import { track } from '../../../src/lib/analytics';
import {
  clearPendingPayment,
  saveOrderCode,
  useMyOrder,
  verifyState,
} from '../../../src/lib/payments';
import { color, space } from '../../../src/theme';

/** After this long without an answer, say we keep checking in the background. */
const SLOW_MS = 45_000;

/**
 * C-14 Verifying payment (C4, BR2, N6): waits on the orders channel
 * (Realtime) and polls every 3 s. Paid -> C-16; failed with the hold left ->
 * C-15. Survives an app kill: the order id is read back on the next open and
 * this screen asks the server again.
 */
export default function VerifyScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { order: orderId } = useLocalSearchParams<{ order: string }>();
  const q = useMyOrder(orderId, 3000);
  const [slow, setSlow] = useState(false);
  const done = useRef(false);

  useEffect(() => {
    const id = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(id);
  }, []);

  const order = q.data;
  const state = order ? verifyState(order) : 'waiting';

  useEffect(() => {
    if (!order || done.current) return;
    if (state === 'paid') {
      done.current = true;
      clearPendingPayment();
      saveOrderCode(order);
      track('paid', { total: order.total, quantity: order.quantity });
      router.replace({ pathname: '/orders/[id]/code', params: { id: order.id } });
    } else if (state === 'failed') {
      done.current = true;
      clearPendingPayment();
      router.replace({ pathname: '/checkout/failed', params: { order: order.id } });
    } else if (state === 'refund' || state === 'expired') {
      clearPendingPayment();
    }
  }, [order, state, router]);

  if (!orderId || (q.isError && !order)) {
    return (
      <SafeAreaView style={styles.safe}>
        <EmptyState
          title={t('payment.verifyError')}
          actionLabel={t('orders.title')}
          onAction={() => router.replace('/orders' as Href)}
        />
      </SafeAreaView>
    );
  }

  if (state === 'refund' || state === 'expired') {
    return (
      <SafeAreaView style={styles.safe}>
        <EmptyState
          title={state === 'refund' ? t('payment.refundTitle') : t('payment.holdGone')}
          body={state === 'refund' ? t('payment.refundBody') : t('checkout.holdEnded')}
          actionLabel={t('orders.title')}
          onAction={() => router.replace('/orders' as Href)}
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.center} accessibilityLiveRegion="polite">
        <ActivityIndicator color={color.ink} size="large" />
        <Text variant="title" style={styles.text} accessibilityRole="header">
          {t('payment.verifyingTitle')}
        </Text>
        <Text color="grey700" style={styles.text}>
          {slow ? t('payment.stillChecking') : t('payment.verifyingBody')}
        </Text>
        {slow ? (
          <Button
            variant="secondary"
            label={t('orders.title')}
            onPress={() => router.replace('/orders' as Href)}
          />
        ) : null}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.l,
    padding: space.xl,
  },
  text: { textAlign: 'center' },
});
