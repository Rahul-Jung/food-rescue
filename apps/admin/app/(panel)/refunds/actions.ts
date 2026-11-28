'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';

import { supabaseServer } from '@/lib/supabase';

// AD-08 actions (T8.7): the manual refund queue. admin_* RPCs check the
// admin (aal2) and write audit_log.

function back(tab: string, msg: string): never {
  revalidatePath('/refunds');
  revalidatePath('/orders');
  redirect(`/refunds?tab=${encodeURIComponent(tab)}&msg=${encodeURIComponent(msg)}`);
}

function errorText(message: string | undefined): string {
  const code = (message ?? '').trim();
  if (code === 'FORBIDDEN') return '⚠ Not allowed (admin with TOTP only).';
  if (code === 'VALIDATION_FAILED') return '⚠ Not allowed in this state, or a value is invalid.';
  return '⚠ Something went wrong. Please try again.';
}

/** The admin refunded from the merchant portal: record the reference. */
export async function completeRefund(formData: FormData) {
  const id = String(formData.get('id') ?? '');
  const tab = String(formData.get('tab') ?? 'manual');
  const ref = String(formData.get('provider_ref') ?? '').trim();
  if (ref.length < 3 || ref.length > 100)
    back(tab, '⚠ Enter the refund reference (3 to 100 characters).');
  const supabase = await supabaseServer();
  const { error } = await supabase.rpc('admin_complete_refund', {
    p_refund_id: id,
    p_provider_ref: ref,
  });
  back(tab, error ? errorText(error.message) : '✓ Marked refunded. The customer is told.');
}

/** Send a manual / failed refund to issue-refund again. */
export async function retryRefund(formData: FormData) {
  const id = String(formData.get('id') ?? '');
  const tab = String(formData.get('tab') ?? 'manual');
  const supabase = await supabaseServer();
  const { error } = await supabase.rpc('admin_retry_refund', { p_refund_id: id });
  back(tab, error ? errorText(error.message) : '✓ Sent to the gateway again.');
}
