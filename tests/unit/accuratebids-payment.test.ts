import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@/orchestration/actions';
import { sha256Hex } from '@/lib/crypto';
import {
  AccurateBidsQuoteExecutor,
  accurateBidsPaymentPayloadSchema,
  paymentIdempotencyKey,
  type AccurateBidsQuoteExecutorDeps,
} from '@/domain/execution/accuratebids-quote-executor';
import { renderApprovalContent } from '@/domain/opschat/approval-content';
import { type ExecutorAction } from '@/domain/execution/executor-contract';

vi.mock('@/db/tenant', () => ({ withTenant: vi.fn(), withUser: vi.fn() }));
vi.mock('@/domain/agents/agents', () => ({ listAgents: vi.fn() }));

import { summarizeAccurateBidsPayload, parseAccurateBidsOpsChatPayload } from '@/domain/opschat/accuratebids-action';

/**
 * Recording a payment the owner ALREADY TOOK — the Hub half of hub-payment's `record` action.
 *
 * ⚠⚠ This is the first Ops Chat action where a RETRY would move money twice. Everywhere else a
 * repeat is a duplicate quote or a second email; here it would be double the cash on an invoice,
 * and nothing downstream would look wrong. So the tests that matter are:
 *
 *   1. the request carries an idempotency key derived from the APPROVAL, and nothing else from the
 *      payload can influence what is written (the label and balance are display-only);
 *   2. a DUPLICATE answer is reported as a SUCCESS that added nothing — not as an error, which
 *      would invite the owner to record the money a second time by hand;
 *   3. the retryable paths say, truthfully, that confirming again is harmless — which is only true
 *      BECAUSE of (1);
 *   4. the card and the summary say the amount, the invoice and that NOBODY is charged: "record a
 *      payment" is easy to misread as "take a payment";
 *   5. an amount above the outstanding balance is visible ON THE CARD, before the owner confirms.
 */

const INVOICE_ID = '6d5c4b3a-2e1f-4a9b-8c7d-6e5f4a3b2c1d';
const URL = 'https://example.supabase.co/functions/v1/hub-payment';
const APPROVAL = 'c0ffee11-2233-4455-6677-8899aabbccdd';

const PAY = {
  kind: 'accuratebids_payment',
  invoice_id: INVOICE_ID,
  amount: 3000,
  method: 'Check',
  paid_date: '2026-12-04',
  note: 'deposit, cheque #1041',
  label: 'INV-123456 (Pat)',
  balance_before: 11000,
};

function action(payload: Record<string, unknown>, mode: 'dry_run' | 'live' = 'live', approvalId = APPROVAL): ExecutorAction {
  return {
    contractVersion: '1', actionType: 'external_http', payload, payloadSha256: sha256Hex(canonicalJson(payload)),
    riskClass: 'external_reversible', orgId: 'org', projectId: 'project', approvalId, taskId: 'task',
    runId: null, correlationId: 'corr', idempotencyKey: `approval-execute:${approvalId}`, mode,
    authorization: { actorId: 'actor', orgId: 'org', projectId: 'project', projectRole: 'admin', resolvedAt: '2026-12-17T12:00:00.000Z', source: 'trusted_server' },
    confirmation: { required: true, confirmedBy: 'actor', confirmedAt: '2026-12-17T11:59:00.000Z', expiresAt: '2026-12-17T12:05:00.000Z', payloadSha256: sha256Hex(canonicalJson(payload)) },
  };
}

