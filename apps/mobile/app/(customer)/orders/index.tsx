import { formatPrice, formatTimeRange, toDigits } from '@food-rescue/shared';
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { FlatList, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, Chip, EmptyState, Skeleton, Text } from '../../../src/components';
import { type OrderListItem, useMyOrders, useOrdersChannel } from '../../../src/lib/payments';
import { useLanguageStore } from '../../../src/store/language';
import { useSessionStore } from '../../../src/store/session';
import { color, space } from '../../../src/theme';

type Tab = 'upcoming' | 'past';

/**
 * C-17 My orders (C7): Upcoming / Past tabs, a status chip per order,
 * 20 per page. Kept fresh by the orders channel (orders:customer_id=eq.{id}).
 */
export default function MyOrdersScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { locale, digits } = useLanguageStore();
  const userId = useSessionStore((s) => s.session?.user.id);
  const [tab, setTab] = useState<Tab>('upcoming');
  const q = useMyOrders(tab);
  useOrdersChannel(userId);
  const rows = q.data?.pages.flat() ?? [];

  const open = (o: OrderListItem) => {
    if (o.status === 'paid' || o.status === 'collected') {
      router.push({ pathname: '/orders/[id]/code', params: { id: o.id } });
    } else if (o.status === 'pending_payment') {
      router.push({ pathname: '/checkout/verify', params: { order: o.id } });
    } else {
      router.push(`/orders/${o.id}` as Href);
    }
  };

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <View style={styles.back}>
          <Button variant="ghost" label={t('common.back')} onPress={() => router.back()} />
        </View>
        <Text variant="title" accessibilityRole="header">
          {t('orders.title')}
        </Text>
        <View style={styles.tabs} accessibilityRole="tablist">
          <Chip
            label={t('orders.upcoming')}
            selected={tab === 'upcoming'}
            onPress={() => setTab('upcoming')}
          />
          <Chip label={t('orders.past')} selected={tab === 'past'} onPress={() => setTab('past')} />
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
          ListEmptyComponent={
            <EmptyState
              title={tab === 'upcoming' ? t('orders.empty') : t('orders.emptyPast')}
              actionLabel={tab === 'upcoming' ? t('orders.findFood') : undefined}
              onAction={tab === 'upcoming' ? () => router.replace('/') : undefined}
            />
          }
          renderItem={({ item: o }) => (
            <Pressable
              accessibilityRole="button"
              onPress={() => open(o)}
              style={({ pressed }) => [styles.row, pressed && { backgroundColor: color.grey100 }]}
            >
              <View style={styles.rowMain}>
                <Text weight={600} numberOfLines={1}>
                  {t('orders.qtyTitle', {
                    n: toDigits(String(o.quantity), digits),
                    title: locale === 'ne' && o.offer_title_ne ? o.offer_title_ne : o.offer_title,
                  })}
                </Text>
                <Text variant="caption" color="grey700" numberOfLines={1}>
                  {o.vendor_name}
                  {o.pickup_start && o.pickup_end
                    ? ` · ${formatTimeRange(o.pickup_start, o.pickup_end, locale, digits)}`
                    : ''}
                </Text>
                <View style={styles.chip}>
                  <Text variant="caption" weight={600}>
                    {t(`orders.status.${o.status}`)}
                  </Text>
                </View>
              </View>
              <Text weight={600}>{formatPrice(o.total, locale, digits)}</Text>
              <Text variant="title">›</Text>
            </Pressable>
          )}
          ListFooterComponent={
            q.hasNextPage ? (
              <Button
                variant="secondary"
                label={t('orders.loadMore')}
                loading={q.isFetchingNextPage}
                onPress={() => void q.fetchNextPage()}
              />
            ) : undefined
          }
        />
      )}

      <View style={styles.footer}>
        <Button
          variant="ghost"
          label={t('paymentsHistory.title')}
          onPress={() => router.push('/payments')}
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  header: { padding: space.l, gap: space.m },
  back: { alignSelf: 'flex-start' },
  tabs: { flexDirection: 'row', gap: space.s },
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
  chip: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: color.ink,
    borderRadius: 999,
    paddingHorizontal: space.s,
    marginTop: 2,
  },
  footer: {
    paddingHorizontal: space.l,
    paddingBottom: space.s,
    borderTopWidth: 1,
    borderTopColor: color.grey300,
  },
});
