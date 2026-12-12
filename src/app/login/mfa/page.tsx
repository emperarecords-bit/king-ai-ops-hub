import Link from 'next/link';
import { redirect } from 'next/navigation';
import { requireUserMfaPending } from '@/domain/auth/guard';
import { listTotpFactors, mfaDecision } from '@/domain/auth/mfa';
import { safeNext } from '@/lib/safe-next';
import { signOutFromStepUp } from './actions';
import { StepUpForm } from './step-up-form';

/**
 * The step-up screen: an authenticated session that has not met its factor requirement.
 *
 * Reachable only while MFA is outstanding — once the session is aal2 this redirects onward, so it
 * cannot become a screen the owner gets stuck on after succeeding.
 */
export default async function MfaStepUpPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const next = safeNext(Array.isArray(sp.next) ? sp.next[0] : sp.next);

  // Not requireUser(): the whole point of this page is that requireUser() would throw.
  const user = await requireUserMfaPending();

  const decision = await mfaDecision();
  if (decision === 'ok') redirect(next);

  const verified = (await listTotpFactors()).filter((f) => f.verified);

  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <h1 className="text-2xl font-bold tracking-tight">Two-factor authentication</h1>
          <p className="mt-2 text-sm text-[var(--muted)]">
            Signed in as {user.email}
          </p>
        </div>

        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-6">
          {verified.length > 0 ? (
            <StepUpForm factorId={verified[0]!.id} next={next} />
          ) : (
            // The 'enroll' stage: HUB_REQUIRE_MFA is on and this account has no factor yet. Also
            // where a fail-closed unreadable assurance lands, which is why it offers a way forward
            // instead of just refusing.
            <div className="space-y-4">
              <p className="text-sm">
                This Hub requires two-factor authentication, and this account has no authenticator
                set up yet.
              </p>
              <Link
                href="/settings/security"
                className="block w-full rounded-md bg-[var(--accent)] px-4 py-2 text-center text-sm font-semibold text-[#0b0e14] hover:bg-[var(--accent-strong)]"
              >
                Set up an authenticator
              </Link>
            </div>
          )}

          <form action={signOutFromStepUp} className="mt-4 border-t border-[var(--border)] pt-4">
            <button
              type="submit"
              className="w-full text-xs text-[var(--muted)] underline hover:text-[var(--foreground)]"
            >
              Sign out instead
            </button>
          </form>
        </div>
      </div>
    </main>
  );
}
