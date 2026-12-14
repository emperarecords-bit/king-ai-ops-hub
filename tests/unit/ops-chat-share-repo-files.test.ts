import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ContentNs from '@/domain/github/content';

/**
 * Ops Chat — SHARING repository files with the AI employees.
 *
 * Evidence (owner's Ops Chat transcript, 2026-12): asked to have an employee read the AccurateBids source, Ops Chat
 * said agent capabilities were "outside what I can configure" and three test dispatches were spent on work the
 * employee could not actually see. That was false. The pipeline already existed end to end — import → approve →
 * loadApprovedContextForRun, consumed by every run at runner.ts:275, and the Repository page shares a file in one
 * click — it simply had no Ops Chat tool (grep for importRepoFileAsPendingContext in tools.ts returned 0).
 *
 * These tests pin the tool surface: real paths from a real linked repo, the owner's confirm card as the only way
 * anything is shared, and the refusals that keep a share from being a silent no-op — above all the per-run budget,
 * which loadApprovedContextForRun spends OLDEST-FIRST, so an overflowing share reaches no run at all.
 */

const h = vi.hoisted(() => ({
  withTenant: vi.fn(),
  listRepoLinks: vi.fn(),
  listContextItems: vi.fn(),
  approvedContextBudget: vi.fn(),
  listTree: vi.fn(),
  readBlob: vi.fn(),
}));

vi.mock('@/db/tenant', () => ({ withTenant: h.withTenant, withUser: vi.fn() }));
vi.mock('@/domain/agents/agents', () => ({ listAgents: vi.fn() }));
vi.mock('@/domain/github/links', () => ({ listRepoLinks: h.listRepoLinks }));
vi.mock('@/domain/github/client', () => ({ getGitHubClient: () => ({ listTree: h.listTree, readBlob: h.readBlob }) }));
// repoContextTitle stays REAL: it builds the title that marks a file as already shared, so a mock would make the
// already-shared check pass vacuously.
vi.mock('@/domain/github/content', async (orig) => ({
  ...(await orig<typeof ContentNs>()),
  listContextItems: h.listContextItems,
  approvedContextBudget: h.approvedContextBudget,
}));

import { createOpsChatToolset, MAX_SHARE_REPO_FILES, type OpsChatProposal } from '@/domain/opschat/tools';
import { repoContextTitle } from '@/domain/github/content';

type Share = Extract<OpsChatProposal, { kind: 'share_repo_files' }>;

const REPO = 'emperarecords-bit/accuratebids';
const BRANCH = 'main';
const link = { id: 'l1', installationId: 153529449, repoFullName: REPO, defaultBranch: BRANCH, linkedBy: 'u1', createdAt: new Date() };

const PROJECTS = [
  { projectId: 'p-ab', orgId: 'o1', key: 'accuratebids-com', name: 'AccurateBids.com', description: '', projectRole: 'admin' as const },
  { projectId: 'p-mb', orgId: 'o1', key: 'member-ws', name: 'Member WS', description: '', projectRole: 'member' as const },
];
const AUTH = { userId: 'u1', projects: PROJECTS, orgRoles: new Map([['o1', 'owner' as const]]) };

const budget = (items = 0, chars = 0) => ({
  items,
  chars,
  maxItems: 20,
  maxChars: 120_000,
  remainingItems: Math.max(0, 20 - items),
  remainingChars: Math.max(0, 120_000 - chars),
});

const tree = (...paths: string[]) => paths.map((path) => ({ path, type: 'blob' as const }));

beforeEach(() => {
  vi.clearAllMocks();
  h.withTenant.mockImplementation(async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}));
  h.listRepoLinks.mockResolvedValue([link]);
  h.listContextItems.mockResolvedValue([]);
  h.approvedContextBudget.mockResolvedValue(budget());
  h.listTree.mockResolvedValue(tree('client/src/lib/pricing.js', 'client/src/pages/QuoteEditor.jsx', 'README.md'));
});

const toolset = () => createOpsChatToolset(AUTH);
const run = async (ts: ReturnType<typeof toolset>, name: string, input: Record<string, unknown>) =>
  JSON.parse(await ts.runTool({ name, input })) as Record<string, unknown>;

