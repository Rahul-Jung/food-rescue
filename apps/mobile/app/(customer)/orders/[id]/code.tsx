import { formatTimeRange, toDigits } from '@food-rescue/shared';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useEffect } from 'react';
import { Linking, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import {
  Badge,
  Button,
  Card,
  CodeDisplay,
  EmptyState,
  Skeleton,
  Text,
} from '../../../../src/components';
import { openDirections } from '../../../../src/lib/maps';
import { readOrderCode, saveOrderCode, useMyOrder } from '../../../../src/lib/payments';
import { useLanguageStore } from '../../../../src/store/language';
import { color, space } from '../../../../src/theme';

/**
 * C-16 Order confirmed: pickup code (C5). 6 digits + QR, drawn on the phone
 * (no network needed). The code is saved on the device the first time it is
 * shown, so it still opens in airplane mode. Directions to the shop.
 */
export default function PickupCodeScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { locale, digits } = useLanguageStore();
  const q = useMyOrder(id);

  useEffect(() => {
    if (q.data?.code) saveOrderCode(q.data);
  }, [q.data]);

  const saved = id ? readOrderCode(id) : null;
  const live = q.data;
  const code = live?.code ?? saved?.code ?? null;
  const title = live
    ? locale === 'ne' && live.offer.title_ne
      ? live.offer.title_ne
      : live.offer.title
    : saved
      ? locale === 'ne' && saved.title_ne
        ? saved.title_ne
        : saved.title
      : '';
  const vendor = live?.vendor ?? saved?.vendor ?? null;
  const quantity = live?.quantity ?? saved?.quantity ?? 0;
  const start = live?.offer.pickup_start ?? saved?.pickup_start ?? null;
  const end = live?.offer.pickup_end ?? saved?.pickup_end ?? null;
  const status = live?.status ?? saved?.status ?? null;
  const fromCache = !live && !!saved;

  if (!code) {
    if (q.isPending && !saved) {
      return (
        <SafeAreaView style={styles.safe}>
          <View style={styles.content}>
            <Skeleton height={60} />
            <Skeleton height={200} />
          </View>
        </SafeAreaView>
      );
    }
    return (
      <SafeAreaView style={styles.safe}>
        <EmptyState
          title={t('code.notReady')}
          actionLabel={t('orders.title')}
          onAction={() => router.replace('/orders' as Href)}
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.back}>
          <Button
            variant="ghost"
            label={t('orders.title')}
            onPress={() => router.replace('/orders' as Href)}
          />
        </View>
        <View style={styles.head}>
          <Text variant="title" accessibilityRole="header">
            {t('code.title')}
          </Text>
          {status === 'collected' ? <Badge kind="collected" /> : <Badge kind="paid" />}
        </View>
        <Text color="grey700">{t('code.show')}</Text>

        <CodeDisplay code={code} size={220} />

        <Card>
          <Text variant="button">
            {t('orders.qtyTitle', { n: toDigits(String(quantity), digits), title })}
          </Text>
          {vendor ? <Text>{vendor.name}</Text> : null}
          {vendor?.address || vendor?.landmark ? (
            <Text variant="caption" color="grey700">
              {[vendor.address, vendor.landmark].filter(Boolean).join(' · ')}
            </Text>
          ) : null}
          {start && end ? (
            <Text variant="caption" color="grey700">
              {t('offerDetail.pickup', { window: formatTimeRange(start, end, locale, digits) })}
            </Text>
          ) : null}
        </Card>

        {fromCache ? (
          <Text variant="caption" color="grey700">
            {t('code.offline')}
          </Text>
        ) : null}
      </ScrollView>

      <View style={styles.footer}>
        {vendor?.lat != null && vendor?.lng != null ? (
          <Button
            label={t('code.directions')}
            onPress={() => openDirections(vendor.lat!, vendor.lng!, vendor.name)}
          />
        ) : null}
        {vendor?.phone ? (
          <Button
            variant="secondary"
            label={t('code.call')}
            onPress={() => void Linking.openURL(`tel:${vendor.phone}`)}
          />
        ) : null}
        <Button
          variant="ghost"
          label={t('code.orderDetail')}
          onPress={() => router.push(`/orders/${id}` as Href)}
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  back: { alignSelf: 'flex-start' },
  content: { padding: space.l, gap: space.m },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.m,
  },
  footer: { padding: space.l, gap: space.s, borderTopWidth: 1, borderTopColor: color.grey300 },
});
