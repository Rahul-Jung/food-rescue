import { formatPrice, formatTimeRange, toDigits } from '@food-rescue/shared';
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, Chip, EmptyState, Skeleton, Text } from '../../../../src/components';
import { useConfirmSync, useVendorOrders } from '../../../../src/features/vendor-orders/api';
import { type PickupTab, splitTabs } from '../../../../src/features/vendor-orders/logic';
import { useLanguageStore } from '../../../../src/store/language';
import { color, space } from '../../../../src/theme';

/**
 * V-13 Today's pickups (V5): Waiting / Collected / Missed tabs. New paid
 * orders arrive on the orders:vendor_id channel and ring. Customers show as
 * first name + last initial only (N7). Served at /vendor/orders because the
 * customer app owns /orders.
 */
export default function TodaysPickupsScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { locale, digits } = useLanguageStore();
  const q = useVendorOrders();
  useConfirmSync();
  const [tab, setTab] = useState<PickupTab>('waiting');
  const tabs = splitTabs(q.data ?? []);
  const rows = tabs[tab];
  const n = (v: number) => toDigits(String(v), digits);

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <View style={styles.back}>
          <Button variant="ghost" label={t('common.back')} onPress={() => router.back()} />
        </View>
        <Text variant="title" accessibilityRole="header">
          {t('vendorOrders.title')}
        </Text>
        <View style={styles.tabs}>
          {(['waiting', 'collected', 'missed'] as PickupTab[]).map((k) => (
            <Chip
              key={k}
              label={`${t(`vendorOrders.tabs.${k}`)} (${n(tabs[k].length)})`}
              selected={tab === k}
              onPress={() => setTab(k)}
            />
          ))}
        </View>
      </View>

      {q.isPending ? (
        <View style={styles.list}>
          <Skeleton height={72} />
          <Skeleton height={72} />
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(o) => o.id}
          contentContainerStyle={styles.list}
          refreshControl={
            <RefreshControl refreshing={q.isRefetching} onRefresh={() => void q.refetch()} />
          }
          ListEmptyComponent={<EmptyState title={t(`vendorOrders.empty.${tab}`)} />}
          renderItem={({ item: o }) => (
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push(`/vendor/orders/${o.id}` as Href)}
              style={({ pressed }) => [styles.row, pressed && { backgroundColor: color.grey100 }]}
            >
              <View style={styles.rowMain}>
                <Text weight={600} numberOfLines={1}>
                  {`${n(o.quantity)} × ${o.offer_title}`}
                </Text>
                <Text variant="caption" color="grey700" numberOfLines={1}>
                  {[
                    o.customer_name,
                    o.pickup_start && o.pickup_end
                      ? formatTimeRange(o.pickup_start, o.pickup_end, locale, digits)
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
                {o.payment_mode === 'at_pickup' && o.status === 'paid' ? (
                  <Text variant="caption" weight={600}>
                    {`₨ ${t('vendorOrders.collectCash', { total: formatPrice(o.total, locale, digits) })}`}
                  </Text>
                ) : null}
              </View>
              {tab === 'waiting' ? (
                <Button
                  label={t('vendorOrders.confirm')}
                  onPress={() =>
                    router.push({
                      pathname: '/vendor/orders/confirm',
                      params: { order: o.id },
                    } as never)
                  }
                />
              ) : (
                <Text weight={600}>{formatPrice(o.total, locale, digits)}</Text>
              )}
            </Pressable>
          )}
        />
      )}

      <View style={styles.footer}>
        <Button
          label={t('vendorOrders.scan')}
          onPress={() => router.push('/vendor/orders/confirm' as Href)}
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  header: { padding: space.l, gap: space.m },
  back: { alignSelf: 'flex-start' },
  tabs: { flexDirection: 'row', gap: space.s, flexWrap: 'wrap' },
  list: { paddingHorizontal: space.l, gap: space.s, paddingBottom: space.l },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.m,
    paddingVertical: space.m,
    borderBottomWidth: 1,
    borderBottomColor: color.grey300,
  },
  rowMain: { flex: 1, gap: 2 },
  footer: { padding: space.l, borderTopWidth: 1, borderTopColor: color.grey300 },
});
