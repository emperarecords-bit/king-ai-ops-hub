import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@/orchestration/actions';
import { sha256Hex } from '@/lib/crypto';
import {
  AccurateBidsQuoteExecutor,
  accurateBidsReceiptAssignPayloadSchema,
  type AccurateBidsQuoteExecutorDeps,
} from '@/domain/execution/accuratebids-quote-executor';
import { renderApprovalContent } from '@/domain/opschat/approval-content';
import { type ExecutorAction } from '@/domain/execution/executor-contract';

vi.mock('@/db/tenant', () => ({ withTenant: vi.fn(), withUser: vi.fn() }));
vi.mock('@/domain/agents/agents', () => ({ listAgents: vi.fn() }));

import { summarizeAccurateBidsPayload, parseAccurateBidsOpsChatPayload } from '@/domain/opschat/accuratebids-action';

/**
 * Putting ONE waiting receipt on ONE job — the Hub half of hub-receipts' `assign` action.
 *
 * A receipt KodiSnap pushed that matched no job sits in AccurateBids' Unassigned Receipts tray
 * with job_id NULL. The owner says which job it belongs to and confirms a card.
 *
 * The risks worth testing are not transport. They are:
 *
 *   1. it must ask for `assign` and send ONLY the two ids — hub-receipts reads the amount,
 *      vendor and note off its own row, and the display-only label/amount on the payload must
 *      never be able to influence what is written;
 *   2. confirming this CHANGES A JOB'S PROFIT, so the amount the owner agreed to has to be on
 *      the card and in the summary — a card naming only a vendor is not a decision;
 *   3. a receipt that already carries a job must come back `blocked`, never retried into a move:
 *      re-pointing material cost changes the margin on two jobs at once;
 *   4. anything that might have written is `ambiguous` with reconciliation required, and the
 *      message has to tell the owner that re-running is safe — which is true here precisely
 *      BECAUSE of (3): a second attempt on a landed receipt is refused and names the job;
 *   5. the result reports the job AccurateBids read back, not the label the card was built from,
 *      and says so when the job is not an active one.
 *
 * It emails nothing by construction, so there is no idempotency key to test.
 */

const EXPENSE_ID = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c';
const JOB_ID = '7c6b5a49-3e2d-4c1b-9a8f-7e6d5c4b3a29';
const URL = 'https://example.supabase.co/functions/v1/hub-receipts';

const ASSIGN = {
  kind: 'accuratebids_receipt_assign',
  expense_id: EXPENSE_ID,
  job_id: JOB_ID,
  label: 'Home Depot 2026-12-16 — Receipt from Home Depot (2026-12-16) · marked "Oringer River Road" · via KodiSnap',
  job_label: '#JOB-1352 River Road',
  amount: 247.83,
};

function action(payload: Record<string, unknown>, mode: 'dry_run' | 'live' = 'live'): ExecutorAction {
  return {
    contractVersion: '1', actionType: 'external_http', payload, payloadSha256: sha256Hex(canonicalJson(payload)),
    riskClass: 'external_reversible', orgId: 'org', projectId: 'project', approvalId: 'approval', taskId: 'task',
    runId: null, correlationId: 'corr', idempotencyKey: '1234567890123456', mode,
    authorization: { actorId: 'actor', orgId: 'org', projectId: 'project', projectRole: 'admin', resolvedAt: '2026-12-16T12:00:00.000Z', source: 'trusted_server' },
    confirmation: { required: true, confirmedBy: 'actor', confirmedAt: '2026-12-16T11:59:00.000Z', expiresAt: '2026-12-16T12:05:00.000Z', payloadSha256: sha256Hex(canonicalJson(payload)) },
  };
}

function executor(
  responder: () => Response,
  overrides: Partial<AccurateBidsQuoteExecutorDeps> = {},
): { ex: AccurateBidsQuoteExecutor; calls: { url: string; body: string }[] } {
  const calls: { url: string; body: string }[] = [];
  const ex = new AccurateBidsQuoteExecutor({
    endpointUrl: 'https://example.supabase.co/functions/v1/hub-quote',
    receiptsUrl: URL,
    serviceToken: 'test-token',
    fetcher: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      return responder();
    }) as typeof fetch,
    ...overrides,
  });
  return { ex, calls };
}

