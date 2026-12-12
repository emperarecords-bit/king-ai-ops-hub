'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { log } from '@/lib/log';
import { requireUserMfaPending } from '@/domain/auth/guard';
import {
  beginTotpEnrollment,
  removeFactor,
  submitTotpCode,
  type EnrollmentOffer,
} from '@/domain/auth/mfa';

/**
 * One action, one state object, three intents — the enrolment handshake is inherently two requests
 * (offer a secret, then confirm a code derived from it), so the offer has to survive between them.
 * Carrying it in the form state keeps it out of any server-side session store. Nothing secret is
 * leaked by doing so: the secret is precisely what we are showing the user.
 */
export interface SecurityState {
  error: string | null;
  notice: string | null;
  offer: EnrollmentOffer | null;
}

export const initialSecurityState: SecurityState = { error: null, notice: null, offer: null };

const confirmSchema = z.object({
  factorId: z.string().uuid(),
  code: z.string().regex(/^\d{6}$/, 'Enter the six-digit code from your authenticator app.'),
});

const removeSchema = z.object({ factorId: z.string().uuid() });

export async function manageMfa(_prev: SecurityState, formData: FormData): Promise<SecurityState> {
  // Identity WITHOUT the gate: at the 'enroll' stage requireUser() throws, and this page is the
  // only way out of that stage. It grants no project access — see requireUserMfaPending.
  const user = await requireUserMfaPending();
  const intent = String(formData.get('intent') ?? '');

  if (intent === 'start') {
    try {
      const offer = await beginTotpEnrollment('Authenticator');
      return { error: null, notice: null, offer };
    } catch (err) {
      log.error('mfa enrolment could not be started', { userId: user.id, err });
      return { ...initialSecurityState, error: 'Could not start setup. Try again.' };
    }
  }

  if (intent === 'confirm') {
    const parsed = confirmSchema.safeParse({
      factorId: formData.get('factorId'),
      code: String(formData.get('code') ?? '').trim(),
    });
    if (!parsed.success) {
      // Keep the offer on screen: losing the QR code on a mistyped digit would force the user to
      // start over and re-scan, which is how people end up with a drawer full of dead factors.
      const factorId = String(formData.get('factorId') ?? '');
      const qrCodeDataUri = String(formData.get('qrCodeDataUri') ?? '');
      const secret = String(formData.get('secret') ?? '');
      return {
        error: parsed.error.issues[0]?.message ?? 'Enter the six-digit code.',
        notice: null,
        offer: factorId && qrCodeDataUri && secret ? { factorId, qrCodeDataUri, secret } : null,
      };
    }

    const result = await submitTotpCode(parsed.data.factorId, parsed.data.code);
    if (!result.ok) {
      log.warn('mfa enrolment code rejected', { userId: user.id });
      return {
        error: result.message,
        notice: null,
        offer: {
          factorId: parsed.data.factorId,
          qrCodeDataUri: String(formData.get('qrCodeDataUri') ?? ''),
          secret: String(formData.get('secret') ?? ''),
        },
      };
    }

    log.info('mfa factor enrolled', { userId: user.id });
    revalidatePath('/settings/security');
    return {
      error: null,
      notice: 'Two-factor authentication is on. You will be asked for a code when you sign in.',
      offer: null,
    };
  }

  if (intent === 'remove') {
    const parsed = removeSchema.safeParse({ factorId: formData.get('factorId') });
    if (!parsed.success) return { ...initialSecurityState, error: 'Invalid request.' };

    // removeFactor() asserts aal2 on its own; this action does not second-guess it.
    const result = await removeFactor(parsed.data.factorId);
    if (!result.ok) {
      log.warn('mfa factor removal refused', { userId: user.id });
      return { ...initialSecurityState, error: result.message };
    }
    log.info('mfa factor removed', { userId: user.id });
    revalidatePath('/settings/security');
    return { error: null, notice: 'Authenticator removed.', offer: null };
  }

  return { ...initialSecurityState, error: 'Invalid request.' };
}
