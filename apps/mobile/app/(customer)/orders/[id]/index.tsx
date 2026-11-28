import {
  formatDateTime,
  formatPrice,
  formatTime,
  formatTimeRange,
  toAppError,
  toDigits,
} from '@food-rescue/shared';
import { useNetInfo } from '@react-native-community/netinfo';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, Card, EmptyState, Sheet, Skeleton, Text } from '../../../../src/components';
import { cancelOrder, cancelState, myOrderKey, useMyOrder } from '../../../../src/lib/payments';
import { useLanguageStore } from '../../../../src/store/language';
import { color, space } from '../../../../src/theme';

/**
 * C-18 Order detail and cancel (C6, BR5): the timeline from order_events,
 * the payment attempts, the pickup code, and the cancel sheet. The sheet
 * says refund or no refund by the server's time: at least 1 hour before
 * pickup start = full refund; later the server refuses
 * (CANCEL_WINDOW_PASSED) and the order stays paid. Refund status is C-19.
 */
export default function OrderDetailScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const qc = useQueryClient();
  const net = useNetInfo();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { locale, digits } = useLanguageStore();
  const q = useMyOrder(id);
  const o = q.data;
  const [sheet, setSheet] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!o) {
    return (
      <SafeAreaView style={styles.safe}>
        {q.isPending ? (
          <View style={styles.content}>
            <Skeleton height={80} />
            <Skeleton height={160} />
          </View>
        ) : (
          <EmptyState
            title={t('errors.UNKNOWN')}
            actionLabel={t('common.back')}
            onAction={() => router.back()}
          />
        )}
      </SafeAreaView>
    );
  }

  const fmt = (p: number) => formatPrice(p, locale, digits);
  const title = locale === 'ne' && o.offer.title_ne ? o.offer.title_ne : o.offer.title;
  const cancel = cancelState(o, Date.now(), q.dataUpdatedAt || Date.now());
  const offline = net.isConnected === false;
  const deadline = o.offer.pickup_start
    ? new Date(new Date(o.offer.pickup_start).getTime() - o.cancel_window_minutes * 60_000)
    : null;
  const online = o.payment_mode === 'online';

  const doCancel = async () => {
    setBusy(true);
    setError(null);
    try {
      await cancelOrder(o.id);
      setSheet(false);
      await qc.invalidateQueries({ queryKey: myOrderKey(o.id) });
      void qc.invalidateQueries({ queryKey: ['my-orders'] });
      if (online) router.push(`/orders/${o.id}/refund` as Href);
    } catch (e) {
      setError(t(`errors.${toAppError(e).code}`));
      void q.refetch();
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.back}>
          <Button variant="ghost" label={t('common.back')} onPress={() => router.back()} />
        </View>
        <Text variant="title" accessibilityRole="header">
          {t('orders.detailTitle')}
        </Text>

        <Card>
          <Text variant="button">
            {t('orders.qtyTitle', { n: toDigits(String(o.quantity), digits), title })}
          </Text>
          <Text>{o.vendor.name}</Text>
          {o.offer.pickup_start && o.offer.pickup_end ? (
            <Text variant="caption" color="grey700">
              {t('offerDetail.pickup', {
                window: formatTimeRange(o.offer.pickup_start, o.offer.pickup_end, locale, digits),
              })}
            </Text>
          ) : null}
          <Text weight={600}>{`${t('checkout.total')}: ${fmt(o.total)}`}</Text>
          {!online ? <Text weight={600}>{t('orders.payAtPickup')}</Text> : null}
          <Text
            weight={600}
          >{`${t('orders.statusLabel')}: ${t(`orders.status.${o.status}`)}`}</Text>
          {o.cancel_reason ? (
            <Text color="grey700">{t('orders.cancelReason', { reason: o.cancel_reason })}</Text>
          ) : null}
        </Card>

        {o.refunds.length ? (
          <Button
            variant="secondary"
            label={t('refund.view')}
            onPress={() => router.push(`/orders/${o.id}/refund` as Href)}
          />
        ) : null}

        <Text weight={600} accessibilityRole="header">
          {t('orders.timeline')}
        </Text>
        <View style={styles.timeline}>
          {o.events.map((e, i) => (
            <View key={`${e.to}-${e.at}-${i}`} style={styles.step}>
              <Text weight={600}>{`● ${t(`orders.status.${e.to}`)}`}</Text>
              <Text variant="caption" color="grey700">
                {formatDateTime(e.at, locale, digits)}
              </Text>
            </View>
          ))}
        </View>

        {o.payments.length ? (
          <>
            <Text weight={600} accessibilityRole="header">
              {t('orders.payments')}
            </Text>
            {o.payments.map((p) => (
              <View key={p.id} style={styles.payment}>
                <Text>{`${t(`checkout.wallets.${p.provider}`)} · ${fmt(p.amount)}`}</Text>
                <Text weight={600}>{t(`paymentsHistory.status.${p.status}`)}</Text>
              </View>
            ))}
          </>
        ) : null}
        {error ? <Text weight={600}>{`⚠ ${error}`}</Text> : null}
      </ScrollView>

      {o.status === 'paid' || o.status === 'collected' ? (
        <View style={styles.footer}>
          {o.code ? (
            <Button
              label={t('orders.showCode')}
              onPress={() => router.push({ pathname: '/orders/[id]/code', params: { id: o.id } })}
            />
          ) : null}
          {cancel !== 'not_cancellable' ? (
            <Button variant="ghost" label={t('cancel.open')} onPress={() => setSheet(true)} />
          ) : null}
        </View>
      ) : null}

      <Sheet visible={sheet} onClose={() => setSheet(false)} title={t('cancel.title')}>
        {cancel === 'refund' ? (
          <>
            <Text>
              {online ? t('cancel.refundBody', { total: fmt(o.total) }) : t('cancel.noPaymentBody')}
            </Text>
            {deadline ? (
              <Text variant="caption" color="grey700">
                {t('cancel.until', { time: formatTime(deadline, locale, digits) })}
              </Text>
            ) : null}
            <Button
              variant="danger"
              label={t('cancel.confirm')}
              loading={busy}
              disabled={offline}
              onPress={() => void doCancel()}
            />
            {offline ? (
              <Text variant="caption" color="grey700">{`⚠ ${t('offerDetail.offline')}`}</Text>
            ) : null}
          </>
        ) : (
          <>
            <Text weight={600}>{`⚠ ${t('errors.CANCEL_WINDOW_PASSED')}`}</Text>
            <Text>{t('cancel.tooLateBody')}</Text>
          </>
        )}
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  back: { alignSelf: 'flex-start' },
  content: { padding: space.l, gap: space.m },
  timeline: { borderLeftWidth: 2, borderLeftColor: color.ink, paddingLeft: space.m, gap: space.m },
  step: { gap: 2 },
  payment: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: space.s,
    borderBottomWidth: 1,
    borderBottomColor: color.grey300,
  },
  footer: { padding: space.l, gap: space.s, borderTopWidth: 1, borderTopColor: color.grey300 },
});