const ok = (body: Record<string, unknown> = {}) => () =>
  new Response(
    JSON.stringify({ assigned: true, expense_id: EXPENSE_ID, job: { id: JOB_ID, label: '#JOB-1352 River Road', status: 'in_progress' }, amount: 247.83, ...body }),
    { status: 200 },
  );
const err = (status: number, error = 'nope') => () => new Response(JSON.stringify({ error }), { status });
const sentBody = (calls: { body: string }[]): Record<string, unknown> => JSON.parse(calls[0]!.body) as Record<string, unknown>;

// ── 1. The request ────────────────────────────────────────────────────────────────────────────

describe('accuratebids_receipt_assign — the request', () => {
  it('asks for assign, and sends ONLY the two ids', async () => {
    const { ex, calls } = executor(ok());
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).toBe('succeeded');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(URL);
    // The label and amount are what the OWNER confirmed, for the card. AccurateBids reads both
    // off its own row, so letting them travel would be a way for a display string to become data.
    expect(sentBody(calls)).toEqual({ action: 'assign', expense_id: EXPENSE_ID, job_id: JOB_ID });
  });

  it('goes to the receipts endpoint, never the quote endpoint', async () => {
    const { ex, calls } = executor(ok());
    await ex.execute(action(ASSIGN));
    expect(calls[0]!.url).toContain('hub-receipts');
  });

  it('blocks when the receipt tray is not configured, without calling anything', async () => {
    const { ex, calls } = executor(ok(), { receiptsUrl: undefined });
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).toBe('blocked');
    expect(r.message).toMatch(/not configured/i);
    expect(calls).toHaveLength(0);
  });

  it('a dry run writes nothing', async () => {
    const { ex, calls } = executor(ok());
    const r = await ex.execute(action(ASSIGN, 'dry_run'));
    expect(r.outcome).toBe('not_executed');
    expect(calls).toHaveLength(0);
  });
});

// ── 2. The payload ────────────────────────────────────────────────────────────────────────────