function executor(
  responder: () => Response,
  overrides: Partial<AccurateBidsQuoteExecutorDeps> = {},
): { ex: AccurateBidsQuoteExecutor; calls: { url: string; body: string }[] } {
  const calls: { url: string; body: string }[] = [];
  const ex = new AccurateBidsQuoteExecutor({
    endpointUrl: 'https://example.supabase.co/functions/v1/hub-quote',
    paymentUrl: URL,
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
    JSON.stringify({ success: true, recorded: true, payment_id: 'pay-1', invoice_id: INVOICE_ID, status: 'partial', amount: 3000, paid_amount: 3000, balance_due: 8000, exceeds_balance: false, credits_total: null, ...body }),
    { status: 200 },
  );
const err = (status: number, error = 'nope') => () => new Response(JSON.stringify({ error }), { status });
const sentBody = (calls: { body: string }[]): Record<string, unknown> => JSON.parse(calls[0]!.body) as Record<string, unknown>;

// ── 1. The request ────────────────────────────────────────────────────────────────────────────

describe('accuratebids_payment — the request', () => {
  it('⚠⚠ carries an idempotency key derived from the approval', async () => {
    const { ex, calls } = executor(ok());
    const r = await ex.execute(action(PAY));
    expect(r.outcome).toBe('succeeded');
    const sent = sentBody(calls);
    expect(sent.idempotency_key).toBe(APPROVAL);
    // One approval is one payment: the SAME card retried sends the SAME key, which is what makes
    // the database refuse the repeat instead of adding the money again.
    const second = executor(ok({ recorded: false, reason: 'duplicate' }));
    await second.ex.execute(action(PAY));
    expect(sentBody(second.calls).idempotency_key).toBe(APPROVAL);
  });

  it('asks for record, and sends only what AccurateBids needs', async () => {
    const { ex, calls } = executor(ok());
    await ex.execute(action(PAY));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(URL);
    const sent = sentBody(calls);
    expect(sent.action).toBe('record');
    expect(sent.invoice_id).toBe(INVOICE_ID);
    expect(sent.amount).toBe(3000);
    expect(sent.method).toBe('Check');
    expect(sent.paid_date).toBe('2026-12-04');
    expect(sent.note).toBe('deposit, cheque #1041');
    // ⚠ The label and the balance are what the OWNER confirmed, for the card only. AccurateBids
    // reads the invoice itself, so letting them travel would be a way for a display string to
    // become data.
    expect(sent.label).toBeUndefined();
    expect(sent.balance_before).toBeUndefined();
    expect(sent.kind).toBeUndefined();
  });

  it('omits paid_date entirely rather than guessing today', async () => {
    // Whose "today" — the server's or the owner's — is AccurateBids' business, not the Hub's.
    const { ex, calls } = executor(ok());
    const { paid_date: _d, ...noDate } = PAY;
    await ex.execute(action(noDate));
    expect('paid_date' in sentBody(calls)).toBe(false);
  });

  it('a dry run sends NOTHING', async () => {
    const { ex, calls } = executor(ok());
    const r = await ex.execute(action(PAY, 'dry_run'));
    expect(r.outcome).toBe('not_executed');
    expect(calls).toHaveLength(0);
    expect(r.message).toMatch(/Would record \$3,000\.00/);
  });

  it('blocks when the endpoint is not configured, instead of failing open', async () => {
    const { ex, calls } = executor(ok(), { paymentUrl: undefined });
    const r = await ex.execute(action(PAY));
    expect(r.outcome).toBe('blocked');
    expect(calls).toHaveLength(0);
  });

  it('⚠⚠ blocks rather than writing when there is no stable key to de-duplicate on', async () => {
    // Never seen in practice (approval ids are uuids), but writing money with a key that cannot
    // survive a retry is the one thing worse than not writing it.
    const { ex, calls } = executor(ok());
    const r = await ex.execute(action(PAY, 'live', '..'));
    expect(r.outcome).toBe('blocked');
    expect(calls).toHaveLength(0);
    expect(r.message).toMatch(/de-duplicate/);
  });

  it('paymentIdempotencyKey keeps the id readable and refuses a useless one', () => {
    // Readable on purpose: it lands in invoice_payments.external_ref as hub-pay:<id>, so a payment
    // in AccurateBids can be traced back to the card the owner clicked.
    expect(paymentIdempotencyKey(APPROVAL)).toBe(APPROVAL);
    expect(paymentIdempotencyKey('approval:1234567890')).toBe('approval1234567890');
    expect(paymentIdempotencyKey('short')).toBe(null);
    expect(paymentIdempotencyKey('a'.repeat(200))!.length).toBe(64);
  });
});

// ── 2. What it reports ────────────────────────────────────────────────────────────────────────

describe('accuratebids_payment — the result', () => {
  it('reports the invoice state AccurateBids read back, not the payload', async () => {
    const { ex } = executor(ok({ status: 'paid', paid_amount: 11000, balance_due: 0 }));
    const r = await ex.execute(action(PAY));
    expect(r.outcome).toBe('succeeded');
    expect(r.message).toMatch(/Recorded \$3,000\.00 \(Check\)/);
    expect(r.message).toMatch(/\$11,000\.00 paid in total/);
    expect(r.message).toMatch(/now paid/);
    expect(r.message).toMatch(/Nothing was emailed/);
  });

  it('⚠⚠ a DUPLICATE is a success that added nothing, never an error', async () => {
    // The money is already on the ledger. Reporting this as a failure would invite the owner to
    // record it again by hand — the exact double-payment the key exists to prevent.
    const { ex } = executor(ok({ recorded: false, reason: 'duplicate', payment_id: 'pay-1', status: 'partial', paid_amount: 3000, balance_due: 8000 }));
    const r = await ex.execute(action(PAY));
    expect(r.outcome).toBe('succeeded');
    expect(r.message).toMatch(/already recorded/);
    expect(r.message).toMatch(/nothing was added a second time/);
    expect((r.preview as Record<string, unknown>).duplicate).toBe(true);
  });

  it('says plainly when the amount overshot the balance', async () => {
    const { ex } = executor(ok({ exceeds_balance: true, status: 'paid', paid_amount: 14000, balance_due: 0 }));
    const r = await ex.execute(action({ ...PAY, amount: 14000 }));
    expect(r.outcome).toBe('succeeded');
    expect(r.message).toMatch(/MORE than was outstanding/);
  });

  it('⚠ warns that the remaining figure does not deduct credits', async () => {
    // hub-payment computes balance_due as (total - paid) and is credit-blind, so a credited
    // invoice reports a figure that is high by the credited amount. Saying so beats silently
    // correcting a number AccurateBids reported.
    const { ex } = executor(ok({ credits_total: 1300, paid_amount: 9600, balance_due: 1400 }));
    const r = await ex.execute(action(PAY));
    expect(r.message).toMatch(/\$1,300\.00 in credits/);
    expect(r.message).toMatch(/does not deduct/);
  });

  it('a void or draft invoice is blocked, and nothing is retried', async () => {
    const { ex } = executor(err(409, 'that invoice is void — record the payment on the invoice that replaced it'));
    const r = await ex.execute(action(PAY));
    expect(r.outcome).toBe('blocked');
    expect(r.retryAllowed).toBe(false);
    expect(r.message).toMatch(/void/);
  });

  it('a missing invoice is blocked, not failed', async () => {
    const { ex } = executor(err(404, 'invoice not found'));
    const r = await ex.execute(action(PAY));
    expect(r.outcome).toBe('blocked');
  });

  it('⚠ a 5xx is ambiguous AND says retrying is harmless — true only because of the key', async () => {
    const { ex } = executor(err(503));
    const r = await ex.execute(action(PAY));
    expect(r.outcome).toBe('ambiguous');
    expect(r.reconciliation).toBe('required');
    expect(r.message).toMatch(/harmless/);
    expect(r.message).toMatch(/de-duplication key/);
    expect(r.message).toMatch(/rather than paying it twice/);
  });

  it('a thrown fetch is ambiguous with the same assurance', async () => {
    const { ex } = executor(() => {
      throw new Error('socket hang up');
    });
    const r = await ex.execute(action(PAY));
    expect(r.outcome).toBe('ambiguous');
    expect(r.reconciliation).toBe('required');
    expect(r.message).toMatch(/harmless/);
  });
});

// ── 3. What the owner sees before confirming ──────────────────────────────────────────────────

describe('accuratebids_payment — the card and the summary', () => {
  it('the summary names the money, the invoice, and that nobody is charged', () => {
    const p = parseAccurateBidsOpsChatPayload(PAY);
    const s = summarizeAccurateBidsPayload(p);
    expect(s).toMatch(/\$3,000\.00/);
    expect(s).toMatch(/already received/);
    expect(s).toMatch(/INV-123456/);
    expect(s).toMatch(/dated 2026-12-04/);
    expect(s).toMatch(/nothing is charged to the customer/);
  });

  it('the card shows the amount beside what is outstanding', () => {
    const view = renderApprovalContent('external_http', PAY);
    expect(view.title).toMatch(/Record a payment already received/);
    expect(view.title).toMatch(/charges nobody/);
    const fields = view.fields.map((f) => `${f.label}: ${f.value}`).join('\n');
    expect(fields).toMatch(/Amount received: \$3,000\.00/);
    expect(fields).toMatch(/How: Check/);
    expect(fields).toMatch(/Against invoice: INV-123456/);
    expect(fields).toMatch(/Outstanding now: \$11,000\.00/);
    expect(view.body).toMatch(/ALREADY been paid/);
    expect(view.body).toMatch(/emails nobody/);
    expect(view.body).toMatch(/cannot be counted twice/);
  });

  it('⚠⚠ the card itself warns when the amount overshoots, BEFORE the owner confirms', () => {
    // Catching a typed extra zero after the money is on the invoice is worth much less.
    const view = renderApprovalContent('external_http', { ...PAY, amount: 30000 });
    expect(view.body).toMatch(/MORE than the \$11,000\.00 outstanding/);
    expect(view.body).toMatch(/typed extra zero/);
  });

  it('does not cry overpayment on an exact settlement', () => {
    const view = renderApprovalContent('external_http', { ...PAY, amount: 11000 });
    expect(view.body).not.toMatch(/MORE than/);
  });
});

// ── 4. The payload contract ───────────────────────────────────────────────────────────────────

describe('accuratebids_payment — the payload', () => {
  it('refuses a non-positive or absurd amount', () => {
    expect(accurateBidsPaymentPayloadSchema.safeParse({ ...PAY, amount: 0 }).success).toBe(false);
    expect(accurateBidsPaymentPayloadSchema.safeParse({ ...PAY, amount: -1 }).success).toBe(false);
    expect(accurateBidsPaymentPayloadSchema.safeParse({ ...PAY, amount: 1_000_001 }).success).toBe(false);
  });

  it('refuses a method outside the eight', () => {
    expect(accurateBidsPaymentPayloadSchema.safeParse({ ...PAY, method: 'Crypto' }).success).toBe(false);
    for (const method of ['Cash', 'Check', 'Credit Card', 'Zelle', 'Venmo', 'CashApp', 'Bank Transfer', 'Other']) {
      expect(accurateBidsPaymentPayloadSchema.safeParse({ ...PAY, method }).success).toBe(true);
    }
  });

  it('refuses a malformed date and an unknown field', () => {
    expect(accurateBidsPaymentPayloadSchema.safeParse({ ...PAY, paid_date: '12/04/2026' }).success).toBe(false);
    expect(accurateBidsPaymentPayloadSchema.safeParse({ ...PAY, surprise: 1 }).success).toBe(false);
  });

  it('is reachable through the shared payload parser', () => {
    expect(parseAccurateBidsOpsChatPayload(PAY).kind).toBe('accuratebids_payment');
  });
});
