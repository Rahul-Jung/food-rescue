// Notification texts for send-push (T3.7), by title_key / body_key, in the
// receiver's profiles.locale (plan section 9). Pure, so it is unit tested.
// {name} placeholders are filled from notifications.data.

export type Locale = 'en' | 'ne';

const TEXTS: Record<Locale, Record<string, string>> = {
  en: {
    'notif.vendor_approved.title': 'Your business is approved',
    'notif.vendor_approved.body': 'You can now post food offers on Food Rescue.',
    'notif.vendor_rejected.title': 'Your application needs changes',
    'notif.vendor_rejected.body': 'Reason: {reason}. Open the app to edit and resubmit.',
    'notif.order_paid.title': 'Payment received',
    'notif.order_paid.body': 'Your pickup code for {offer} is ready. Show it at the counter.',
    'notif.new_order.title': 'New order',
    'notif.new_order.body': '{quantity} x {offer} was just paid for.',
    'notif.payment_refund.title': 'Your payment will be refunded',
    'notif.payment_refund.body':
      'We could not keep your order, so the full amount goes back to your wallet within 7 days.',
    'notif.order_reserved.title': 'Order reserved',
    'notif.order_reserved.body': 'Your pickup code for {offer} is ready. Pay at the counter.',
    'notif.new_order_cash.title': 'New order (pay at pickup)',
    'notif.new_order_cash.body': '{quantity} x {offer}. The customer pays you at pickup.',
    'notif.refund_done.title': 'Refund sent',
    'notif.refund_done.body': 'Your refund is on its way back to your wallet.',
    'notif.customer_cancelled.title': 'Order cancelled',
    'notif.customer_cancelled.body':
      'A customer cancelled {quantity} x {offer}. It is back on sale.',
    'notif.vendor_cancelled.title': '{vendor} cancelled your order',
    'notif.vendor_cancelled.body':
      'Sorry, {offer} is not available. Your full refund has started and reaches your wallet within 7 days.',
    'notif.vendor_strike.title': 'You got a strike',
    'notif.vendor_strike.body':
      'Cancelling a paid order gives a strike ({strikes} of {limit} in 30 days). At {limit}, your account is reviewed.',
    'notif.vendor_strike_review.title': 'Your account is under review',
    'notif.vendor_strike_review.body':
      'You have {strikes} strikes in 30 days. Our team will review your account and contact you.',
    'notif.pickup_soon.title': 'Pickup in 30 minutes',
    'notif.pickup_soon.body':
      'Your {offer} at {vendor} is ready soon. Have your pickup code ready.',
    'notif.pickup_ready.title': 'Your food is ready',
    'notif.pickup_ready.body': 'Pick up {offer} at {vendor} now. Show your pickup code.',
  },
  ne: {
    'notif.vendor_approved.title': 'तपाईंको व्यवसाय स्वीकृत भयो',
    'notif.vendor_approved.body': 'अब तपाईं फुड रेस्क्युमा खानाका अफरहरू राख्न सक्नुहुन्छ।',
    'notif.vendor_rejected.title': 'तपाईंको आवेदनमा सुधार चाहिन्छ',
    'notif.vendor_rejected.body': 'कारण: {reason}। एप खोलेर सच्याई फेरि पठाउनुहोस्।',
    'notif.order_paid.title': 'भुक्तानी प्राप्त भयो',
    'notif.order_paid.body': '{offer} को पिकअप कोड तयार छ। काउन्टरमा देखाउनुहोस्।',
    'notif.new_order.title': 'नयाँ अर्डर',
    'notif.new_order.body': '{quantity} x {offer} को भुक्तानी भर्खरै भयो।',
    'notif.payment_refund.title': 'तपाईंको रकम फिर्ता हुनेछ',
    'notif.payment_refund.body':
      'हामीले अर्डर राख्न सकेनौं, त्यसैले पूरा रकम ७ दिनभित्र तपाईंको वालेटमा फिर्ता हुनेछ।',
    'notif.order_reserved.title': 'अर्डर राखियो',
    'notif.order_reserved.body': '{offer} को पिकअप कोड तयार छ। काउन्टरमा तिर्नुहोस्।',
    'notif.new_order_cash.title': 'नयाँ अर्डर (पिकअपमा भुक्तानी)',
    'notif.new_order_cash.body': '{quantity} x {offer}। ग्राहकले पिकअपमा तिर्नुहुन्छ।',
    'notif.refund_done.title': 'रकम फिर्ता पठाइयो',
    'notif.refund_done.body': 'तपाईंको रकम वालेटमा फिर्ता आउँदैछ।',
    'notif.customer_cancelled.title': 'अर्डर रद्द भयो',
    'notif.customer_cancelled.body':
      'एक ग्राहकले {quantity} x {offer} रद्द गर्नुभयो। यो फेरि बिक्रीमा छ।',
    'notif.vendor_cancelled.title': '{vendor} ले तपाईंको अर्डर रद्द गर्‍यो',
    'notif.vendor_cancelled.body':
      'माफ गर्नुहोस्, {offer} उपलब्ध छैन। पूरा रकम फिर्ता सुरु भयो, ७ दिनभित्र वालेटमा आउँछ।',
    'notif.vendor_strike.title': 'तपाईंलाई स्ट्राइक लाग्यो',
    'notif.vendor_strike.body':
      'भुक्तानी भएको अर्डर रद्द गर्दा स्ट्राइक लाग्छ (३० दिनमा {limit} मध्ये {strikes})। {limit} पुगेपछि खाता समीक्षा हुन्छ।',
    'notif.vendor_strike_review.title': 'तपाईंको खाता समीक्षामा छ',
    'notif.vendor_strike_review.body':
      '३० दिनमा तपाईंका {strikes} स्ट्राइक भए। हाम्रो टोलीले खाता समीक्षा गरी सम्पर्क गर्नेछ।',
    'notif.pickup_soon.title': '३० मिनेटमा पिकअप',
    'notif.pickup_soon.body':
      '{vendor} मा तपाईंको {offer} चाँडै तयार हुन्छ। पिकअप कोड तयार राख्नुहोस्।',
    'notif.pickup_ready.title': 'तपाईंको खाना तयार छ',
    'notif.pickup_ready.body': '{vendor} बाट {offer} अहिले लिनुहोस्। पिकअप कोड देखाउनुहोस्।',
  },
};

