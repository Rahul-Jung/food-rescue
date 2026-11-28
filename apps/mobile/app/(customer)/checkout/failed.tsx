import { formatPrice, toAppError } from '@food-rescue/shared';
import { useNetInfo } from '@react-native-community/netinfo';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, Card, Countdown, EmptyState, Skeleton, Text } from '../../../src/components';
import { useAppSettings } from '../../../src/lib/appSettings';
import {
  holdUntil,
  openCheckout,
  savePendingPayment,
  startPayment,
  useMyOrder,
  type Wallet,
} from '../../../src/lib/payments';
import { useLanguageStore } from '../../../src/store/language';
import { color, space } from '../../../src/theme';

/**
 * C-15 Payment failed (BR1): "No money was taken", the hold time left, and
 * retry with the same wallet or switch wallet. When the hold has ended the
 * customer goes back to the offer.
 */
export default function PaymentFailedScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { order: orderId } = useLocalSearchParams<{ order: string }>();
  const { locale, digits } = useLanguageStore();
  const net = useNetInfo();
  const settings = useAppSettings();
  const q = useMyOrder(orderId);
  const [holdEnded, setHoldEnded] = useState(false);
  const [busy, setBusy] = useState<Wallet | null>(null);
  const [error, setError] = useState<string | null>(null);

  const order = q.data;
  if (!order) {
    return (
      <SafeAreaView style={styles.safe}>
        {q.isError ? (
          <EmptyState
            title={t('payment.verifyError')}
            actionLabel={t('common.back')}
            onAction={() => router.back()}
          />
        ) : (
          <View style={styles.content}>
            <Skeleton height={80} />
          </View>
        )}
      </SafeAreaView>
    );
  }

  const s = settings.data ?? {};
  const wallets = (['esewa', 'khalti'] as Wallet[]).filter(
    (w) => s.payments_enabled === true && s[`${w}_enabled`] === true,
  );
  const last = order.payments[order.payments.length - 1];
  const lastWallet = last?.provider ?? wallets[0];
  const until = holdUntil(order);
  const ended =
    holdEnded || order.status !== 'pending_payment' || !until || until.getTime() <= Date.now();
  const offline = net.isConnected === false;

  const retry = async (wallet: Wallet) => {
    setError(null);
    setBusy(wallet);
    try {
      const started = await startPayment(order.id, wallet);
      savePendingPayment({ orderId: order.id, provider: wallet, at: Date.now() });
      await openCheckout(started);
      router.replace({ pathname: '/checkout/verify', params: { order: order.id } });
    } catch (e) {
      const code = toAppError(e).code;
      if (code === 'HOLD_EXPIRED') setHoldEnded(true);
      setError(t(`errors.${code}`));
    } finally {
      setBusy(null);
    }
  };

  const other = wallets.filter((w) => w !== lastWallet);

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text variant="title" accessibilityRole="header">
          {`✕ ${t('payment.failedTitle')}`}
        </Text>
        <Text weight={600}>{t('payment.noMoneyTaken')}</Text>
        <Text color="grey700">
          {t('payment.forOrder', { total: formatPrice(order.total, locale, digits) })}
        </Text>

        {ended ? (
          <Card>
            <Text weight={600}>{`⚠ ${t('payment.holdGone')}`}</Text>
            <Text>{t('checkout.holdEnded')}</Text>
          </Card>
        ) : (
          <Card>
            <Text weight={600}>{t('payment.holdLeft')}</Text>
            <Countdown until={until!} onDone={() => setHoldEnded(true)} />
          </Card>
        )}

        {error ? <Text weight={600}>{`⚠ ${error}`}</Text> : null}
        {offline ? (
          <Text variant="caption" color="grey700">{`⚠ ${t('offerDetail.offline')}`}</Text>
        ) : null}
      </ScrollView>

      <View style={styles.footer}>
        {ended ? (
          <Button
            label={t('payment.backToOffer')}
            onPress={() =>
              router.replace({ pathname: '/offer/[id]', params: { id: order.offer.id } })
            }
          />
        ) : (
          <>
            {lastWallet && wallets.includes(lastWallet) ? (
              <Button
                label={t('payment.retry', { wallet: t(`checkout.wallets.${lastWallet}`) })}
                loading={busy === lastWallet}
                disabled={offline || !!busy}
                onPress={() => void retry(lastWallet)}
              />
            ) : null}
            {other.map((w) => (
              <Button
                key={w}
                variant="secondary"
                label={t('payment.switchTo', { wallet: t(`checkout.wallets.${w}`) })}
                loading={busy === w}
                disabled={offline || !!busy}
                onPress={() => void retry(w)}
              />
            ))}
          </>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  content: { padding: space.l, gap: space.m },
  footer: { padding: space.l, gap: space.s, borderTopWidth: 1, borderTopColor: color.grey300 },
});
