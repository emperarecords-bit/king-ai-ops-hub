import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fixtureKey } from '@tests/support/fixture-key';
import { assertDisposableDbForVerification } from '@tests/support/require-disposable-db';
import { type TenantContext } from '@/types/domain';
import type * as Guard from '@/domain/auth/guard';
import { getSetupDb } from '@/db/client';
import {
  agents,
  memberships,
  objectives,
  organizations,
  profiles,
  projectMembers,
  projects,
  spendLimits,
  taskSchedules,
} from '@/db/schema';
import { withTenant } from '@/db/tenant';
import { createObjective } from '@/domain/objectives/objectives';
import { listSchedules, listUnassignedSchedules } from '@/domain/standing/standing';

/**
 * ORPHANED STANDING WORK.
 *
 * `task_schedules.objective_id` is nullable and declared `onDelete: 'set null'`, so deleting an objective
 * leaves its schedules behind, still ticking on the worker's clock. Every schedule surface, however, is
 * reached through /objectives/<id> and `listSchedules` filters by objectiveId — so an orphan was listed
 * nowhere and could not be paused, repointed, or have a reviewer pinned.
 *
 * That is not hypothetical: it is how the Empera International "State of the Company report" shipped an
 * UNREVIEWED DRAFT every day for ~4 weeks (`review_enabled_without_reviewer`, forced=true) with no control
 * anywhere in the app able to correct it.
 */

process.env.DATABASE_URL =
  process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? 'postgresql://king:king@localhost:5433/king_ai_hub';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? 'test-openai-key';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY ?? 'test-anthropic-key';
process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY ?? Buffer.alloc(32).toString('base64');

assertDisposableDbForVerification('unassigned-standing-work.test');

const H = vi.hoisted(() => ({ ctx: null as TenantContext | null }));
vi.mock('@/domain/auth/guard', async (importActual) => {
  const actual = await importActual<typeof Guard>();
  return { ...actual, requireTenant: vi.fn(async () => H.ctx as TenantContext) };
});
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

const { submitSchedule, editUnassignedSchedule, toggleUnassignedSchedule } = await import(
  '@/app/p/[projectKey]/objectives/actions'
);

let available = false;
try {
  await getSetupDb().select({ one: profiles.id }).from(profiles).limit(1);
  available = true;
} catch (err) {
  console.warn(`[unassigned-standing-work.test] SKIPPING — db not reachable: ${err instanceof Error ? err.message : err}`);
}

const db = getSetupDb();
let orgId = '';
let userId = '';
const KEY = 'W';

interface Seeded {
  ctx: TenantContext;
  objectiveId: string;
  primary: string;
  reviewer: string;
}

async function freshWorkspace(): Promise<Seeded> {
  const pid = (
    await db.insert(projects).values({ orgId, key: fixtureKey('unassgn'), name: 'W' }).returning({ id: projects.id })
  )[0]!.id;
  await db.insert(projectMembers).values({ orgId, projectId: pid, userId, role: 'admin' });
  await db.insert(spendLimits).values({ orgId, projectId: pid, monthlyLimitMicros: 100_000_000n });
  const ctx: TenantContext = { userId, orgId, projectId: pid, orgRole: 'owner', projectRole: 'admin' };
  const mk = async (name: string, role: 'primary' | 'reviewer', provider: 'openai' | 'anthropic') =>
    (
      await db
        .insert(agents)
        .values({ orgId, projectId: pid, name, role, provider, model: 'gpt-x', systemPrompt: 'x', enabled: true })
        .returning({ id: agents.id })
    )[0]!.id;
  const primary = await mk('Standing Primary', 'primary', 'openai');
  const reviewer = await mk('Standing Reviewer', 'reviewer', 'anthropic');
  const objectiveId = await withTenant(ctx, (tx) => createObjective(tx, ctx, { title: 'Standing objective' }));
  return { ctx, objectiveId, primary, reviewer };
}

async function run<T>(ctx: TenantContext, fn: () => Promise<T>): Promise<T> {
  H.ctx = ctx;
  return fn();
}

function createForm(w: Seeded, over: Partial<Record<string, string>> = {}): FormData {
  const fd = new FormData();
  fd.set('projectKey', KEY);
  fd.set('objectiveId', w.objectiveId);
  fd.set('title', over.title ?? 'Daily report');
  fd.set('input', over.input ?? 'Report on the day.');
  fd.set('assigneeAgentId', over.assigneeAgentId ?? w.primary);
  fd.set('cadence', over.cadence ?? 'daily');
  fd.set('atHour', over.atHour ?? '10');
  // Review deliberately OFF — this is the shape that produces permanent unreviewed drafts.
  return fd;
}

/** A schedule created under an objective, then orphaned by deleting that objective. */
async function orphanedSchedule(w: Seeded): Promise<string> {
  const res = await run(w.ctx, () => submitSchedule({ error: null }, createForm(w)));
  expect(res.error).toBeNull();
  const created = (await withTenant(w.ctx, (tx) => listSchedules(tx, w.ctx, w.objectiveId)))[0]!;
  await db.delete(objectives).where(eq(objectives.id, w.objectiveId));
  return created.id;
}

const row = async (id: string) => (await db.select().from(taskSchedules).where(eq(taskSchedules.id, id)))[0]!;

