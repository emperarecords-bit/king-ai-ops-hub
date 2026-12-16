import { type NextRequest, NextResponse } from 'next/server';
import { withTenant } from '@/db/tenant';
import { writeAudit } from '@/domain/audit/audit';
import { getObjectStore } from '@/domain/documents/object-store';
import { maxMediaBytes, putWorkspaceMedia } from '@/domain/media/media';
import { authenticateMediaPublish } from '@/domain/media/publish-auth';
import { parseBearer } from '@/domain/mcp/token-secret';
import { AppError, toPublicMessage } from '@/lib/errors';
import { log } from '@/lib/log';

/**
 * Screening Room PUBLISH: the machine path onto the shelf.
 *
 * The sibling route in ../route.ts is the owner uploading through a signed-in browser. It cannot serve a render
 * box: KINEMA renders on the owner's own hardware in the evenings and finishes cuts no browser session is
 * watching, so finished work piled up on a local drive while the shelf stayed empty.
 *
 * Authentication is a project-scoped bearer token (`Authorization: Bearer kmcp_...`) carrying the
 * `media:publish` scope. There is no cookie path here, exactly as in the MCP transport, so a browser context
 * cannot drive this route and a stolen session cannot either.
 *
 * What this route deliberately does NOT do:
 *   * it does not widen what may be stored — name, extension and size go through the same `putWorkspaceMedia`
 *     the browser upload uses, so the supported-type list and the size ceiling are enforced in one place;
 *   * it does not reach AI run context. Media is for human eyes; publishing one does not make it readable by
 *     any agent, which is the standing separation between the Screening Room and Documents.
 *
 * Every publish is audited as `media.published` (distinct from the browser's `media.uploaded`) with the token
 * id, so the shelf always says which credential put a file there.
 */
export const runtime = 'nodejs';

function unauthorized(): NextResponse {
  return NextResponse.json(
    { error: 'Unauthorized.' },
    { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
  );
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ projectKey: string }> },
): Promise<Response> {
  const { projectKey } = await params;

  const secret = parseBearer(req.headers.get('authorization'));
  if (secret == null) return unauthorized();

  let auth;
  try {
    auth = await authenticateMediaPublish(secret, projectKey);
  } catch (err) {
    log.error('media publish authentication failed', { error: err instanceof Error ? err.name : 'unknown' });
    return NextResponse.json({ error: 'Internal error.' }, { status: 500 });
  }
  if (auth == null) return unauthorized();

  try {
    const form = await req.formData();
    const file = form.get('file');
    if (!(file instanceof File) || file.size === 0) {
      return NextResponse.json({ error: 'Attach a file as the "file" field.' }, { status: 400 });
    }
    // Checked before the body is buffered, so an oversized cut is refused without reading it into memory.
    if (file.size > maxMediaBytes()) {
      return NextResponse.json(
        { error: `File too large (max ${Math.floor(maxMediaBytes() / 1_000_000)} MB).` },
        { status: 413 },
      );
    }
    const store = await getObjectStore();
    const bytes = Buffer.from(await file.arrayBuffer());
    const saved = await putWorkspaceMedia(store, auth.ctx, file.name, bytes);
    await withTenant(auth.ctx, (tx) =>
      writeAudit(tx, auth.ctx, {
        action: 'media.published',
        entityType: 'media',
        entityId: null,
        detail: { name: saved.name, sizeBytes: bytes.length, tokenId: auth.tokenId },
      }),
    );
    return NextResponse.json({ ok: true, name: saved.name, sizeBytes: bytes.length });
  } catch (err) {
    if (!(err instanceof AppError)) log.error('media publish failed', { err });
    return NextResponse.json({ error: toPublicMessage(err) }, { status: 400 });
  }
}
