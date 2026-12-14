import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Ops Chat — WORKSPACE-SCOPED owner decisions.
 *
 * Evidence (owner's Ops Chat transcript, Cosmic Core, 2026-12): the owner stated a canon boundary for the whole
 * workspace ("this workspace is the Ivo & Seli series; the Elias/Rowan property is frozen"). Ops Chat answered that a
 * decision can only be attached to a task, so the canon could not be recorded until work existed — but the work was
 * exactly what the canon had to govern. The result was a circular failure: dispatch blind, two agents halt on the
 * identity conflict, record the decision on one task, the next task does not have it, record it again. The restriction
 * was never in the data layer (`decisions.task_id` is nullable, `scope` already allows 'workspace') — it was
 * `required: ['project','task',...]` in the tool schema.
 *
 * These tests pin BOTH halves, because fixing only the schema would record a decision that reaches no run at all:
 *   1. the tool accepts a decision with no task and prepares a workspace-scoped card;
 *   2. nothing touches the database on that path (no task lookup to fail);
 *   3. the card and its label tell the owner it is workspace-wide, not "on task".
 * The injection half — that an un-anchored workspace decision is actually GIVEN to runs — needs real rows and is
 * covered in tests/integration/opschat-owner-decisions.test.ts.
 */

const h = vi.hoisted(() => ({ withTenant: vi.fn(), listTasks: vi.fn() }));

vi.mock('@/db/tenant', () => ({ withTenant: h.withTenant, withUser: vi.fn() }));
vi.mock('@/domain/agents/agents', () => ({ listAgents: vi.fn() }));
vi.mock('@/domain/tasks/tasks', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listTasks: h.listTasks }));

import { createOpsChatToolset, OPS_CHAT_TOOLS, type OpsChatProposal } from '@/domain/opschat/tools';
import { cardLabelOf } from '@/domain/opschat/card-state';

type RecordDecision = Extract<OpsChatProposal, { kind: 'record_decision' }>;
type RecordBatch = Extract<OpsChatProposal, { kind: 'record_batch' }>;

const PROJECTS = [
  { projectId: 'p-cc', orgId: 'o1', key: 'cosmic-core', name: 'Cosmic Core', description: '', projectRole: 'admin' as const },
  { projectId: 'p-mb', orgId: 'o1', key: 'member-ws', name: 'Member WS', description: '', projectRole: 'member' as const },
];
const AUTH = { userId: 'u1', projects: PROJECTS, orgRoles: new Map([['o1', 'owner' as const]]) };

const CANON = 'This workspace is the Ivo & Seli series. The Elias/Rowan property is frozen and must never be mixed in.';

beforeEach(() => vi.clearAllMocks());

const toolset = () => createOpsChatToolset(AUTH);
const run = async (ts: ReturnType<typeof toolset>, name: string, input: Record<string, unknown>) =>
  JSON.parse(await ts.runTool({ name, input })) as Record<string, unknown>;

describe('workspace-scoped owner decisions', () => {
  it('propose_record_decision no longer REQUIRES a task (project, title and statement still required)', () => {
    const spec = OPS_CHAT_TOOLS.find((t) => t.name === 'propose_record_decision');
    expect(spec).toBeDefined();
    const required = (spec!.inputSchema as { required: string[] }).required;
    expect(required).not.toContain('task');
    expect(required).toEqual(expect.arrayContaining(['project', 'title', 'statement']));
    // `task` stays available — a job decision is still the narrow default.
    expect((spec!.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty('task');
  });

  it('records canon with NO task: a workspace-scoped card, and NOTHING reads the database', async () => {
    const ts = toolset();
    const r = await run(ts, 'propose_record_decision', { project: 'cosmic-core', title: 'Series canon boundary', statement: CANON });

    expect(r).toMatchObject({ prepared: true, scope: 'workspace' });
    expect(String(r.note)).toContain('WORKSPACE-WIDE');
    // The whole point: no task exists yet, so no task lookup may happen. withTenant/listTasks are the DB path.
    expect(h.withTenant).not.toHaveBeenCalled();
    expect(h.listTasks).not.toHaveBeenCalled();

    const card = ts.getProposals()[0] as RecordDecision;
    expect(card).toMatchObject({ kind: 'record_decision', projectKey: 'cosmic-core', taskId: null, taskTitle: null, statement: CANON });
  });

  it('the card label says workspace-wide rather than naming a task that does not exist', () => {
    expect(cardLabelOf('record_decision', { title: 'Series canon boundary', taskTitle: null })).toBe('record decision "Series canon boundary" workspace-wide');
    expect(cardLabelOf('record_decision', { title: 'Heat load', taskTitle: 'Server cabinet cooling' })).toBe('record decision "Heat load" on "Server cabinet cooling"');
  });

  it('propose_record_batch accepts decisions with no task (it used to refuse: "task is required")', async () => {
    const ts = toolset();
    const r = await run(ts, 'propose_record_batch', {
      project: 'cosmic-core',
      answers: [],
      decisions: [
        { title: 'Series canon boundary', statement: CANON },
        { title: 'Naming', statement: 'Episode files are named by arc, never by date.' },
      ],
    });

    expect(r).toMatchObject({ prepared: true });
    expect(String(r.note)).toContain('WORKSPACE-WIDE');
    expect(h.withTenant).not.toHaveBeenCalled();

    const card = ts.getProposals()[0] as RecordBatch;
    expect(card).toMatchObject({ kind: 'record_batch', taskId: null, taskTitle: null });
    expect(card.decisions).toHaveLength(2);
  });

  it('still refuses what it always refused: a missing statement, an over-long one, and a non-admin workspace', async () => {
    const ts = toolset();
    expect(await run(ts, 'propose_record_decision', { project: 'cosmic-core', title: 'No statement' })).toMatchObject({
      error: 'title and statement are both required.',
    });
    expect(await run(ts, 'propose_record_decision', { project: 'cosmic-core', title: 'Too long', statement: 'x'.repeat(2001) })).toMatchObject({
      error: expect.stringContaining('too long') as unknown as string,
    });
    expect(await run(ts, 'propose_record_decision', { project: 'member-ws', title: 'Not admin', statement: CANON })).toMatchObject({
      error: 'You must be an admin of that workspace to record decisions.',
    });
    expect(ts.getProposals()).toHaveLength(0); // nothing prepared by any refusal
  });
});
