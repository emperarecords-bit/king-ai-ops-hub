'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireTenant } from '@/domain/auth/guard';
import { withTenant } from '@/db/tenant';
import { MEDIA_PUBLISH_SCOPE } from '@/domain/media/publish-scope';
import { mintApiToken, revokeApiToken } from '@/domain/mcp/tokens';
import { toPublicMessage } from '@/lib/errors';

/**
 * Minting and revoking Screening Room publish credentials.
 *
 * `mintApiToken` has existed (admin-only, hashed, audited, RLS-confined) since Phase 5 but had no caller in the
 * app at all — no page, no script — so no token could be obtained through the product. These two actions are
 * that missing surface, deliberately narrowed: they only ever grant MEDIA_PUBLISH_SCOPE. Granting MCP tools
 * stays out of reach of this page.
 *
 * The plaintext secret is returned from the mint action exactly once and never stored; the caller shows it and
 * forgets it.
 */

export interface MintState {
  readonly error: string | null;
  /** Present only on the single response that created it. */
  readonly secret?: string;
  readonly name?: string;
}

const mintInput = z.object({
  projectKey: z.string().trim().min(1),
  name: z.string().trim().min(1, 'Name this credential (e.g. "KINEMA render box").').max(120),
});

export async function mintPublishToken(_prev: MintState, formData: FormData): Promise<MintState> {
  const parsed = mintInput.safeParse({
    projectKey: formData.get('projectKey'),
    name: formData.get('name'),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Invalid input.' };
  const { projectKey, name } = parsed.data;

  try {
    const ctx = await requireTenant(projectKey);
    if (ctx.projectRole !== 'admin') {
      return { error: 'Only workspace admins can create publish credentials.' };
    }
    const minted = await withTenant(ctx, (tx) =>
      mintApiToken(tx, ctx, { name, scopes: [MEDIA_PUBLISH_SCOPE], expiresAt: null }),
    );
    revalidatePath(`/p/${projectKey}/media`);
    return { error: null, secret: minted.secret, name };
  } catch (err) {
    return { error: toPublicMessage(err) };
  }
}

export interface RevokeState {
  readonly error: string | null;
}

const revokeInput = z.object({
  projectKey: z.string().trim().min(1),
  tokenId: z.string().uuid(),
});

export async function revokePublishToken(_prev: RevokeState, formData: FormData): Promise<RevokeState> {
  const parsed = revokeInput.safeParse({
    projectKey: formData.get('projectKey'),
    tokenId: formData.get('tokenId'),
  });
  if (!parsed.success) return { error: 'Invalid input.' };
  const { projectKey, tokenId } = parsed.data;

  try {
    const ctx = await requireTenant(projectKey);
    if (ctx.projectRole !== 'admin') {
      return { error: 'Only workspace admins can revoke publish credentials.' };
    }
    await withTenant(ctx, (tx) => revokeApiToken(tx, ctx, tokenId));
    revalidatePath(`/p/${projectKey}/media`);
    return { error: null };
  } catch (err) {
    return { error: toPublicMessage(err) };
  }
}
