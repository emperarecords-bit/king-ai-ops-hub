import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppError, ForbiddenError } from '@/lib/errors';
import { createWorkspaceSchema, resolveWorkspaceOrg } from '@/domain/projects/provision';
import { type AdministeredOrg } from '@/db/system';

/**
 * Regression cover for the arbitrary org pick in workspace creation.
 *
 * `createWorkspace` used to take the first owner/admin row off an UNORDERED
 * membership read, so a user who owns two organizations got whichever one
 * Postgres happened to return. On the live Hub the oldest of the owner's two
 * organizations is the near-empty one, so merely sorting would have made the
 * WRONG org the consistent answer — hence an ambiguous case now refuses.
 */

const EMPERA: AdministeredOrg = {
  orgId: '65ff3154-3ad7-4f7a-a889-7d3ae4bb7d77',
  name: 'Empera International',
  orgRole: 'owner',
};
const SIDE: AdministeredOrg = {
  orgId: '37e128ba-ebf9-4c6e-aa90-6481e48037e3',
  name: "emperarecords's Company",
  orgRole: 'owner',
};

describe('resolveWorkspaceOrg — never guesses between organizations', () => {
  it('returns null for a brand-new user so the caller still creates their first org', () => {
    expect(resolveWorkspaceOrg([])).toBeNull();
  });

  it('resolves implicitly when there is exactly one candidate', () => {
    expect(resolveWorkspaceOrg([EMPERA])).toEqual(EMPERA);
    // An admin (not just an owner) is a valid single candidate.
    const admin = { ...SIDE, orgRole: 'admin' as const };
    expect(resolveWorkspaceOrg([admin])).toEqual(admin);
  });

  it('REFUSES to pick when the user owns two organizations and named neither', () => {
    let thrown: unknown;
    try {
      resolveWorkspaceOrg([EMPERA, SIDE]);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AppError);
    expect((thrown as AppError).code).toBe('validation');
    // The public message has to be actionable — ValidationError's generic
    // "Invalid input." would tell the owner nothing.
    expect((thrown as AppError).publicMessage).toContain('choose which one');
    expect((thrown as AppError).publicMessage).toContain('2 organizations');
  });

  it('honours an explicit choice, including one that is not first in the list', () => {
    expect(resolveWorkspaceOrg([EMPERA, SIDE], SIDE.orgId)).toEqual(SIDE);
    expect(resolveWorkspaceOrg([EMPERA, SIDE], EMPERA.orgId)).toEqual(EMPERA);
    // Order of the candidate list must not change the answer.
    expect(resolveWorkspaceOrg([SIDE, EMPERA], EMPERA.orgId)).toEqual(EMPERA);
  });

  it('refuses an org the user does not administer, indistinguishably from a missing one', () => {
    const foreign = '00000000-0000-4000-8000-000000000001';
    const notMine = () => resolveWorkspaceOrg([EMPERA, SIDE], foreign);
    const noSuchOrg = () => resolveWorkspaceOrg([], foreign);
    expect(notMine).toThrow(ForbiddenError);
    expect(noSuchOrg).toThrow(ForbiddenError);
    // Same public message either way: a caller cannot probe for org ids.
    let a = '';
    let b = '';
    try {
      notMine();
    } catch (err) {
      a = (err as AppError).publicMessage;
    }
    try {
      noSuchOrg();
    } catch (err) {
      b = (err as AppError).publicMessage;
    }
    expect(a).toBe(b);
    expect(a).not.toContain(foreign);
  });

  it('an explicit choice beats the single-candidate shortcut rather than bypassing the check', () => {
    // One candidate, but a DIFFERENT org asked for: still forbidden, not silently
    // downgraded to "well, there is only one".
    expect(() => resolveWorkspaceOrg([EMPERA], SIDE.orgId)).toThrow(ForbiddenError);
  });
});

describe('createWorkspaceSchema — orgId is optional but must be a uuid', () => {
  it('accepts input without an orgId (the single-org and new-user paths)', () => {
    const parsed = createWorkspaceSchema.safeParse({ name: 'Cosmic Core' });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.orgId).toBeUndefined();
  });

  it('accepts a uuid orgId and rejects a non-uuid one', () => {
    expect(createWorkspaceSchema.safeParse({ name: 'Cosmic Core', orgId: EMPERA.orgId }).success).toBe(
      true,
    );
    expect(createWorkspaceSchema.safeParse({ name: 'Cosmic Core', orgId: 'empera' }).success).toBe(
      false,
    );
  });
});

describe('pre-tenant membership reads are deterministically ordered', () => {
  // These two reads cannot be exercised without a database, and an unordered
  // SELECT is exactly the defect being fixed, so the ORDER BY is pinned at the
  // source. Line endings are normalized so the pins hold on LF and CRLF alike.
  const src = readFileSync(join('src', 'db', 'system.ts'), 'utf8').replaceAll('\r\n', '\n');

  function bodyOf(fnName: string): string {
    const start = src.indexOf(`export async function ${fnName}`);
    expect(start, `${fnName} not found in src/db/system.ts`).toBeGreaterThan(-1);
    const next = src.indexOf('\nexport ', start + 1);
    return src.slice(start, next === -1 ? src.length : next);
  }

  it('findMemberships orders by createdAt with orgId as a total tiebreak', () => {
    const body = bodyOf('findMemberships');
    expect(body).toContain('.orderBy(');
    expect(body).toContain('asc(memberships.createdAt)');
    expect(body).toContain('asc(memberships.orgId)');
  });

  it('findAdministeredOrgs is ordered and filtered to owner/admin only', () => {
    const body = bodyOf('findAdministeredOrgs');
    expect(body).toContain('.orderBy(');
    expect(body).toContain("inArray(memberships.role, ['owner', 'admin'])");
    // Scoped to the caller like every other read in this pre-tenant file.
    expect(body).toContain('eq(memberships.userId, userId)');
  });
});
