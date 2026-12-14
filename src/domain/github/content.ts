import { and, asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { type ContextItemStatus, type TenantContext } from '@/types/domain';
import { ValidationError } from '@/lib/errors';
import { type DbTx } from '@/db/client';
import { projectContextItems } from '@/db/schema';
import { writeAudit } from '@/domain/audit/audit';
import { AUTHORITY, type ContextItemForPrompt } from '@/orchestration/prompts';

/**
 * Repository content ingestion (Phase 6). Repo files are an INJECTION SOURCE (ROADMAP Phase 6, SECURITY.md T2),
 * so they enter the platform through two existing gates, never around them:
 *
 *  1. APPROVAL — an imported file lands as a `project_context_items` row with `status='pending'`. A human
 *     approves it before it can ever be offered to a run ("file tree and blob fetch into project context,
 *     subject to approval").
 *  2. UNTRUSTED WRAPPING — at prompt time every context item passes through `wrapUntrusted`
 *     (src/orchestration/prompts.ts), which strips forged delimiter tags and encloses the content in
 *     `<untrusted-context>` markers the system prompt declares to be data, never instructions.
 *
 * Nothing here calls GitHub — the caller supplies content it already fetched (in this phase, only tests can,
 * since the client fails closed without owner credentials).
 */

const MAX_REPO_FILE_BYTES = 256 * 1024;

const importSchema = z.object({
  repoFullName: z
    .string()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/, 'repository must be canonical owner/repo'),
  /** Commit SHA or branch the blob was read at — recorded in the title for provenance. */
  ref: z.string().trim().min(1).max(100),
  path: z
    .string()
    .min(1)
    .max(300)
    .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '' || s === '.' || s === '..'), {
      message: 'path must be repo-relative with no traversal segments',
    }),
  content: z.string().refine((c) => Buffer.byteLength(c, 'utf8') <= MAX_REPO_FILE_BYTES, {
    message: `file exceeds the ${MAX_REPO_FILE_BYTES}-byte import limit`,
  }),
});

export type ImportRepoFileInput = z.input<typeof importSchema>;

/** The provenance-carrying title an imported repo file gets, e.g. `github:acme/app@abc123:src/index.ts`. */
export function repoContextTitle(repoFullName: string, ref: string, path: string): string {
  return `github:${repoFullName}@${ref}:${path}`;
}

/**
 * Import one already-fetched repo file as a PENDING context item. It is not visible to any run until a human
 * approves it. Returns the new context-item id.
 */
export async function importRepoFileAsPendingContext(
  tx: DbTx,
  ctx: TenantContext,
  input: ImportRepoFileInput,
): Promise<string> {
  const parsed = importSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues.map((i) => i.message));
  const { repoFullName, ref, path, content } = parsed.data;

  const inserted = await tx
    .insert(projectContextItems)
    .values({
      orgId: ctx.orgId,
      projectId: ctx.projectId,
      title: repoContextTitle(repoFullName, ref, path),
      content,
      status: 'pending', // the approval gate: never offered to a run until approved
      createdBy: ctx.userId,
    })
    .returning({ id: projectContextItems.id });
  const id = inserted[0]!.id;

  await writeAudit(tx, ctx, {
    action: 'github.file_imported',
    entityType: 'context_item',
    entityId: id,
    // Provenance only — never the file content (it is untrusted and may be large).
    detail: { repoFullName, ref, path, bytes: Buffer.byteLength(content, 'utf8'), status: 'pending' },
  });
  return id;
}

/**
 * Shape an (approved) repo file for prompt assembly. PROJECT_DOCUMENT authority: repo content is reference
 * material, never operational truth — and like every context item it is still untrusted-wrapped downstream.
 */
export function repoFileToContextItem(args: { repoFullName: string; ref: string; path: string; content: string }): ContextItemForPrompt {
  return {
    title: repoContextTitle(args.repoFullName, args.ref, args.path),
    content: args.content,
    authority: AUTHORITY.PROJECT_DOCUMENT,
    kind: 'GitHub repository file',
  };
}

// --- Repo browser (owner-directed 2026-08-16): list, approve, archive, and CONSUME context items. ---

export interface ContextItemSummary {
  id: string;
  title: string;
  status: ContextItemStatus;
  bytes: number;
  createdAt: Date;
}

