/**
 * The multi-factor gate POLICY — pure, and deliberately free of any runtime binding.
 *
 * It lives in lib/ rather than domain/auth/ because two different runtimes need the identical
 * decision: the server identity boundary (requireUser, via domain/auth/mfa.ts) and the Next
 * middleware that performs the UX redirect. Middleware cannot import domain/auth/mfa.ts — that
 * module pulls in `server-only` and `next/headers` cookies(), neither of which exists in the
 * middleware runtime. Keeping the rule here means there is ONE implementation to reason about
 * instead of two that drift.
 */

/** Supabase's view of the session's factor assurance. `nextLevel === 'aal2'` ⟺ ≥1 VERIFIED factor. */
export interface AssuranceSnapshot {
  readonly currentLevel: string | null;
  readonly nextLevel: string | null;
}

/**
 * - `ok`        — let the request through.
 * - `challenge` — the user HAS a verified factor but this session is still aal1: step up.
 * - `enroll`    — no verified factor and the deployment requires one: enrol before continuing.
 */
export type MfaDecision = 'ok' | 'challenge' | 'enroll';

/**
 * Two properties this encodes on purpose:
 *
 * 1. `challenge` can never lock anybody out. It fires only when the account already has a verified
 *    factor, i.e. the user is holding the authenticator that satisfies it. That is why enrolment
 *    can stay optional (`requireEnrollment: false`) while still being MANDATORY once completed —
 *    opt-in to start, no opt-out afterwards.
 *
 * 2. An unreadable assurance (`assurance: null`) FAILS CLOSED to `challenge`, never to `ok`.
 *    Failing open would make the whole gate bypassable by anything that can induce an error while
 *    reading the session. The challenge screen handles the no-factor case gracefully (it offers
 *    enrolment and sign-out), so failing closed is not a dead end.
 */
export function decideMfaGate(input: {
  assurance: AssuranceSnapshot | null;
  requireEnrollment: boolean;
}): MfaDecision {
  const { assurance, requireEnrollment } = input;
  if (assurance === null) return 'challenge';

  // Supabase reports nextLevel 'aal2' only for a VERIFIED factor, so an enrolment that was started
  // and abandoned (unverified) does not strand the account behind a challenge it cannot answer.
  const hasVerifiedFactor = assurance.nextLevel === 'aal2';
  if (hasVerifiedFactor) {
    return assurance.currentLevel === 'aal2' ? 'ok' : 'challenge';
  }
  return requireEnrollment ? 'enroll' : 'ok';
}

/**
 * Whether this deployment forces enrolment on users who have no factor yet. Default OFF.
 *
 * Off is the safe default for a ROLLOUT, not a weak default for a steady state: shipping the gate
 * with enrolment forced would lock every existing session out of the Hub the moment it deployed,
 * including the owner's. Enrol first, then set HUB_REQUIRE_MFA=1. Note that the `challenge` branch
 * is live regardless of this flag — an enrolled account is always required to step up.
 */
export function mfaEnrollmentRequired(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.HUB_REQUIRE_MFA;
  return raw === '1' || raw === 'true';
}
