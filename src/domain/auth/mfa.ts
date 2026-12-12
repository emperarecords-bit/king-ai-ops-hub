import 'server-only';
import {
  type AssuranceSnapshot,
  decideMfaGate,
  type MfaDecision,
  mfaEnrollmentRequired,
} from '@/lib/mfa-policy';
import { createSupabaseServerClient } from './supabase';

/**
 * Multi-factor (TOTP) assurance for human sessions.
 *
 * The Hub is a credential concentrator: it holds the GitHub App private key, the Supabase
 * management token, the Vercel token, the Tigris/S3 keys and APP_ENCRYPTION_KEY, which unwraps
 * the per-workspace AccurateBids tokens. A single password therefore stands between an attacker
 * and three control planes, so a second factor belongs on the HUMAN path specifically.
 *
 * Scope, deliberately: this gates SESSION (cookie) auth only. Machine principals authenticate with
 * their own credentials and lifecycles and must NOT be swept into a human MFA gate —
 *   - runner bearer credentials (requireRunnerOrTenant, VER-002),
 *   - /api/mcp api_tokens,
 *   - the worker and standing-work ticks, which hold no session at all.
 * None of those reach requireUser(), which is where the gate is installed.
 */

// Re-exported so callers of the auth domain need not know where the pure policy lives.
export { type AssuranceSnapshot, type MfaDecision, decideMfaGate, mfaEnrollmentRequired };

/**
 * Reads the current session's assurance, or null when it cannot be determined.
 * Callers must treat null as fail-closed (see decideMfaGate).
 *
 * Cost: no network round trip in the normal case. Verified against auth-js 2.110.8 — the no-JWT
 * path calls getSession() (cookie storage, refreshing only if the token has expired), decodes the
 * access token locally for `aal`, and derives nextLevel from the factors embedded in the STORED
 * session. Safe to call per request, and per render on a landing page.
 *
 * Consequence of that last part: a factor enrolled in a DIFFERENT session is not visible here until
 * this session's token refreshes (≤1h by default), so that other session is not challenged until
 * then. Acceptable — it is already authenticated, and the session that performed the enrolment is
 * upgraded to aal2 immediately by challengeAndVerify. Worth knowing before chasing it as a bug.
 */
export async function readAssurance(): Promise<AssuranceSnapshot | null> {
  try {
    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (error || !data) return null;
    return { currentLevel: data.currentLevel, nextLevel: data.nextLevel };
  } catch {
    return null;
  }
}

/** The gate decision for the current request. */
export async function mfaDecision(): Promise<MfaDecision> {
  return decideMfaGate({
    assurance: await readAssurance(),
    requireEnrollment: mfaEnrollmentRequired(),
  });
}

export interface FactorSummary {
  readonly id: string;
  readonly friendlyName: string | null;
  readonly verified: boolean;
  readonly createdAt: string | null;
}

/** Every TOTP factor on the account, verified or not. */
export async function listTotpFactors(): Promise<FactorSummary[]> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error || !data) return [];
  return data.all
    .filter((f) => f.factor_type === 'totp')
    .map((f) => ({
      id: f.id,
      friendlyName: f.friendly_name ?? null,
      verified: f.status === 'verified',
      createdAt: f.created_at ?? null,
    }));
}

export interface EnrollmentOffer {
  readonly factorId: string;
  /**
   * The QR code as an `<img src>`-ready data URI.
   *
   * Supabase hands back SVG for this, and the obvious rendering — React's raw-HTML injection
   * escape hatch — would inline third-party markup into the page, where an <svg> can legally carry
   * a <script> element. An <img> pointing at an SVG data URI renders identically but runs no script
   * by specification, so the markup never becomes executable. (CSP already allows `img-src data:`.)
   *
   * NB the literal name of that escape hatch is deliberately not written here: tests/unit/
   * env-hygiene.test.ts bans the identifier across src/ via git grep, and that guard is worth more
   * than the convenience of naming it in a comment.
   */
  readonly qrCodeDataUri: string;
  /** The base32 secret, for manual entry when a camera is not available. */
  readonly secret: string;
}

/** Normalises Supabase's QR payload — already a data URI in some versions, raw SVG in others. */
export function toQrDataUri(qrCode: string): string {
  const trimmed = qrCode.trim();
  if (trimmed.startsWith('data:')) return trimmed;
  return `data:image/svg+xml;utf8,${encodeURIComponent(trimmed)}`;
}

/**
 * Starts a fresh TOTP enrolment.
 *
 * Abandoned enrolments are cleared first: an unverified factor left over from a previous attempt
 * otherwise occupies the friendly name and makes a retry fail with "factor already exists", which
 * reads to the user as a permanently broken button. Only UNVERIFIED factors are removed here —
 * dropping a verified one would silently downgrade the account's security.
 */
export async function beginTotpEnrollment(friendlyName: string): Promise<EnrollmentOffer> {
  const supabase = await createSupabaseServerClient();

  for (const factor of await listTotpFactors()) {
    if (!factor.verified) await supabase.auth.mfa.unenroll({ factorId: factor.id });
  }

  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
    friendlyName,
  });
  if (error || !data) {
    throw new Error(`mfa.enroll failed: ${error?.message ?? 'no data returned'}`);
  }
  return { factorId: data.id, qrCodeDataUri: toQrDataUri(data.totp.qr_code), secret: data.totp.secret };
}

/**
 * Submits a 6-digit code against a factor. Used for BOTH completing an enrolment and stepping an
 * existing session up to aal2 — Supabase treats them the same, and on success the session's own
 * access token is upgraded, which is what the gate then observes.
 */
export async function submitTotpCode(factorId: string, code: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) {
    // Uniform, non-specific: never distinguish "wrong code" from "unknown factor" or "expired
    // challenge", and never echo the submitted code back.
    return { ok: false, message: 'That code was not accepted. Check your authenticator app and try again.' };
  }
  return { ok: true };
}

/**
 * Removes a factor.
 *
 * Asserts aal2 ITSELF rather than relying on the middleware that also blocks this path. Turning
 * off a security control is exactly the operation that must not be reachable from a session which
 * has not proved it holds the factor — otherwise an attacker with only the password deletes the
 * factor and the gate evaporates. Middleware is the outer lock; this is the one that counts.
 */
export async function removeFactor(factorId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const assurance = await readAssurance();
  if (assurance?.currentLevel !== 'aal2') {
    return { ok: false, message: 'Verify your current authenticator before removing it.' };
  }
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.mfa.unenroll({ factorId });
  if (error) return { ok: false, message: 'Could not remove that factor.' };
  return { ok: true };
}
