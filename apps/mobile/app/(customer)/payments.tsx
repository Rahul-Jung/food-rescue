import { formatDateTime, formatPrice } from '@food-rescue/shared';
import { useRouter } from 'expo-router';
import { FlatList, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, EmptyState, Skeleton, Text } from '../../src/components';
import { useMyPayments } from '../../src/lib/payments';
import { useLanguageStore } from '../../src/store/language';
import { color, space } from '../../src/theme';

/**
 * C-21 Payment history (C7): every attempt with amount, wallet, status and
 * its refunds, newest first, 20 per page. A failed attempt and the later
 * successful one both show.
 */
export default function PaymentHistoryScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { locale, digits } = useLanguageStore();
  const q = useMyPayments();
  const rows = q.data?.pages.flat() ?? [];
  const fmt = (p: number) => formatPrice(p, locale, digits);

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <View style={styles.back}>
          <Button variant="ghost" label={t('common.back')} onPress={() => router.back()} />
        </View>
        <Text variant="title" accessibilityRole="header">
          {t('paymentsHistory.title')}
        </Text>
      </View>
      {q.isPending ? (
        <View style={styles.list}>
          <Skeleton height={64} />
          <Skeleton height={64} />
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(p) => p.id}
          contentContainerStyle={styles.list}
          ListEmptyComponent={<EmptyState title={t('paymentsHistory.empty')} />}
          renderItem={({ item: p }) => (
            <View style={styles.row}>
              <View style={styles.top}>
                <Text weight={600}>{fmt(p.amount)}</Text>
                <Text weight={600}>{t(`paymentsHistory.status.${p.status}`)}</Text>
              </View>
              <Text variant="caption" color="grey700" numberOfLines={1}>
                {`${t(`checkout.wallets.${p.provider}`)} · ${
                  locale === 'ne' && p.offer_title_ne ? p.offer_title_ne : p.offer_title
                } · ${p.vendor_name}`}
              </Text>
              <Text variant="caption" color="grey700">
                {formatDateTime(p.created_at, locale, digits)}
              </Text>
              {p.refunds.map((r) => (
                <Text key={r.id} variant="caption" weight={600}>
                  {`↩ ${t('paymentsHistory.refund', {
                    amount: fmt(r.amount),
                    status: t(`paymentsHistory.refundStatus.${r.status}`),
                  })}`}
                </Text>
              ))}
            </View>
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
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  header: { padding: space.l, gap: space.m },
  back: { alignSelf: 'flex-start' },
  list: { paddingHorizontal: space.l, gap: space.s, paddingBottom: space.l },
  row: { paddingVertical: space.m, gap: 2, borderBottomWidth: 1, borderBottomColor: color.grey300 },
  top: { flexDirection: 'row', justifyContent: 'space-between' },
});
