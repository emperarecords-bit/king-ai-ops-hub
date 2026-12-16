import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureKey } from '@tests/support/fixture-key';
import { assertDisposableDbForVerification } from '@tests/support/require-disposable-db';
import { type TenantContext } from '@/types/domain';
import { getSetupDb } from '@/db/client';
import { memberships, organizations, profiles, projectMembers, projects, spendLimits } from '@/db/schema';
import { withTenant } from '@/db/tenant';
import { mintApiToken, revokeApiToken } from '@/domain/mcp/tokens';
import { authenticateMcp } from '@/domain/mcp/server';
import { MEDIA_PUBLISH_SCOPE } from '@/domain/media/publish-scope';
import { authenticateMediaPublish } from '@/domain/media/publish-auth';

/**
 * Screening Room publish credentials.
 *
 * The shelf could only ever be filled by an admin uploading through a signed-in browser, which no render box
 * has. These tests cover the machine path's authority boundary: the scope must be granted explicitly, the
 * credential is bound to ONE workspace, and a media credential is inert on the MCP transport.
 *
 * The cross-workspace case is the one that matters most. `putWorkspaceMedia` takes its prefix from the tenant
 * context, not the URL, so without the key check in `authenticateMediaPublish` a credential minted for one
 * workspace would happily write onto another's shelf.
 */

process.env.DATABASE_URL =
  process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? 'postgresql://king:king@localhost:5433/king_ai_hub';
process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY ?? Buffer.alloc(32).toString('base64');

assertDisposableDbForVerification('media-publish-token.test');

let available = false;
try {
  await getSetupDb().select({ one: profiles.id }).from(profiles).limit(1);
  available = true;
} catch (err) {
  console.warn(`[media-publish-token.test] SKIPPING — db not reachable: ${err instanceof Error ? err.message : err}`);
}

const db = getSetupDb();
let orgId = '';
let userId = '';
let ctxA: TenantContext;
let keyA = '';
let keyB = '';

async function seedProject(marker: string): Promise<{ ctx: TenantContext; key: string }> {
  const key = fixtureKey(marker);
  const pid = (await db.insert(projects).values({ orgId, key, name: marker }).returning({ id: projects.id }))[0]!.id;
  await db.insert(projectMembers).values({ orgId, projectId: pid, userId, role: 'admin' });
  await db.insert(spendLimits).values({ orgId, projectId: pid, monthlyLimitMicros: 100_000_000n });
  return { ctx: { userId, orgId, projectId: pid, orgRole: 'owner', projectRole: 'admin' }, key };
}

async function mintToken(ctx: TenantContext, scopes: string[]): Promise<{ id: string; secret: string }> {
  const minted = await withTenant(ctx, (tx) =>
    // `scopes` is validated against GRANTABLE_SCOPES inside; the cast keeps this helper generic for the
    // "wrong scope" case below.
    mintApiToken(tx, ctx, { name: `t-${randomUUID().slice(0, 6)}`, scopes: scopes as never, expiresAt: null }),
  );
  return { id: minted.id, secret: minted.secret };
}

async function mint(ctx: TenantContext, scopes: string[]): Promise<string> {
  return (await mintToken(ctx, scopes)).secret;
}

beforeAll(async () => {
  if (!available) return;
  userId = randomUUID();
  await db.insert(profiles).values({ id: userId, email: `mediapub-${randomUUID().slice(0, 8)}@t.local`, displayName: 'A' });
  orgId = (
    await db.insert(organizations).values({ name: 'O', slug: `mediapub-${randomUUID().slice(0, 8)}` }).returning({ id: organizations.id })
  )[0]!.id;
  await db.insert(memberships).values({ orgId, userId, role: 'owner' });
  const a = await seedProject('mediapubA');
  const b = await seedProject('mediapubB');
  ctxA = a.ctx;
  keyA = a.key;
  // Only B’s KEY is needed: the cross-workspace case aims A’s credential at it.
  keyB = b.key;
});
afterAll(async () => {
  if (available) await getSetupDb().update(projects).set({ archived: true }).where(eq(projects.orgId, orgId));
});

describe.skipIf(!available)('Screening Room publish credentials', () => {
  it('a media:publish credential authenticates for its OWN workspace', async () => {
    const secret = await mint(ctxA, [MEDIA_PUBLISH_SCOPE]);
    const auth = await authenticateMediaPublish(secret, keyA);
    expect(auth).not.toBeNull();
    expect(auth!.ctx.projectId).toBe(ctxA.projectId);
    expect(auth!.ctx.orgId).toBe(orgId);
  });

  it('refuses the SAME credential aimed at another workspace', async () => {
    const secret = await mint(ctxA, [MEDIA_PUBLISH_SCOPE]);
    // Same admin, same org, a workspace they genuinely belong to — and still refused, because the credential
    // is bound to project A. This is what stops one render box writing onto every shelf.
    expect(await authenticateMediaPublish(secret, keyB)).toBeNull();
    expect(await authenticateMediaPublish(secret, keyA)).not.toBeNull();
  });

  it('refuses a credential that was never granted the publish scope', async () => {
    const secret = await mint(ctxA, ['list_projects']);
    expect(await authenticateMediaPublish(secret, keyA)).toBeNull();
  });

  it('a media credential grants NOTHING over the MCP transport', async () => {
    const secret = await mint(ctxA, [MEDIA_PUBLISH_SCOPE]);
    const mcp = await authenticateMcp(secret);
    // It resolves as an identity, but `media:publish` is not a tool name, so its tool set is empty.
    expect(mcp).not.toBeNull();
    expect(mcp!.scopes).toEqual([]);
  });

  it('revocation inerts it — proven against a garbage-token control', async () => {
    const { id, secret } = await mintToken(ctxA, [MEDIA_PUBLISH_SCOPE]);
    expect(await authenticateMediaPublish(secret, keyA)).not.toBeNull();

    // CONTROL FIRST: a well-formed token that was never minted must also be refused. Without this, "revoked"
    // and "this code path refuses everything" look identical.
    const garbage = `kmcp_${Buffer.from(randomUUID()).toString('base64url')}`;
    expect(await authenticateMediaPublish(garbage, keyA)).toBeNull();

    await withTenant(ctxA, (tx) => revokeApiToken(tx, ctxA, id));

    expect(await authenticateMediaPublish(secret, keyA)).toBeNull();
  });
});
