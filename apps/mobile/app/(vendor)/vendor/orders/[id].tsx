import { formatPrice, formatTimeRange, toAppError, toDigits } from '@food-rescue/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, Card, EmptyState, Input, Sheet, Skeleton, Text } from '../../../../src/components';
import {
  fetchVendorOrder,
  vendorCancelOrder,
  vendorOrdersKey,
} from '../../../../src/features/vendor-orders/api';
import { useLanguageStore } from '../../../../src/store/language';
import { color, space } from '../../../../src/theme';

/**
 * V-15 Cancel an order (BR6) on the order's page: warning that the customer
 * gets a full refund and the shop gets a strike; a reason is required.
 */
export default function VendorOrderScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const qc = useQueryClient();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { locale, digits } = useLanguageStore();
  const q = useQuery({
    queryKey: ['vendor-order', id],
    queryFn: () => fetchVendorOrder(id!),
    enabled: !!id,
  });
  const [sheet, setSheet] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const o = q.data;
  if (!o) {
    return (
      <SafeAreaView style={styles.safe}>
        {q.isPending ? (
          <View style={styles.content}>
            <Skeleton height={120} />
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

  const cancel = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await vendorCancelOrder(o.id, reason.trim());
      setSheet(false);
      setDone(
        t('vendorOrders.cancelled', {
          n: toDigits(String(r.strikes_30d), digits),
          limit: toDigits(String(r.strike_limit), digits),
        }),
      );
      void qc.invalidateQueries({ queryKey: vendorOrdersKey });
      void qc.invalidateQueries({ queryKey: ['vendor-order', id] });
      void qc.invalidateQueries({ queryKey: ['vendor_dashboard'] });
    } catch (e) {
      setError(t(`errors.${toAppError(e).code}`));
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
          {`${toDigits(String(o.quantity), digits)} × ${o.offer_title}`}
        </Text>
        <Card>
          {o.customer_name ? <Text weight={600}>{o.customer_name}</Text> : null}
          {o.pickup_start && o.pickup_end ? (
            <Text color="grey700">
              {formatTimeRange(o.pickup_start, o.pickup_end, locale, digits)}
            </Text>
          ) : null}
          <Text>{`${t('checkout.total')}: ${formatPrice(o.total, locale, digits)}`}</Text>
          <Text weight={600}>{t(`orders.status.${o.status}`)}</Text>
          {o.payment_mode === 'at_pickup' ? (
            <Text weight={600}>
              {t('vendorOrders.collectCash', { total: formatPrice(o.total, locale, digits) })}
            </Text>
          ) : null}
        </Card>
        {done ? (
          <Card>
            <Text weight={600}>{`✓ ${done}`}</Text>
          </Card>
        ) : null}
        {error ? <Text weight={600}>{`⚠ ${error}`}</Text> : null}
      </ScrollView>

      {o.status === 'paid' && !done ? (
        <View style={styles.footer}>
          <Button
            label={t('vendorOrders.confirm')}
            onPress={() =>
              router.push({ pathname: '/vendor/orders/confirm', params: { order: o.id } } as never)
            }
          />
          <Button
            variant="danger"
            label={t('vendorOrders.cancelOrder')}
            onPress={() => setSheet(true)}
          />
        </View>
      ) : null}

      <Sheet visible={sheet} onClose={() => setSheet(false)} title={t('vendorOrders.cancelTitle')}>
        <Text weight={600}>{`⚠ ${t('vendorOrders.cancelWarning')}`}</Text>
        <Input
          label={t('vendorOrders.reason')}
          value={reason}
          onChangeText={setReason}
          maxLength={500}
          hint={t('vendorOrders.reasonHint')}
        />
        <Button
          variant="danger"
          label={t('vendorOrders.cancelConfirm')}
          loading={busy}
          disabled={reason.trim().length < 3}
          onPress={() => void cancel()}
        />
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  back: { alignSelf: 'flex-start' },
  content: { padding: space.l, gap: space.m },
  footer: { padding: space.l, gap: space.s, borderTopWidth: 1, borderTopColor: color.grey300 },
});
