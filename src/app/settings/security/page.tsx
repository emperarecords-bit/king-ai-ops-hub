import Link from 'next/link';
import { requireUserMfaPending } from '@/domain/auth/guard';
import { listTotpFactors, mfaDecision, mfaEnrollmentRequired } from '@/domain/auth/mfa';
import { Card, PageHeader } from '@/components/ui';
import { MfaSetupForm } from './mfa-setup-form';

/**
 * Two-factor setup and management.
 *
 * Reachable while MFA is outstanding (the 'enroll' stage blocks everything else, and completing
 * setup here is the only way out of it), so it resolves identity with requireUserMfaPending. The
 * one dangerous operation on the page — removing a factor — enforces aal2 inside removeFactor()
 * rather than trusting this page's reachability rules.
 */
export default async function SecuritySettingsPage() {
  const user = await requireUserMfaPending();
  const factors = await listTotpFactors();
  const verified = factors.filter((f) => f.verified);
  const decision = await mfaDecision();
  const enrollmentRequired = mfaEnrollmentRequired();

  return (
    <div className="mx-auto max-w-2xl space-y-4 p-6">
      <PageHeader
        title="Security"
        subtitle="Two-factor authentication for your Hub sign-in."
      />
      <div className="text-sm">
        <Link href="/ops" className="underline opacity-70 hover:opacity-100">
          ← Hub
        </Link>
      </div>

      <Card>
        {verified.length > 0 ? (
          <p className="text-sm text-[var(--success)]">
            Two-factor authentication is <strong>on</strong> for {user.email}.
          </p>
        ) : (
          <div className="space-y-1">
            <p className="text-sm text-[var(--danger)]">
              Two-factor authentication is <strong>off</strong>.
            </p>
            <p className="text-xs text-[var(--muted)]">
              The Hub holds the credentials for GitHub, Vercel and Supabase, so a password on its
              own is the whole perimeter until a second factor is set up.
            </p>
          </div>
        )}
        {enrollmentRequired ? (
          <p className="mt-2 text-xs text-[var(--muted)]">
            This deployment requires two-factor authentication (HUB_REQUIRE_MFA).
          </p>
        ) : null}
      </Card>

      <Card>
        <MfaSetupForm
          factors={verified.map((f) => ({
            id: f.id,
            friendlyName: f.friendlyName,
            createdAt: f.createdAt,
          }))}
          /* Removal needs a stepped-up session; the form explains rather than offering a button
             that would only fail. */
          canRemove={decision === 'ok' && verified.length > 0}
        />
      </Card>
    </div>
  );
}
