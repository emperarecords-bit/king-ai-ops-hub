import { redirect } from 'next/navigation';
import { sessionState } from '@/domain/auth/guard';
import { DEFAULT_LANDING, safeNext } from '@/lib/safe-next';
import { LoginForm } from './login-form';

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  // Validated once here, then handed to BOTH branches: an already-signed-in owner is sent straight
  // on, and the form carries it so the post-submit redirect honours it too.
  const next = safeNext(Array.isArray(sp.next) ? sp.next[0] : sp.next);

  // Three states, not two. `currentUser()` reports null for a session that is authenticated but
  // has not met its factor requirement, which would otherwise show a sign-in form to somebody who
  // is already signed in — and whose password would just mint another half-authenticated session.
  const state = await sessionState();
  if (state === 'ready') redirect(next);
  if (state === 'mfa_pending') {
    redirect(next === DEFAULT_LANDING ? '/login/mfa' : `/login/mfa?next=${encodeURIComponent(next)}`);
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <h1 className="text-3xl font-bold tracking-tight">
            King <span className="text-[var(--accent)]">AI Ops</span> Hub
          </h1>
          <p className="mt-2 text-sm text-[var(--muted)]">
            One control plane. Two model vendors. Zero context bleed.
          </p>
        </div>
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-6">
          <LoginForm next={next} />
        </div>
      </div>
    </main>
  );
}