describe('sharing repository files with the AI employees', () => {
  it('browses the linked repo: real paths, what is already shared, and the remaining run budget', async () => {
    h.listContextItems.mockResolvedValue([{ id: 'c1', title: repoContextTitle(REPO, BRANCH, 'README.md'), status: 'approved', bytes: 10, createdAt: new Date() }]);
    h.approvedContextBudget.mockResolvedValue(budget(1, 10));

    const r = await run(toolset(), 'list_repo_files', { project: 'accuratebids-com' });
    expect(r).toMatchObject({ repo: REPO, ref: BRANCH, matched: 3, shown: 3 });
    expect(r.budget).toMatchObject({ items: 1, maxItems: 20, remainingItems: 19 });
    const files = r.files as { path: string; shared: boolean }[];
    expect(files.find((f) => f.path === 'README.md')!.shared).toBe(true);
    expect(files.find((f) => f.path === 'client/src/lib/pricing.js')!.shared).toBe(false);
    expect(h.readBlob).not.toHaveBeenCalled(); // browsing reads no file contents
  });

  it('path_prefix narrows the listing to one folder', async () => {
    const r = await run(toolset(), 'list_repo_files', { project: 'accuratebids-com', path_prefix: 'client/src/pages' });
    expect(r).toMatchObject({ matched: 1, shown: 1 });
    expect((r.files as { path: string }[])[0]!.path).toBe('client/src/pages/QuoteEditor.jsx');
  });

  it('prepares a share card for the owner and shares NOTHING by itself', async () => {
    const ts = toolset();
    const r = await run(ts, 'propose_share_repo_files', {
      project: 'accuratebids-com',
      paths: ['client/src/lib/pricing.js', 'client/src/pages/QuoteEditor.jsx'],
      reason: 'so the employee can read the real quote editor',
    });
    expect(r).toMatchObject({ prepared: true, files: 2 });

    const card = ts.getProposals()[0] as Share;
    expect(card).toMatchObject({
      kind: 'share_repo_files',
      projectKey: 'accuratebids-com',
      repoFullName: REPO,
      ref: BRANCH,
      reason: 'so the employee can read the real quote editor',
    });
    expect(card.paths).toEqual(['client/src/lib/pricing.js', 'client/src/pages/QuoteEditor.jsx']);
    // The tool only proposes: no blob is read and nothing is written until the owner confirms.
    expect(h.readBlob).not.toHaveBeenCalled();
  });

  it('drops files that are already shared, and prepares no card when every one of them is', async () => {
    h.listContextItems.mockResolvedValue([
      { id: 'c1', title: repoContextTitle(REPO, BRANCH, 'README.md'), status: 'approved', bytes: 10, createdAt: new Date() },
    ]);
    const ts = toolset();
    const partial = await run(ts, 'propose_share_repo_files', { project: 'accuratebids-com', paths: ['README.md', 'client/src/lib/pricing.js'] });
    expect(partial).toMatchObject({ prepared: true, files: 1, skipped_already_shared: 1 });
    expect((ts.getProposals()[0] as Share).paths).toEqual(['client/src/lib/pricing.js']);

    const ts2 = toolset();
    const all = await run(ts2, 'propose_share_repo_files', { project: 'accuratebids-com', paths: ['README.md'] });
    expect(all).toMatchObject({ already_shared: true });
    expect(ts2.getProposals()).toHaveLength(0);
  });

  it('refuses when the per-run budget is already full, instead of preparing a share no run would read', async () => {
    h.approvedContextBudget.mockResolvedValue(budget(20, 100_000));
    const ts = toolset();
    const r = await run(ts, 'propose_share_repo_files', { project: 'accuratebids-com', paths: ['client/src/lib/pricing.js'] });
    expect(String(r.error)).toContain('20 of 20');
    expect(String(r.error)).toContain('Archive');
    expect(ts.getProposals()).toHaveLength(0);
  });

  it('says precisely why no repo could be chosen: none linked, several linked, or a name that is not linked', async () => {
    h.listRepoLinks.mockResolvedValue([]);
    expect(String((await run(toolset(), 'list_repo_files', { project: 'accuratebids-com' })).error)).toContain('No repository is linked');
    expect(String((await run(toolset(), 'propose_share_repo_files', { project: 'accuratebids-com', paths: ['a.js'] })).error)).toContain('has to be linked to the workspace first');

    h.listRepoLinks.mockResolvedValue([link, { ...link, id: 'l2', repoFullName: 'emperarecords-bit/kodisnap' }]);
    const several = await run(toolset(), 'list_repo_files', { project: 'accuratebids-com' });
    expect(String(several.error)).toContain('say which one');
    expect(several.linked).toEqual([REPO, 'emperarecords-bit/kodisnap']);

    const wrong = await run(toolset(), 'list_repo_files', { project: 'accuratebids-com', repo: 'someone/else' });
    expect(String(wrong.error)).toContain('not linked to this workspace');
  });

  it('refuses bad input: traversal, backslashes, duplicates, too many files, none at all, and non-admins', async () => {
    const ts = toolset();
    const base = { project: 'accuratebids-com' };
    expect(String((await run(ts, 'propose_share_repo_files', { ...base, paths: ['../../etc/passwd'] })).error)).toContain('not a valid repo-relative path');
    expect(String((await run(ts, 'propose_share_repo_files', { ...base, paths: ['src\\win.js'] })).error)).toContain('not a valid repo-relative path');
    expect(String((await run(ts, 'propose_share_repo_files', { ...base, paths: ['a.js', 'a.js'] })).error)).toContain('listed twice');
    expect(String((await run(ts, 'propose_share_repo_files', { ...base, paths: [] })).error)).toContain('at least one');
    const many = Array.from({ length: MAX_SHARE_REPO_FILES + 1 }, (_, i) => `f${i}.js`);
    expect(String((await run(ts, 'propose_share_repo_files', { ...base, paths: many })).error)).toContain(`At most ${MAX_SHARE_REPO_FILES}`);
    expect(String((await run(ts, 'propose_share_repo_files', { project: 'member-ws', paths: ['a.js'] })).error)).toContain('admin');
    expect(ts.getProposals()).toHaveLength(0);
  });

  it('a leading slash is tolerated rather than rejected (the owner pastes paths from the repo page)', async () => {
    const ts = toolset();
    expect(await run(ts, 'propose_share_repo_files', { project: 'accuratebids-com', paths: ['/client/src/lib/pricing.js'] })).toMatchObject({ prepared: true });
    expect((ts.getProposals()[0] as Share).paths).toEqual(['client/src/lib/pricing.js']);
  });
});
