import { z } from 'zod';
import { AppError, RateLimitedError, toPublicMessage } from '@/lib/errors';
import { log } from '@/lib/log';
import { requireUser, requireTenant, listMyProjectsWithOrgRoles } from '@/domain/auth/guard';
import { getDb } from '@/db/client';
import { consumeRateLimit } from '@/domain/usage/rate-limit';
import { serverEnv } from '@/lib/env.server';
import { buildPulse, pulseContext } from '@/domain/opschat/pulse';
import { heartbeatJson } from './heartbeat';
import { getPromptAttachment } from '@/domain/opschat/attachments';
import { ATTACHMENT_LIMITS } from '@/domain/opschat/attachment-limits';
import { getObjectStore } from '@/domain/documents/object-store';
import { type TurnDocument, type TurnImage } from '@/types/provider';
import {
  runCouncil,
  CouncilUnavailableError,
  COUNCIL_HEARTBEAT_MS,
  COUNCIL_MAX_QUESTION_CHARS,
  COUNCIL_MAX_ANSWER_CHARS,
  type CouncilResult,
} from '@/domain/opschat/council';

/**
 * POST — Ops Chat COUNCIL review (owner-triggered). REVIEW ONLY.
 *
 * This endpoint sends an already-produced primary answer to several independent
 * reviewer models and returns a compact synthesis for the owner to weigh. It is
 * NOT on the default answer path (/api/ops-chat remains the primary answer) and
 * NEVER runs automatically — the UI calls it only when the owner taps "Ask
 * Council".
 *
 * SAFETY (preserves every v2 guarantee):
 *   - Auth before any work: authenticated owner with project access, same as the
 *     primary answer path. Failures are proper status codes, never a partial run.
 *   - Context is RE-RESOLVED SERVER-SIDE (`buildPulse`) from the signed-in
 *     owner's own workspaces — arbitrary client-supplied workspace data is never
 *     trusted. An optional `projectKey` focus is validated through
 *     `requireTenant` (membership-gated; a cross-tenant key is rejected 403).
 *   - Council writes NOTHING and imports no mutation/DB-write helpers (enforced
 *     by the read-only guard test). Any action the owner then decides to take
 *     still goes through the unchanged propose → /api/ops-chat/confirm boundary.
 *
 * COST: Council is several model calls. The same owner-scoped per-user rate limit
 * used by the primary path bounds request rate here (its own scope key); the
 * reviewer count, per-reviewer output tokens, per-call timeout and overall
 * Council deadline are capped in the domain layer. No retries.
 */

const Body = z.object({
  message: z.string().trim().min(1).max(COUNCIL_MAX_QUESTION_CHARS),
  answer: z.string().trim().min(1).max(COUNCIL_MAX_ANSWER_CHARS),
  projectKey: z.string().trim().min(1).max(200).optional(),
  attachmentIds: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
});

