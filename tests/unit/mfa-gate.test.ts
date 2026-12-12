import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  decideMfaGate,
  mfaEnrollmentRequired,
  type AssuranceSnapshot,
} from '@/lib/mfa-policy';
import { toQrDataUri } from '@/domain/auth/mfa';
import { MfaRequiredError } from '@/lib/errors';

/** Source read with line endings normalised: errors.ts is CRLF in the worktree, the rest are LF. */
function source(...parts: string[]): string {
  return readFileSync(join(...parts), 'utf8').replaceAll('\r\n', '\n');
}

const NOT_ENROLLED: AssuranceSnapshot = { currentLevel: 'aal1', nextLevel: 'aal1' };
const ENROLLED_NOT_STEPPED_UP: AssuranceSnapshot = { currentLevel: 'aal1', nextLevel: 'aal2' };
const STEPPED_UP: AssuranceSnapshot = { currentLevel: 'aal2', nextLevel: 'aal2' };

describe('decideMfaGate — the decision table', () => {
  it('lets a user with no factor through when enrolment is optional', () => {
    expect(decideMfaGate({ assurance: NOT_ENROLLED, requireEnrollment: false })).toBe('ok');
  });

  it('demands enrolment from a user with no factor when the deployment requires one', () => {
    expect(decideMfaGate({ assurance: NOT_ENROLLED, requireEnrollment: true })).toBe('enroll');
  });

  it('challenges an enrolled user whose session is still aal1', () => {
    expect(decideMfaGate({ assurance: ENROLLED_NOT_STEPPED_UP, requireEnrollment: false })).toBe(
      'challenge',
    );
  });

  it('lets a stepped-up session through', () => {
    expect(decideMfaGate({ assurance: STEPPED_UP, requireEnrollment: false })).toBe('ok');
    expect(decideMfaGate({ assurance: STEPPED_UP, requireEnrollment: true })).toBe('ok');
  });
});

describe('decideMfaGate — the invariants that make this a gate at all', () => {
  /**
   * The whole design rests on this: enrolment is opt-in, but staying enrolled is NOT opt-out.
   * If HUB_REQUIRE_MFA could relax the challenge branch, then turning the flag off — a one-line
   * config change, reachable by anyone who can set an env var — would silently disable MFA for
   * accounts that had already enrolled.
   */
  it('NEVER downgrades an enrolled-but-aal1 session to ok, whatever the flag says', () => {
    for (const requireEnrollment of [true, false]) {
      expect(decideMfaGate({ assurance: ENROLLED_NOT_STEPPED_UP, requireEnrollment })).toBe(
        'challenge',
      );
    }
  });

  /**
   * Fail-closed. Failing open here would make the entire gate bypassable by anything that can
   * make reading the session's assurance fail.
   */
  it('fails CLOSED when the assurance cannot be read', () => {
    for (const requireEnrollment of [true, false]) {
      expect(decideMfaGate({ assurance: null, requireEnrollment })).toBe('challenge');
    }
  });

  /**
   * An enrolment that was started and abandoned leaves an UNVERIFIED factor. Supabase keeps
   * nextLevel at 'aal1' for those, so such an account must not be challenged — it has no working
   * authenticator with which to answer.
   */
  it('does not challenge an account whose only factor is unverified', () => {
    expect(decideMfaGate({ assurance: NOT_ENROLLED, requireEnrollment: false })).toBe('ok');
  });

  it('treats an unknown/future assurance level as not-enrolled rather than crashing', () => {
    expect(
      decideMfaGate({ assurance: { currentLevel: 'aal3', nextLevel: 'aal3' }, requireEnrollment: false }),
    ).toBe('ok');
  });
});

describe('mfaEnrollmentRequired', () => {
  it('is off by default, so deploying the gate cannot lock the owner out', () => {
    expect(mfaEnrollmentRequired({})).toBe(false);
    expect(mfaEnrollmentRequired({ HUB_REQUIRE_MFA: undefined })).toBe(false);
    expect(mfaEnrollmentRequired({ HUB_REQUIRE_MFA: '' })).toBe(false);
  });

  it('accepts exactly the repo-wide truthy spellings', () => {
    expect(mfaEnrollmentRequired({ HUB_REQUIRE_MFA: '1' })).toBe(true);
    expect(mfaEnrollmentRequired({ HUB_REQUIRE_MFA: 'true' })).toBe(true);
  });

  it('does not treat near-misses as enabled', () => {
    for (const raw of ['0', 'false', 'TRUE', 'yes', 'on', ' 1']) {
      expect(mfaEnrollmentRequired({ HUB_REQUIRE_MFA: raw })).toBe(false);
    }
  });
});