/** Email is sent only for these types (section 9: Push + email). */
// Section 9: approval / rejection and "strike, account under review" go by email too.
export const EMAIL_TYPES = new Set(['vendor_approved', 'vendor_rejected', 'vendor_strike_review']);

export function toLocale(value: unknown): Locale {
  return value === 'ne' ? 'ne' : 'en';
}

function fill(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = data[k];
    return v === undefined || v === null ? '' : String(v);
  });
}

/** Text for a key in the locale; falls back to English, then to the key itself. */
export function text(locale: Locale, key: string, data: Record<string, unknown> = {}): string {
  const template = TEXTS[locale][key] ?? TEXTS.en[key] ?? key;
  return fill(template, data);
}

export interface NotificationRow {
  id: string;
  user_id: string;
  type: string;
  title_key: string;
  body_key: string;
  data: Record<string, unknown> | null;
}

export interface ExpoMessage {
  to: string;
  title: string;
  body: string;
  sound: 'default';
  data: Record<string, unknown>;
  channelId: 'default';
}

export function buildPushMessages(
  n: NotificationRow,
  locale: Locale,
  tokens: string[],
): ExpoMessage[] {
  const data = n.data ?? {};
  const title = text(locale, n.title_key, data);
  const body = text(locale, n.body_key, data);
  return tokens.map((to) => ({
    to,
    title,
    body,
    sound: 'default',
    data: { ...data, type: n.type, notification_id: n.id },
    channelId: 'default',
  }));
}

export interface ExpoTicket {
  status: 'ok' | 'error';
  id?: string;
  message?: string;
  details?: { error?: string };
}

/** Tokens Expo says are no longer valid; send-push deletes them. */
export function deadTokens(messages: ExpoMessage[], tickets: ExpoTicket[]): string[] {
  const dead: string[] = [];
  tickets.forEach((t, i) => {
    if (t.status === 'error' && t.details?.error === 'DeviceNotRegistered' && messages[i]) {
      dead.push(messages[i].to);
    }
  });
  return dead;
}

export function buildEmail(n: NotificationRow, locale: Locale) {
  const data = n.data ?? {};
  const subject = text(locale, n.title_key, data);
  const body = text(locale, n.body_key, data);
  const escaped = body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return { subject, text: body, html: `<p>${escaped}</p>` };
}
