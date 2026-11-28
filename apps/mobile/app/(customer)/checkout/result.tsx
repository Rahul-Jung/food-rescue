import { Redirect, useLocalSearchParams, type Href } from 'expo-router';

/**
 * foodrescue://checkout/result?order=… (T7.6): where payment-return sends the
 * browser. Normally the auth session catches it; if Android opens the app
 * from the link instead, this hands over to C-14.
 */
export default function PaymentResultLink() {
  const { order } = useLocalSearchParams<{ order?: string }>();
  if (!order) return <Redirect href={'/orders' as Href} />;
  return <Redirect href={{ pathname: '/checkout/verify', params: { order } }} />;
}
