'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { log } from '@/lib/log';
import { safeNext } from '@/lib/safe-next';
import { requireUserMfaPending } from '@/domain/auth/guard';
import { submitTotpCode } from '@/domain/auth/mfa';
import { createSupabaseServerClient } from '@/domain/auth/supabase';

export interface StepUpState {
  error: string | null;
}

/**
 * TOTP codes are exactly six digits. Validating the SHAPE here keeps obviously-malformed input off
 * the auth server (which rate-limits), but the response is deliberately the same shade of vague as
 * a wrong-but-well-formed code: no oracle for "that factor does not exist".
 */
const schema = z.object({
  factorId: z.string().uuid(),
  code: z.string().regex(/^\d{6}$/, 'Enter the six-digit code from your authenticator app.'),
  next: z.string(),
});

/** Steps an authenticated aal1 session up to aal2. */
export async function verifyStepUp(_prev: StepUpState, formData: FormData): Promise<StepUpState> {
  const parsed = schema.safeParse({
    factorId: formData.get('factorId'),
    code: String(formData.get('code') ?? '').trim(),
    next: formData.get('next') ?? '',
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Enter the six-digit code.' };
  }

  // Identity without the MFA gate — this screen exists precisely because the gate is unsatisfied.
  const user = await requireUserMfaPending();
  const result = await submitTotpCode(parsed.data.factorId, parsed.data.code);
  if (!result.ok) {
    // Worth a log line: repeated failures here are the signal that somebody holds the password but
    // not the second factor. The code itself is never logged.
    log.warn('mfa step-up rejected', { userId: user.id });
    return { error: result.message };
  }

  log.info('mfa step-up satisfied', { userId: user.id });
  // Outside the failure path so redirect()'s control-flow throw is not mistaken for an error.
  redirect(safeNext(parsed.data.next));
}

/** Escape hatch from the step-up screen: abandon the half-authenticated session entirely. */
export async function signOutFromStepUp(): Promise<void> {
  const supabase = await createSupabaseServerClient();
  await supabase.auth.signOut();
  redirect('/login');
}