describe('accuratebids_receipt_assign — the payload', () => {
  it('requires both ids, as uuids', () => {
    for (const bad of [
      { kind: 'accuratebids_receipt_assign', expense_id: EXPENSE_ID },
      { kind: 'accuratebids_receipt_assign', job_id: JOB_ID },
      { kind: 'accuratebids_receipt_assign', expense_id: 'nope', job_id: JOB_ID },
      { kind: 'accuratebids_receipt_assign', expense_id: EXPENSE_ID, job_id: '1234' },
    ]) {
      expect(accurateBidsReceiptAssignPayloadSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('is strict, so an unknown field cannot ride along to the executor', () => {
    const r = accurateBidsReceiptAssignPayloadSchema.safeParse({ ...ASSIGN, amount_override: 1 });
    expect(r.success).toBe(false);
  });

  it('routes through the shared Ops Chat parser', () => {
    const p = parseAccurateBidsOpsChatPayload(ASSIGN);
    expect(p.kind).toBe('accuratebids_receipt_assign');
  });

  it('refuses a negative amount', () => {
    expect(accurateBidsReceiptAssignPayloadSchema.safeParse({ ...ASSIGN, amount: -5 }).success).toBe(false);
  });
});

// ── 3. What the owner is actually agreeing to ─────────────────────────────────────────────────

describe('accuratebids_receipt_assign — the card and the summary', () => {
  // Confirming this moves material cost onto a job's profit. A card that named only the vendor
  // would be asking the owner to approve an amount they cannot see.
  it('the summary states the amount and the job', () => {
    const s = summarizeAccurateBidsPayload(parseAccurateBidsOpsChatPayload(ASSIGN));
    expect(s).toContain('$247.83');
    expect(s).toContain('#JOB-1352 River Road');
    expect(s).toMatch(/nothing is emailed/i);
  });

  it('the card shows the amount, the job and the note written on the receipt', () => {
    const view = renderApprovalContent('external_http', ASSIGN);
    const text = `${view.title}\n${view.fields.map((f) => `${f.label}: ${f.value}`).join('\n')}\n${view.body}`;
    expect(text).toContain('$247.83');
    expect(text).toContain('#JOB-1352 River Road');
    expect(text).toContain('Oringer River Road');
    expect(text).toMatch(/profit/i);
    expect(text).toMatch(/emails nothing|emailed/i);
  });

  it("the card says it cannot move a receipt that already has a job", () => {
    const view = renderApprovalContent('external_http', ASSIGN);
    expect(`${view.body}`).toMatch(/already has a job/i);
  });
});

// ── 4. Outcomes ───────────────────────────────────────────────────────────────────────────────

describe('accuratebids_receipt_assign — outcomes', () => {
  it('reports the job AccurateBids read back, not the label the card was built from', async () => {
    const { ex } = executor(ok({ job: { id: JOB_ID, label: '#JOB-1352 River Road REVISED', status: 'in_progress' } }));
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).toBe('succeeded');
    expect(r.message).toContain('#JOB-1352 River Road REVISED');
  });

  // A late receipt on a finished job is legitimate, but the owner picked it from a chat turn, so
  // the reply has to say which kind of job it landed on rather than reading as routine.
  it('says so when the receipt landed on a job that is not active', async () => {
    const { ex } = executor(ok({ job: { id: JOB_ID, label: '#JOB-900 Old Job', status: 'completed' } }));
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).toBe('succeeded');
    expect(r.message).toMatch(/that job is completed/i);
  });

  it('stays quiet about status for an ordinary active job', async () => {
    const { ex } = executor(ok());
    const r = await ex.execute(action(ASSIGN));
    expect(r.message).not.toMatch(/that job is/i);
  });

  // THE rule. A receipt already on a job is refused outright — never retried into a move.
  it('a receipt already on a job is BLOCKED, naming that job, and is not retryable', async () => {
    const { ex } = executor(err(409, 'that receipt is already on #JOB-1111 Other Job — move it in AccurateBids rather than from chat'));
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).toBe('blocked');
    expect(r.retryAllowed).toBe(false);
    expect(r.message).toContain('#JOB-1111 Other Job');
  });

  it('a missing receipt or job is blocked, not failed', async () => {
    for (const status of [400, 404]) {
      const { ex } = executor(err(status, 'that job is not on your account'));
      const r = await ex.execute(action(ASSIGN));
      expect(r.outcome).toBe('blocked');
      expect(r.retryAllowed).toBe(false);
    }
  });

  it('a 200 that does not confirm the write is not treated as success', async () => {
    const { ex } = executor(() => new Response(JSON.stringify({ assigned: false }), { status: 200 }));
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).not.toBe('succeeded');
  });

  // Might have written: the owner must be able to find out where it stands, and re-running is
  // genuinely safe here because a landed receipt comes back as the 409 above.
  it('a server error is ambiguous, needs reconciliation, and says re-running is safe', async () => {
    const { ex } = executor(err(503, 'upstream down'));
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).toBe('ambiguous');
    expect(r.reconciliation).toBe('required');
    expect(r.message).toMatch(/harmless|safe/i);
  });

  it('a transport failure is ambiguous too', async () => {
    const { ex } = executor(() => {
      throw new Error('socket hang up');
    });
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).toBe('ambiguous');
    expect(r.reconciliation).toBe('required');
  });

  it('a 500-class refusal is retryable only when it is not a verdict', async () => {
    const { ex } = executor(err(418, 'teapot'));
    const r = await ex.execute(action(ASSIGN));
    expect(r.outcome).toBe('failed');
    expect(r.retryAllowed).toBe(true);
  });

  // The audit row names the rows joined, not what was printed on the paper.
  it('the audit preview carries the ids, never the receipt description', async () => {
    const { ex } = executor(ok());
    const r = await ex.execute(action(ASSIGN));
    const preview = JSON.stringify(r.preview);
    expect(preview).toContain(EXPENSE_ID);
    expect(preview).toContain(JOB_ID);
    expect(preview).not.toContain('Oringer River Road');
  });
});
