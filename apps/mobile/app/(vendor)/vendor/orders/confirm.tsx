import { formatPrice, formatTime, toAppError, toDigits } from '@food-rescue/shared';
import { useNetInfo } from '@react-native-community/netinfo';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Button, Card, OtpInput, Text } from '../../../../src/components';
import {
  confirmPickup,
  queueConfirm,
  useConfirmSync,
  vendorOrdersKey,
} from '../../../../src/features/vendor-orders/api';
import { type ConfirmAnswer, readCode } from '../../../../src/features/vendor-orders/logic';
import { useLanguageStore } from '../../../../src/store/language';
import { color, radius, space } from '../../../../src/theme';

type View_ = 'scan' | 'type';
type Result =
  | { kind: 'ok'; answer: ConfirmAnswer }
  | { kind: 'error'; answer: ConfirmAnswer }
  | { kind: 'queued' }
  | { kind: 'failed'; message: string };

/**
 * V-14 Confirm pickup (V5, BR4): scan the customer's QR (expo-camera) or type
 * the 6 digits. Wrong code error with tries left; 10 tries then a 5-minute
 * lock; outside the pickup window; already collected. Offline: the confirm
 * is saved and shown in the "will sync" state, and sent when back online.
 */
export default function ConfirmPickupScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const qc = useQueryClient();
  const { order: orderId } = useLocalSearchParams<{ order?: string }>();
  const { locale, digits } = useLanguageStore();
  const net = useNetInfo();
  const [permission, requestPermission] = useCameraPermissions();
  const [mode, setMode] = useState<View_>('scan');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const scanning = useRef(false);
  useConfirmSync((answers) => {
    const last = answers.at(-1);
    if (last) setResult(last.ok ? { kind: 'ok', answer: last } : { kind: 'error', answer: last });
  });

  const offline = net.isConnected === false;

  const submit = async (raw: string) => {
    const code = readCode(raw);
    if (!code || busy) return;
    setBusy(true);
    setResult(null);
    try {
      if (offline) {
        queueConfirm(orderId ?? null, code);
        setResult({ kind: 'queued' });
        return;
      }
      const answer = await confirmPickup(orderId ?? null, code);
      setResult(answer.ok ? { kind: 'ok', answer } : { kind: 'error', answer });
      void qc.invalidateQueries({ queryKey: vendorOrdersKey });
      void qc.invalidateQueries({ queryKey: ['vendor_dashboard'] });
    } catch (e) {
      const code2 = toAppError(e).code;
      // Lost the connection on the way: keep it for later.
      if (code2 === 'UNKNOWN' && net.isConnected !== true) {
        queueConfirm(orderId ?? null, code);
        setResult({ kind: 'queued' });
      } else {
        setResult({ kind: 'failed', message: t(`errors.${code2}`) });
      }
    } finally {
      setBusy(false);
      setTyped('');
      scanning.current = false;
    }
  };

  const errorText = (a: ConfirmAnswer) => {
    switch (a.error) {
      case 'CODE_INVALID':
        return a.tries_left != null
          ? t('vendorOrders.codeInvalidTries', { n: toDigits(String(a.tries_left), digits) })
          : t('errors.CODE_INVALID');
      case 'CODE_LOCKED':
        return a.locked_until
          ? t('vendorOrders.codeLockedUntil', { time: formatTime(a.locked_until, locale, digits) })
          : t('errors.CODE_LOCKED');
      default:
        return t(`errors.${a.error ?? 'UNKNOWN'}`);
    }
  };

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.back}>
          <Button variant="ghost" label={t('common.back')} onPress={() => router.back()} />
        </View>
        <Text variant="title" accessibilityRole="header">
          {t('vendorOrders.confirmTitle')}
        </Text>

        <View style={styles.modes}>
          <Button
            variant={mode === 'scan' ? 'primary' : 'secondary'}
            label={t('vendorOrders.scanQr')}
            onPress={() => setMode('scan')}
          />
          <Button
            variant={mode === 'type' ? 'primary' : 'secondary'}
            label={t('vendorOrders.typeCode')}
            onPress={() => setMode('type')}
          />
        </View>

        {mode === 'scan' ? (
          permission?.granted ? (
            <View style={styles.camera}>
              <CameraView
                style={StyleSheet.absoluteFill}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onBarcodeScanned={({ data }) => {
                  if (scanning.current || busy || result?.kind === 'ok') return;
                  if (!readCode(data)) return;
                  scanning.current = true;
                  void submit(data);
                }}
              />
            </View>
          ) : (
            <Card>
              <Text>{t('vendorOrders.cameraNeeded')}</Text>
              <Button
                label={t('vendorOrders.allowCamera')}
                onPress={() => void requestPermission()}
              />
            </Card>
          )
        ) : (
          <View style={styles.block}>
            <OtpInput
              value={typed}
              onChange={setTyped}
              accessibilityLabel={t('vendorOrders.typeCode')}
            />
            <Button
              label={t('vendorOrders.confirm')}
              loading={busy}
              disabled={typed.length !== 6}
              onPress={() => void submit(typed)}
            />
          </View>
        )}

        {result?.kind === 'ok' && result.answer.order ? (
          <Card>
            <Text variant="title">{`✓ ${t('vendorOrders.collected')}`}</Text>
            <Text weight={600}>
              {`${toDigits(String(result.answer.order.quantity), digits)} × ${result.answer.order.offer_title}`}
            </Text>
            {result.answer.order.payment_mode === 'at_pickup' ? (
              <Text weight={600}>
                {t('vendorOrders.collectCash', {
                  total: formatPrice(result.answer.order.total, locale, digits),
                })}
              </Text>
            ) : null}
          </Card>
        ) : null}
        {result?.kind === 'error' ? (
          <Card>
            <Text weight={600}>{`✕ ${errorText(result.answer)}`}</Text>
          </Card>
        ) : null}
        {result?.kind === 'failed' ? <Text weight={600}>{`⚠ ${result.message}`}</Text> : null}
        {result?.kind === 'queued' ? (
          // The "amber" offline state, drawn in black and white: dashed frame + hourglass.
          <View style={styles.queued} accessibilityLiveRegion="polite">
            <Text weight={600}>{`⏳ ${t('vendorOrders.willSync')}`}</Text>
            <Text color="grey700">{t('vendorOrders.willSyncBody')}</Text>
          </View>
        ) : null}
        {offline && result?.kind !== 'queued' ? (
          <Text variant="caption" color="grey700">{`⚠ ${t('vendorOrders.offlineHint')}`}</Text>
        ) : null}
      </ScrollView>

      <View style={styles.footer}>
        {result ? (
          <Button
            variant="secondary"
            label={t('vendorOrders.next')}
            onPress={() => {
              setResult(null);
              scanning.current = false;
            }}
          />
        ) : null}
        <Button variant="ghost" label={t('vendorOrders.title')} onPress={() => router.back()} />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.paper },
  back: { alignSelf: 'flex-start' },
  content: { padding: space.l, gap: space.m },
  modes: { flexDirection: 'row', gap: space.s },
  camera: {
    height: 300,
    borderRadius: radius.box,
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: color.ink,
  },
  block: { gap: space.m },
  queued: {
    gap: space.s,
    padding: space.l,
    borderWidth: 2,
    borderStyle: 'dashed',
    borderColor: color.ink,
    borderRadius: radius.box,
  },
  footer: { padding: space.l, gap: space.s, borderTopWidth: 1, borderTopColor: color.grey300 },
});
