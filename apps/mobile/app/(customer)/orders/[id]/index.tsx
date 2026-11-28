import { formatDateTime, formatPrice, formatTimeRange, toDigits } from '@food-rescue/shared';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, Card, EmptyState, Skeleton, Text } from '../../../../src/components';
import { useMyOrder } from '../../../../src/lib/payments';
import { useLanguageStore } from '../../../../src/store/language';
import { color, space } from '../../../../src/theme';

/**
 * C-18 Order detail: the timeline from order_events, the payment attempts,
 * and the way to the pickup code. (The cancel sheet comes with cancel_order
 * in S8, T8.x.)
 */
export default function OrderDetailScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { locale, digits } = useLanguageStore();
  const q = useMyOrder(id);
  const o = q.data;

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
          <Text
            weight={600}
          >{`${t('orders.statusLabel')}: ${t(`orders.status.${o.status}`)}`}</Text>
        </Card>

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
      </ScrollView>

      {o.code && (o.status === 'paid' || o.status === 'collected') ? (
        <View style={styles.footer}>
          <Button
            label={t('orders.showCode')}
            onPress={() => router.push({ pathname: '/orders/[id]/code', params: { id: o.id } })}
          />
        </View>
      ) : null}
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
  footer: { padding: space.l, borderTopWidth: 1, borderTopColor: color.grey300 },
});