function editForm(w: Seeded, scheduleId: string, over: Partial<Record<string, string>> = {}): FormData {
  const fd = new FormData();
  fd.set('projectKey', KEY);
  fd.set('scheduleId', scheduleId);
  fd.set('title', over.title ?? 'Daily report');
  fd.set('input', over.input ?? 'Report on the day.');
  fd.set('assigneeAgentId', over.assigneeAgentId ?? w.primary);
  fd.set('cadence', over.cadence ?? 'daily');
  fd.set('atHour', over.atHour ?? '10');
  fd.set('modelTier', over.modelTier ?? 'standard');
  fd.set('flagshipCategory', over.flagshipCategory ?? '');
  if (over.reviewEnabled === 'on') {
    fd.set('reviewEnabled', 'on');
    fd.set('reviewerAgentId', over.reviewerAgentId ?? w.reviewer);
  }
  return fd;
}

beforeAll(async () => {
  if (!available) return;
  userId = randomUUID();
  await db.insert(profiles).values({ id: userId, email: `unassgn-${randomUUID().slice(0, 8)}@t.local`, displayName: 'A' });
  orgId = (
    await db.insert(organizations).values({ name: 'O', slug: `unassgn-${randomUUID().slice(0, 8)}` }).returning({ id: organizations.id })
  )[0]!.id;
  await db.insert(memberships).values({ orgId, userId, role: 'owner' });
});
afterAll(async () => {
  if (available) await getSetupDb().update(projects).set({ archived: true }).where(eq(projects.orgId, orgId));
});

describe.skipIf(!available)('standing work with no objective', () => {
  it('survives its objective and is listed ONLY by listUnassignedSchedules', async () => {
    const w = await freshWorkspace();
    const id = await orphanedSchedule(w);

    // Still present, still scheduled — deleting the objective did not stop the clock.
    const stillThere = await row(id);
    expect(stillThere.objectiveId).toBeNull();
    expect(stillThere.enabled).toBe(true);

    // The objective-scoped reader cannot see it; the workspace reader can. This is the whole bug.
    const byObjective = await withTenant(w.ctx, (tx) => listSchedules(tx, w.ctx, w.objectiveId));
    expect(byObjective).toEqual([]);
    const unassigned = await withTenant(w.ctx, (tx) => listUnassignedSchedules(tx, w.ctx));
    expect(unassigned.map((s) => s.id)).toEqual([id]);
    // It must carry everything an edit needs to round-trip, or saving would reset routing silently.
    expect(unassigned[0]!.reviewEnabled).toBe(false);
    expect(unassigned[0]!.assignedPrimaryAgentId).toBe(w.primary);
    expect(unassigned[0]!.modelTier).toBe('standard');
  });

  it('an admin can pin a reviewer on an orphan, turning drafts into reviewed results', async () => {
    const w = await freshWorkspace();
    const id = await orphanedSchedule(w);
    expect((await row(id)).reviewEnabled).toBe(false);

    const res = await run(w.ctx, () =>
      editUnassignedSchedule({ error: null }, editForm(w, id, { reviewEnabled: 'on' })),
    );
    expect(res.error).toBeNull();

    const after = await row(id);
    expect(after.reviewEnabled).toBe(true);
    expect(after.assignedReviewerAgentId).toBe(w.reviewer);
    // Still objective-less: the repair surface never adopts a schedule into an objective.
    expect(after.objectiveId).toBeNull();
  });

  it('an admin can pause an orphan', async () => {
    const w = await freshWorkspace();
    const id = await orphanedSchedule(w);
    const fd = new FormData();
    fd.set('projectKey', KEY);
    fd.set('scheduleId', id);
    fd.set('enabled', 'false');

    const res = await run(w.ctx, () => toggleUnassignedSchedule({ error: null }, fd));
    expect(res.error).toBeNull();
    expect((await row(id)).enabled).toBe(false);
  });

  it('refuses a non-admin and leaves the row untouched', async () => {
    const w = await freshWorkspace();
    const id = await orphanedSchedule(w);
    const before = await row(id);

    const res = await run({ ...w.ctx, projectRole: 'member' }, () =>
      editUnassignedSchedule({ error: null }, editForm(w, id, { reviewEnabled: 'on' })),
    );
    expect(res.error).toMatch(/admin/i);

    const after = await row(id);
    expect(after.reviewEnabled).toBe(before.reviewEnabled);
    expect(after.assignedReviewerAgentId).toBeNull();
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it('refuses to touch a schedule that still belongs to an objective, so it cannot detach it', async () => {
    const w = await freshWorkspace();
    // NOT orphaned: created and left attached.
    const create = await run(w.ctx, () => submitSchedule({ error: null }, createForm(w)));
    expect(create.error).toBeNull();
    const attached = (await withTenant(w.ctx, (tx) => listSchedules(tx, w.ctx, w.objectiveId)))[0]!;

    const res = await run(w.ctx, () =>
      editUnassignedSchedule({ error: null }, editForm(w, attached.id, { reviewEnabled: 'on' })),
    );
    expect(res.error).toMatch(/belongs to an objective/i);

    // The objective link survives — the action must not orphan what it exists to repair.
    const after = await row(attached.id);
    expect(after.objectiveId).toBe(w.objectiveId);
    expect(after.reviewEnabled).toBe(false);
  });
});
