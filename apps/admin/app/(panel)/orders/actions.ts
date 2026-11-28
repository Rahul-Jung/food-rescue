'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';

import { supabaseServer } from '@/lib/supabase';

// T8.7 actions. Each calls an admin_* RPC with the admin's own JWT (aal2);
// the RPC checks the caller and writes audit_log with before / after.

function back(id: string, msg: string): never {
  revalidatePath('/orders');
  revalidatePath(`/orders/${id}`);
  revalidatePath('/refunds');
  redirect(`/orders/${id}?msg=${encodeURIComponent(msg)}`);
}

export async function errorText(message: string | undefined): Promise<string> {
  const code = (message ?? '').trim();
  if (code === 'FORBIDDEN') return '⚠ Not allowed (admin with TOTP only).';
  if (code === 'VALIDATION_FAILED') return '⚠ Not allowed in this state, or a value is invalid.';
  if (code === 'QUANTITY_EXCEEDED') return '⚠ Not enough units left on the offer.';
  return '⚠ Something went wrong. Please try again.';
}

export async function forceStatus(formData: FormData) {
  const id = String(formData.get('id') ?? '');
  const to = String(formData.get('to') ?? '');
  const reason = String(formData.get('reason') ?? '').trim();
  if (reason.length < 3 || reason.length > 500)
    back(id, '⚠ Write a reason (3 to 500 characters).');
  const supabase = await supabaseServer();
  const { error } = await supabase.rpc('admin_force_order_status', {
    p_order_id: id,
    p_to: to as never,
    p_reason: reason,
  });
  back(id, error ? await errorText(error.message) : `✓ Status changed to ${to}.`);
}

export async function refundOrder(formData: FormData) {
  const id = String(formData.get('id') ?? '');
  const rupees = Number(
    String(formData.get('amount') ?? '')
      .replace(/,/g, '')
      .trim(),
  );
  const reason = String(formData.get('reason') ?? '').trim();
  const paisa = Math.round(rupees * 100);
  if (!Number.isFinite(rupees) || paisa <= 0) back(id, '⚠ Enter an amount in rupees.');
  if (reason.length < 3 || reason.length > 500)
    back(id, '⚠ Write a reason (3 to 500 characters).');
  const supabase = await supabaseServer();
  const { error } = await supabase.rpc('admin_refund_order', {
    p_order_id: id,
    p_amount: paisa,
    p_reason: reason,
  });
  back(
    id,
    error
      ? await errorText(error.message)
      : '✓ Refund requested. Khalti refunds go through the API; eSewa ones wait in Refunds (manual queue).',
  );
}
