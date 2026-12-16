import 'server-only';
import { findAccessibleProjects, findOrgRole } from '@/db/system';
import { resolveApiTokenIdentity } from '@/db/api-token';
import { hashTokenSecret } from '@/domain/mcp/token-secret';
import { type TenantContext } from '@/types/domain';
import { MEDIA_PUBLISH_SCOPE } from './publish-scope';

/**
 * Authenticate a Screening Room publish, from a render box rather than a browser.
 *
 * This mirrors `authenticateMcp` deliberately, because the hard-won properties there apply here unchanged:
 * resolution happens inside the fixed `app.resolve_api_token` definer (present, unrevoked, unexpired only), and
 * the minting member's project access is RE-CHECKED afterwards — so removing a person from the workspace inerts
 * their tokens without anyone having to remember to revoke them.
 *
 * Two checks are added on top:
 *   * the token must carry MEDIA_PUBLISH_SCOPE — an MCP token cannot publish by virtue of existing; and
 *   * the project key IN THE URL must be the token's own project. Without it a token minted for one workspace
 *     could push a cut onto another workspace's shelf, since the upload path takes its prefix from the context
 *     rather than the URL and would otherwise write wherever the context pointed.
 *
 * Returns null for every failure. The caller answers 401 without distinguishing which check failed, so a holder
 * cannot probe for other workspaces' keys.
 */
export interface AuthenticatedMediaPublish {
  readonly ctx: TenantContext;
  readonly tokenId: string;
}

export async function authenticateMediaPublish(
  bearerSecret: string,
  projectKey: string,
): Promise<AuthenticatedMediaPublish | null> {
  const identity = await resolveApiTokenIdentity(hashTokenSecret(bearerSecret));
  if (identity == null) return null;
  if (!identity.scopes.includes(MEDIA_PUBLISH_SCOPE)) return null;

  const accessible = await findAccessibleProjects(identity.createdBy);
  const project = accessible.find((p) => p.projectId === identity.projectId && p.orgId === identity.orgId);
  if (project == null) return null;
  // The URL must name the token's OWN workspace.
  if (project.key !== projectKey) return null;

  const orgRole = await findOrgRole(identity.createdBy, identity.orgId);
  if (orgRole == null) return null;

  return {
    tokenId: identity.tokenId,
    ctx: {
      userId: identity.createdBy,
      orgId: identity.orgId,
      projectId: identity.projectId,
      orgRole,
      projectRole: project.projectRole,
    },
  };
}