/** Every imported item for the management surface, newest first. */
export async function listContextItems(tx: DbTx, ctx: TenantContext): Promise<ContextItemSummary[]> {
  const rows = await tx
    .select({
      id: projectContextItems.id,
      title: projectContextItems.title,
      status: projectContextItems.status,
      content: projectContextItems.content,
      createdAt: projectContextItems.createdAt,
    })
    .from(projectContextItems)
    .where(and(eq(projectContextItems.projectId, ctx.projectId), eq(projectContextItems.orgId, ctx.orgId)))
    .orderBy(desc(projectContextItems.createdAt));
  return rows.map((r) => ({ id: r.id, title: r.title, status: r.status, bytes: Buffer.byteLength(r.content, 'utf8'), createdAt: r.createdAt }));
}

function requireProjectAdmin(ctx: TenantContext): void {
  if (ctx.projectRole !== 'admin') {
    throw new ValidationError(['Only project admins can change context-item status.']);
  }
}

/** Approve a pending item (admin-only): from now on every run in this workspace can read it. */
export async function approveContextItem(tx: DbTx, ctx: TenantContext, id: string): Promise<void> {
  requireProjectAdmin(ctx);
  const updated = await tx
    .update(projectContextItems)
    .set({ status: 'approved', updatedAt: new Date() })
    .where(and(eq(projectContextItems.id, id), eq(projectContextItems.projectId, ctx.projectId), eq(projectContextItems.status, 'pending')))
    .returning({ id: projectContextItems.id, title: projectContextItems.title });
  if (updated.length === 0) throw new ValidationError(['Context item is not pending in this workspace.']);
  await writeAudit(tx, ctx, { action: 'context.approved', entityType: 'context_item', entityId: id, detail: { title: updated[0]!.title } });
}

/** Archive an item (admin-only): it stops being offered to runs, but the record remains. */
export async function archiveContextItem(tx: DbTx, ctx: TenantContext, id: string): Promise<void> {
  requireProjectAdmin(ctx);
  const updated = await tx
    .update(projectContextItems)
    .set({ status: 'archived', updatedAt: new Date() })
    .where(and(eq(projectContextItems.id, id), eq(projectContextItems.projectId, ctx.projectId)))
    .returning({ id: projectContextItems.id, title: projectContextItems.title });
  if (updated.length === 0) throw new ValidationError(['Context item was not found in this workspace.']);
  await writeAudit(tx, ctx, { action: 'context.archived', entityType: 'context_item', entityId: id, detail: { title: updated[0]!.title } });
}

/** Prompt-budget bounds for imported files: enough for real source files, never a runaway prompt. */
export const MAX_CONTEXT_ITEMS_PER_RUN = 20;
export const MAX_CONTEXT_ITEM_CHARS = 24_000;
export const MAX_CONTEXT_TOTAL_CHARS = 120_000;

/**
 * The consumption side (previously unwired): every APPROVED context item, shaped for prompt
 * assembly and bounded. Oldest-approved first so the set is stable as new files are added; each
 * item is truncated at MAX_CONTEXT_ITEM_CHARS with an explicit marker, and assembly stops before
 * MAX_CONTEXT_TOTAL_CHARS. Downstream, every item still passes through wrapUntrusted — repo
 * content is reference data, never instructions.
 */
export async function loadApprovedContextForRun(tx: DbTx, ctx: TenantContext): Promise<ContextItemForPrompt[]> {
  const rows = await tx
    .select({ title: projectContextItems.title, content: projectContextItems.content })
    .from(projectContextItems)
    .where(and(eq(projectContextItems.projectId, ctx.projectId), eq(projectContextItems.orgId, ctx.orgId), eq(projectContextItems.status, 'approved')))
    .orderBy(asc(projectContextItems.createdAt))
    .limit(MAX_CONTEXT_ITEMS_PER_RUN);

  const out: ContextItemForPrompt[] = [];
  let total = 0;
  for (const r of rows) {
    const truncated =
      r.content.length > MAX_CONTEXT_ITEM_CHARS
        ? `${r.content.slice(0, MAX_CONTEXT_ITEM_CHARS)}\n[... truncated at ${MAX_CONTEXT_ITEM_CHARS} characters - open the file in the Repository browser for the rest]`
        : r.content;
    if (total + truncated.length > MAX_CONTEXT_TOTAL_CHARS) break;
    total += truncated.length;
    out.push({ title: r.title, content: truncated, authority: AUTHORITY.PROJECT_DOCUMENT, kind: 'Imported repository file' });
  }
  return out;
}