const COUNCIL_IMAGE_TYPES = new Set<string>(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

async function loadCouncilAttachments(
  userId: string,
  attachmentIds: readonly string[] | undefined,
): Promise<{ images: TurnImage[]; documents: TurnDocument[] }> {
  if (!attachmentIds?.length) return { images: [], documents: [] };
  const rows = await getDb().transaction(async (tx) => {
    const found = [];
    for (const id of attachmentIds) {
      const row = await getPromptAttachment(tx, userId, id);
      if (row) found.push(row);
    }
    return found;
  });
  const readyImages = rows.filter((a) => a.kind === 'image' && a.status === 'ready' && COUNCIL_IMAGE_TYPES.has(a.mimeType));
  const readyPdfs = rows.filter(
    (a) =>
      a.kind === 'pdf' &&
      a.status === 'ready' &&
      a.mimeType === 'application/pdf' &&
      (a.meta.pages ?? 0) <= ATTACHMENT_LIMITS.maxVisualPdfPages,
  );
  if (readyImages.length === 0 && readyPdfs.length === 0) return { images: [], documents: [] };

  const store = await getObjectStore();
  const images: TurnImage[] = [];
  for (const a of readyImages) {
    try {
      const bytes = await store.get(a.objectKey);
      images.push({ mediaType: a.mimeType as TurnImage['mediaType'], dataBase64: bytes.toString('base64') });
    } catch (err) {
      log.warn('ops-chat council attachment image unavailable', { attachmentId: a.id, err });
    }
  }

  const documents: TurnDocument[] = [];
  let totalPdfBytes = 0;
  for (const a of readyPdfs) {
    try {
      const bytes = await store.get(a.objectKey);
      if (totalPdfBytes + bytes.byteLength > ATTACHMENT_LIMITS.maxVisualPdfTotalBytes) {
        log.warn('ops-chat council visual pdf skipped (turn byte cap)', { attachmentId: a.id, bytes: bytes.byteLength });
        continue;
      }
      totalPdfBytes += bytes.byteLength;
      documents.push({
        filename: a.filename,
        mediaType: 'application/pdf',
        dataBase64: bytes.toString('base64'),
      });
    } catch (err) {
      log.warn('ops-chat council attachment pdf unavailable', { attachmentId: a.id, err });
    }
  }
  return { images, documents };
}

export async function POST(req: Request): Promise<Response> {
  // Auth resolves first so failures are clean status codes.
  let auth: Awaited<ReturnType<typeof listMyProjectsWithOrgRoles>>;
  try {
    await requireUser();
    auth = await listMyProjectsWithOrgRoles();
  } catch (err) {
    return Response.json(
      { error: toPublicMessage(err) },
      { status: err instanceof AppError && err.code === 'unauthenticated' ? 401 : 403 },
    );
  }

  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await req.json());
  } catch {
    return Response.json({ error: 'Invalid request.' }, { status: 400 });
  }

  // Optional focus scope: re-resolve server-side through the membership gate.
  // A key the owner does not belong to is rejected here (cross-tenant guard),
  // and we never trust client-supplied workspace data beyond the opaque key.
  let focusWorkspace: string | undefined;
  if (body.projectKey) {
    try {
      await requireTenant(body.projectKey);
    } catch (err) {
      return Response.json(
        { error: toPublicMessage(err) },
        { status: err instanceof AppError && err.code === 'unauthenticated' ? 401 : 403 },
      );
    }
    focusWorkspace = auth.projects.find((p) => p.key === body.projectKey)?.name ?? body.projectKey;
  }

  // Provider-spend gate: Council makes several paid calls, so bound it with the
  // existing per-user rate limiter BEFORE any provider work. Fail-closed.
  try {
    await getDb().transaction((tx) =>
      consumeRateLimit(tx, `ops-chat-council:user:${auth.user.id}`, serverEnv().RATE_LIMIT_RUNS_PER_MINUTE),
    );
  } catch (err) {
    if (err instanceof RateLimitedError) {
      return Response.json({ error: toPublicMessage(err) }, { status: 429 });
    }
    log.error('ops-chat council rate-limit check failed', { err });
    return Response.json({ error: 'Something went wrong.' }, { status: 500 });
  }

  // Re-resolve the authorized read-only context server-side (owner's own
  // workspaces only — never client-supplied).
  let context: string;
  try {
    context = pulseContext(await buildPulse());
  } catch (err) {
    if (!(err instanceof AppError)) log.error('ops-chat council pulse build failed', { err });
    return Response.json({ error: toPublicMessage(err) }, { status: 500 });
  }

  // The Council runs on reasoning models and can take well over a minute. Every check that can fail cleanly has
  // already returned a proper status code above; from here the response is a 200 JSON body that is preceded by
  // whitespace heartbeats (valid JSON — leading whitespace is ignored by any parser) so no proxy closes a quiet
  // connection. The body is the Council result, or { error } with the same safe message the 503/500 used to carry.
  const { images, documents } = await loadCouncilAttachments(auth.user.id, body.attachmentIds);

  const run = (): Promise<CouncilResult> =>
    runCouncil({
      question: body.message,
      primaryAnswer: body.answer,
      context,
      focusWorkspace,
      ...(images.length ? { images } : {}),
      ...(documents.length ? { documents } : {}),
      signal: req.signal,
    });
  return heartbeatJson(run, COUNCIL_HEARTBEAT_MS, (err) => {
    if (err instanceof CouncilUnavailableError) return { error: err.message };
    log.error('ops-chat council failed', { err });
    return { error: 'Something went wrong.' };
  });
}
