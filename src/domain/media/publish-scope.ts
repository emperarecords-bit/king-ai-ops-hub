/**
 * The one scope that lets a bearer token put a file on a workspace's Screening Room shelf.
 *
 * Deliberately its own module with NO imports: `src/domain/mcp/tokens.ts` admits this value when minting, and
 * must not pull the object store (or `server-only`) into the token path to do so.
 *
 * This is NOT an MCP tool name. `authenticateMcp` filters scopes through `isMcpToolName`, so a token holding
 * only this scope resolves to an EMPTY MCP tool set and can call nothing over the MCP transport — and a token
 * holding MCP tools cannot publish media unless this scope was granted too.
 */
export const MEDIA_PUBLISH_SCOPE = 'media:publish';

export function isMediaPublishScope(value: string): boolean {
  return value === MEDIA_PUBLISH_SCOPE;
}