describe('toQrDataUri', () => {
  it('passes a data URI through untouched', () => {
    const uri = 'data:image/svg+xml;utf8,%3Csvg%3E%3C/svg%3E';
    expect(toQrDataUri(uri)).toBe(uri);
  });

  it('encodes raw SVG into a data URI', () => {
    const out = toQrDataUri('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(out.startsWith('data:image/svg+xml;utf8,')).toBe(true);
  });

  /**
   * The point of the conversion: whatever the auth server returns must end up as an <img> source,
   * never as markup that could be inlined into the document. Percent-encoding the angle brackets
   * is what guarantees that even if the rendering site were changed to inline it.
   */
  it('leaves no raw angle brackets for a markup sink to interpret', () => {
    const out = toQrDataUri('<svg><script>alert(1)</script></svg>');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('<svg');
  });
});

describe('MfaRequiredError', () => {
  it('carries the stage and a message that does not tell the user to sign in again', () => {
    const challenge = new MfaRequiredError('challenge');
    expect(challenge.code).toBe('mfa_required');
    expect(challenge.stage).toBe('challenge');
    expect(challenge.publicMessage.toLowerCase()).toContain('authenticator');

    const enroll = new MfaRequiredError('enroll');
    expect(enroll.stage).toBe('enroll');
    expect(enroll.publicMessage.toLowerCase()).toContain('two-factor');
  });
});

/**
 * Wiring guards. The policy above is only worth anything if it is actually installed at the
 * identity boundary and in middleware — and these are exactly the connections a later refactor
 * can sever without any test going red.
 */
describe('the gate is wired in, and stays wired in', () => {
  const guard = source('src', 'domain', 'auth', 'guard.ts');
  const middleware = source('src', 'middleware.ts');
  const mfa = source('src', 'domain', 'auth', 'mfa.ts');
  const policy = source('src', 'lib', 'mfa-policy.ts');

  it('requireUser consults the gate and throws MfaRequiredError', () => {
    const body = guard.slice(guard.indexOf('export const requireUser'));
    const fn = body.slice(0, body.indexOf('\n});'));
    expect(fn).toContain('mfaDecision()');
    expect(fn).toContain('MfaRequiredError');
  });

  it('requireTenant still routes through the GATED requireUser, not the pending escape hatch', () => {
    const body = guard.slice(guard.indexOf('export async function requireTenant'));
    const fn = body.slice(0, body.indexOf('\n}'));
    expect(fn).toContain('await requireUser()');
    expect(fn).not.toContain('requireUserMfaPending');
  });

  it('middleware reuses the shared policy instead of reimplementing the rule', () => {
    expect(middleware).toContain("from '@/lib/mfa-policy'");
    expect(middleware).toContain('decideMfaGate(');
  });

  /**
   * A session at the CHALLENGE stage must not reach factor management: an attacker holding only
   * the password could otherwise delete the factor and walk straight through the gate. Only the
   * 'enroll' stage — which by definition has no factor to delete — may reach that page.
   */
  it('middleware exempts /settings/security for the enroll stage ONLY', () => {
    const block = middleware.slice(middleware.indexOf('const allowedWhilePending'));
    const expr = block.slice(0, block.indexOf(';'));
    const [enrollBranch, otherBranch] = expr.split('?')[1]!.split(':');
    expect(enrollBranch).toContain('/settings/security');
    expect(otherBranch).not.toContain('/settings/security');
  });

  it('removing a factor asserts aal2 in the domain layer, not only in middleware', () => {
    const body = mfa.slice(mfa.indexOf('export async function removeFactor'));
    const fn = body.slice(0, body.indexOf('\n}'));
    expect(fn).toContain("aal2");
    expect(fn).toContain('readAssurance()');
  });

  /**
   * mfa-policy.ts must stay runtime-agnostic. An `import 'server-only'` here would be invisible
   * locally and break the middleware bundle at build time.
   */
  it('the policy module imports nothing that pins it to the server runtime', () => {
    // Asserted against the IMPORT STATEMENTS, not the whole file: the module's own comments name
    // next/headers while explaining why it must not import it, and a substring match on the prose
    // would fail on the documentation rather than on a real dependency.
    const imports = policy.split('\n').filter((line) => /^\s*import\b/.test(line));
    expect(imports).toHaveLength(0);
    for (const forbidden of ['server-only', 'next/headers', '@supabase']) {
      expect(imports.some((line) => line.includes(forbidden))).toBe(false);
    }
  });
});