// --- Ops Chat sharing (owner-directed 2026-12-14) -------------------------------------------------
// The consumption side above is wired into every run, and the Repository page can share a file in one
// click, but Ops Chat had no way to reach either — so the owner was told that reading repo source was
// "outside what I can configure" while the capability sat there. These two helpers back the governed
// share card; the approval gate is unchanged (approveContextItem is still admin-only in this module).

/**
 * How much of the per-run prompt budget the APPROVED items already take, measured exactly the way
 * loadApprovedContextForRun spends it: item count against MAX_CONTEXT_ITEMS_PER_RUN, and per-item
 * TRUNCATED length (MAX_CONTEXT_ITEM_CHARS) against MAX_CONTEXT_TOTAL_CHARS.
 *
 * This matters because that loader takes the OLDEST approved first and stops at the cap: once the
 * budget is full, a newly shared file is the one that silently reaches no run at all. Callers use
 * this to refuse up front and name what to archive, rather than reporting a share that does nothing.
 */
export interface ApprovedContextBudget {
  items: number;
  chars: number;
  maxItems: number;
  maxChars: number;
  remainingItems: number;
  remainingChars: number;
}

export async function approvedContextBudget(tx: DbTx, ctx: TenantContext): Promise<ApprovedContextBudget> {
  const rows = await tx
    .select({ content: projectContextItems.content })
    .from(projectContextItems)
    .where(and(eq(projectContextItems.projectId, ctx.projectId), eq(projectContextItems.orgId, ctx.orgId), eq(projectContextItems.status, 'approved')))
    .orderBy(asc(projectContextItems.createdAt));
  const items = rows.length;
  const chars = rows.reduce((n, r) => n + Math.min(r.content.length, MAX_CONTEXT_ITEM_CHARS), 0);
  return {
    items,
    chars,
    maxItems: MAX_CONTEXT_ITEMS_PER_RUN,
    maxChars: MAX_CONTEXT_TOTAL_CHARS,
    remainingItems: Math.max(0, MAX_CONTEXT_ITEMS_PER_RUN - items),
    remainingChars: Math.max(0, MAX_CONTEXT_TOTAL_CHARS - chars),
  };
}

export interface RepoFileToShare {
  repoFullName: string;
  ref: string;
  path: string;
  content: string;
}

/**
 * Import and approve several already-fetched repo files as ONE unit: every file is shared, or none is.
 * Admin-only (approveContextItem). Refuses when the files would not fit the per-run budget, because a
 * share that overflows is a share no run ever sees — the caller is told to archive something instead.
 *
 * The blobs are fetched by the caller BEFORE the transaction: N GitHub round-trips inside a DB
 * transaction would hold it open across the network for as long as GitHub takes.
 */
export async function shareRepoFiles(tx: DbTx, ctx: TenantContext, files: readonly RepoFileToShare[]): Promise<string[]> {
  requireProjectAdmin(ctx);
  if (files.length === 0) throw new ValidationError(['Name at least one file to share.']);

  const budget = await approvedContextBudget(tx, ctx);
  const addingChars = files.reduce((n, f) => n + Math.min(f.content.length, MAX_CONTEXT_ITEM_CHARS), 0);
  if (files.length > budget.remainingItems) {
    throw new ValidationError([
      `This workspace already shares ${budget.items} of ${budget.maxItems} files, so ${files.length} more would not reach any run. Archive a shared file first.`,
    ]);
  }
  if (addingChars > budget.remainingChars) {
    throw new ValidationError([
      `Those files need ${addingChars} characters but only ${budget.remainingChars} of the ${budget.maxChars}-character run budget is left, so they would not reach any run. Archive a shared file first, or share fewer.`,
    ]);
  }

  const ids: string[] = [];
  for (const f of files) {
    const id = await importRepoFileAsPendingContext(tx, ctx, f);
    await approveContextItem(tx, ctx, id);
    ids.push(id);
  }
  return ids;
}
