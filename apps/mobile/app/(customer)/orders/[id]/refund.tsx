import { formatDateTime, formatPrice } from '@food-rescue/shared';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, Card, EmptyState, Skeleton, Text } from '../../../../src/components';
import { refundStage, type RefundStage, useMyOrder } from '../../../../src/lib/payments';
import { useLanguageStore } from '../../../../src/store/language';
import { color, space } from '../../../../src/theme';

const STEPS = ['requested', 'processing', 'refunded'] as const satisfies readonly RefundStage[];

/**
 * C-19 Refund status (C6, BR8): Requested -> Processing -> Refunded, back to
 * the wallet the customer paid with, "within 7 days". Kept fresh by the
 * orders channel (the order turns refunded) and a poll.
 */
export default function RefundStatusScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { locale, digits } = useLanguageStore();
  const q = useMyOrder(id, 15_000);
  const o = q.data;

  if (!o) {
    return (
      <SafeAreaView style={styles.safe}>
        {q.isPending ? (
          <View style={styles.content}>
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

  const wallet = o.payments.find((p) => p.status !== 'failed' && p.status !== 'initiated');

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.back}>
          <Button variant="ghost" label={t('common.back')} onPress={() => router.back()} />
        </View>
        <Text variant="title" accessibilityRole="header">
          {t('refund.title')}
        </Text>
        {o.refunds.length === 0 ? <Text color="grey700">{t('refund.none')}</Text> : null}
        {o.refunds.map((r) => {
          const stage = refundStage(r);
          const at = (STEPS as readonly RefundStage[]).indexOf(stage);
          return (
            <Card key={r.id}>
              <Text variant="number">{formatPrice(r.amount, locale, digits)}</Text>
              {wallet ? (
                <Text color="grey700">
                  {t('refund.toWallet', { wallet: t(`checkout.wallets.${wallet.provider}`) })}
                </Text>
              ) : null}
              {stage === 'failed' ? (
                <Text weight={600}>{`⚠ ${t('refund.failed')}`}</Text>
              ) : (
                <View style={styles.steps} accessibilityRole="progressbar">
                  {STEPS.map((s, i) => (
                    <Text key={s} weight={i <= at ? 600 : 400} color={i <= at ? 'ink' : 'grey500'}>
                      {`${i <= at ? '●' : '○'} ${t(`refund.stage.${s}`)}`}
                    </Text>
                  ))}
                </View>
              )}
              <Text variant="caption" color="grey700">
                {stage === 'refunded' && r.done_at
                  ? t('refund.doneAt', { time: formatDateTime(r.done_at, locale, digits) })
                  : t('refund.within')}
              </Text>
            </Card>
          );
        })}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  back: { alignSelf: 'flex-start' },
  content: { padding: space.l, gap: space.m },
  steps: { gap: space.s, marginVertical: space.s },
});
