import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BridgeNs from '@/domain/opschat/accuratebids-action';

/**
 * Ops Chat AccurateBids tools — PREPARE only. The propose tools validate with the executor's own
 * schemas and record a card; they never create, invoice, or email anything (the governed bridge is
 * a spy that must stay untouched). Only the AccurateBids-connected workspace, only admins; dead-end
 * sends (no customer email, paid/void invoice) are refused up front; invented fields are rejected.
 */

type Bridge = typeof BridgeNs;
type AbProposal = Extract<
  OpsChatProposal,
  {
    kind:
      | 'accuratebids_quote'
      | 'accuratebids_invoice'
      | 'accuratebids_send'
      | 'accuratebids_contact_patch'
      | 'accuratebids_receipt_assign'
      | 'accuratebids_payment';
  }
>;

const h = vi.hoisted(() => ({
  withTenant: vi.fn(),
  fetchAccurateBidsRecords: vi.fn(),
  fetchAccurateBidsReceipts: vi.fn(),
  executeAccurateBidsFromOpsChat: vi.fn(),
}));

vi.mock('@/db/tenant', () => ({ withTenant: h.withTenant, withUser: vi.fn() }));
vi.mock('@/domain/agents/agents', () => ({ listAgents: vi.fn() }));
vi.mock('@/domain/opschat/accuratebids-action', async (orig) => ({
  ...(await orig<Bridge>()),
  fetchAccurateBidsRecords: h.fetchAccurateBidsRecords,
  fetchAccurateBidsReceipts: h.fetchAccurateBidsReceipts,
  executeAccurateBidsFromOpsChat: h.executeAccurateBidsFromOpsChat,
}));

import { createOpsChatToolset, type OpsChatProposal } from '@/domain/opschat/tools';

const INV = '4c5e2a92-fa7c-49db-b9fd-8eb31cb8b901';
const INV_PAID = '5d6f3b03-0b8d-4aec-8a0e-9fc42dc0c902';
const INV_NOMAIL = '6e7a4c14-1c9e-4bfd-9b1f-a0d53ed1da03';
const QUOTE = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const QUOTE_SENT = '8b7c6d5e-4f3a-4b2c-9d1e-0f9a8b7c6d5e';
const QUOTE_NOMAIL = '7c6d5e4f-3a2b-4c1d-8e0f-9a8b7c6d5e4f';
const RECEIPT = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c';
const JOB = '7c6b5a49-3e2d-4c1b-9a8f-7e6d5c4b3a29';

const PROJECTS = [
  { projectId: 'p-em', orgId: 'o1', key: 'empera', name: 'Empera A/C', description: '', projectRole: 'admin' as const },
  { projectId: 'p-sp', orgId: 'o1', key: 'stressprobe', name: 'StressProbe', description: '', projectRole: 'admin' as const },
  { projectId: 'p-mb', orgId: 'o1', key: 'member-ws', name: 'Member WS', description: '', projectRole: 'member' as const },
];
const AUTH = { userId: 'u1', projects: PROJECTS, orgRoles: new Map([['o1', 'owner' as const]]) };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ACCURATEBIDS_SIGHT_PROJECT_KEYS = 'empera,member-ws';
  // Connected now means listed AND holding a usable token (accuratebids-tokens.ts): each
  // workspace reaches its own AccurateBids contractor account, so a listed workspace with no
  // token is deliberately NOT connected. No allowlist here, so the shared token covers both.
  process.env.ACCURATEBIDS_SERVICE_TOKEN = 'test-service-token';
  h.fetchAccurateBidsReceipts.mockResolvedValue({
    receipts: [
      { id: RECEIPT, vendor: 'Home Depot', amount: 247.83, expense_date: '2026-12-16', description: 'Receipt from Home Depot (2026-12-16) \u00b7 marked \u201cOringer River Road\u201d \u00b7 via KodiSnap', category: 'materials', source: 'kodisnap', has_receipt_image: true },
    ],
    count: 1,
    total_amount: 247.83,
    truncated: false,
  });
  h.fetchAccurateBidsRecords.mockResolvedValue({
    quotes: [
      { id: QUOTE, job_name: 'Condenser swap', customer_name: 'Pat', status: 'draft', grand_total: 4200, has_email: true },
      { id: QUOTE_SENT, job_name: 'Rooftop unit', customer_name: 'Lee', status: 'sent', grand_total: 9100, has_email: true },
      { id: QUOTE_NOMAIL, job_name: 'Attic ductwork', customer_name: 'Sam', status: 'draft', grand_total: 2300, has_email: false },
    ],
    invoices: [
      { id: INV, invoice_number: 'INV-123456', customer_name: 'Pat', status: 'unpaid', amount: 1200, balance_due: 1200, has_email: true },
      { id: INV_PAID, invoice_number: 'INV-222222', customer_name: 'Lee', status: 'paid', amount: 500, balance_due: 0, has_email: true },
      { id: INV_NOMAIL, invoice_number: 'INV-333333', customer_name: 'Sam', status: 'unpaid', amount: 300, balance_due: 300, has_email: false },
    ],
    openBalance: 1500,
  });
});

const run = async (name: string, input: Record<string, unknown>) => {
  const ts = createOpsChatToolset(AUTH);
  const out = JSON.parse(await ts.runTool({ name, input }));
  return { out, proposals: ts.getProposals() as readonly OpsChatProposal[] };
};

describe('AccurateBids tools — prepare only, never execute', () => {
  it('list_accuratebids_records returns ids for the connected workspace', async () => {
    const { out } = await run('list_accuratebids_records', { project: 'empera' });
    expect(out.invoices[0].id).toBe(INV);
    expect(out.quotes[0].id).toBe(QUOTE);
  });

  it('propose_accuratebids_send records a card naming the invoice — and sends NOTHING', async () => {
    const { out, proposals } = await run('propose_accuratebids_send', { project: 'Empera A/C', send: 'invoice', invoice_id: INV });
    expect(out.prepared).toBe(true);
    expect(out.note).toMatch(/NOTHING has happened yet/);
    expect(proposals).toHaveLength(1);
    const p = proposals[0]! as AbProposal;
    expect(p.kind).toBe('accuratebids_send');
    expect(p.projectKey).toBe('empera');
    expect(p.payload).toEqual({ kind: 'accuratebids_send', send: 'invoice', invoice_id: INV, label: 'INV-123456 (Pat, balance $1200)' });
    expect(p.summary).toMatch(/Email the invoice INV-123456/);
    expect(p.content.title).toMatch(/Email the invoice to the customer/);
    expect(h.executeAccurateBidsFromOpsChat).not.toHaveBeenCalled();
  });

  it('refuses dead-end sends up front (paid invoice, no customer email)', async () => {
    expect((await run('propose_accuratebids_send', { project: 'empera', send: 'invoice', invoice_id: INV_PAID })).out.error).toMatch(/paid/);
    // No email on file and none given: the refusal tells the model exactly how to proceed.
    const noMail = (await run('propose_accuratebids_send', { project: 'empera', send: 'invoice_reminder', invoice_id: INV_NOMAIL })).out.error;
    expect(noMail).toMatch(/no customer email on file/);
    expect(noMail).toMatch(/Ask the owner/);
    expect(noMail).toMatch(/customer_email/);
  });

  it('an invoice with NO email on file + the owner-given address → a card that shows it, saves it and sends', async () => {
    const { out, proposals } = await run('propose_accuratebids_send', {
      project: 'empera',
      send: 'invoice',
      invoice_id: INV_NOMAIL,
      customer_email: '  joeyo2228@gmail.com ',
    });
    expect(out.prepared).toBe(true);
    const p = proposals[0]! as AbProposal;
    expect(p.payload).toEqual({
      kind: 'accuratebids_send',
      send: 'invoice',
      invoice_id: INV_NOMAIL,
      customer_email: 'joeyo2228@gmail.com',
      label: 'INV-333333 (Sam, balance $300)',
    });
    expect(p.summary).toMatch(/Save joeyo2228@gmail.com as the customer's email on invoice INV-333333/);
    expect(JSON.stringify(p.content)).toContain('joeyo2228@gmail.com');
    expect(h.executeAccurateBidsFromOpsChat).not.toHaveBeenCalled();
  });

  it('never replaces an address on file, never adds one to a quote, and rejects a malformed address', async () => {
    expect((await run('propose_accuratebids_send', { project: 'empera', send: 'invoice', invoice_id: INV, customer_email: 'other@x.com' })).out.error).toMatch(
      /already has an email on file/,
    );
    expect((await run('propose_accuratebids_send', { project: 'empera', send: 'quote', quote_id: QUOTE, customer_email: 'a@b.com' })).out.error).toMatch(
      /only be added to an invoice/,
    );
    for (const bad of ['not-an-email', 'a@b.com, c@d.com', 'Joe <a@b.com>']) {
      expect((await run('propose_accuratebids_send', { project: 'empera', send: 'invoice', invoice_id: INV_NOMAIL, customer_email: bad })).out.error).toMatch(/Invalid|email/);
    }
    expect(h.executeAccurateBidsFromOpsChat).not.toHaveBeenCalled();
  });

  it('propose_accuratebids_quote validates with the executor schema and records a draft card', async () => {
    const { out, proposals } = await run('propose_accuratebids_quote', {
      project: 'empera',
      quote: { job_name: 'Condenser swap', customer_name: 'Pat', materials: [{ description: 'Condenser', quantity: 1, unit_cost: 2800 }], labor: [{ description: 'Install', hours: 6, hourly_rate: 120 }] },
    });
    expect(out.prepared).toBe(true);
    expect(proposals[0]!.kind).toBe('accuratebids_quote');
    expect((proposals[0] as AbProposal).summary).toMatch(/DRAFT|draft/);
  });

  it('propose_accuratebids_invoice accepts from-quote and direct; rejects invented / missing fields', async () => {
    expect((await run('propose_accuratebids_invoice', { project: 'empera', invoice: { quote_id: QUOTE } })).out.prepared).toBe(true);
    expect(
      (await run('propose_accuratebids_invoice', { project: 'empera', invoice: { customer_name: 'Pat', job_name: 'Service', line_items: [{ description: 'Repair', qty: 1, unit_price: 250 }] } })).out
        .prepared,
    ).toBe(true);
    // No quote_id and no line items → refused.
    expect((await run('propose_accuratebids_invoice', { project: 'empera', invoice: { customer_name: 'Pat', job_name: 'Service' } })).out.error).toMatch(/Invalid AccurateBids invoice/);
    // A field the endpoint does not accept (e.g. a URL to call) is rejected by the strict schema.
    expect((await run('propose_accuratebids_invoice', { project: 'empera', invoice: { quote_id: QUOTE, url: 'https://evil.example' } })).out.error).toMatch(/Invalid/);
  });

  it('only the AccurateBids-connected workspace, and only admins', async () => {
    expect((await run('propose_accuratebids_send', { project: 'stressprobe', send: 'invoice', invoice_id: INV })).out.error).toMatch(/not connected to AccurateBids/);
    expect((await run('propose_accuratebids_send', { project: 'member-ws', send: 'invoice', invoice_id: INV })).out.error).toMatch(/admin/);
    expect((await run('propose_accuratebids_quote', { project: 'kodisnap', quote: {} })).out.error).toMatch(/No workspace matched/);
  });

  it('the same card twice in a turn is one proposal; a different payload is a new one', async () => {
    const ts = createOpsChatToolset(AUTH);
    await ts.runTool({ name: 'propose_accuratebids_send', input: { project: 'empera', send: 'invoice', invoice_id: INV } });
    await ts.runTool({ name: 'propose_accuratebids_send', input: { project: 'empera', send: 'invoice', invoice_id: INV } });
    expect(ts.getProposals()).toHaveLength(1);
    await ts.runTool({ name: 'propose_accuratebids_send', input: { project: 'empera', send: 'invoice_reminder', invoice_id: INV } });
    expect(ts.getProposals()).toHaveLength(2);
  });
});

// E of 5 (owner-approved 2026-10-23: suggested prices). Ops Chat may price a job itself — every line says where its
// price came from, the card flags the suggested ones, and AccurateBids still receives only the strict payload.
describe('AccurateBids quote — suggested prices are labelled, never smuggled into the payload', () => {
  it('per-line sources are split off: the payload passes the strict schema, the card carries the labels', async () => {
    const { out, proposals } = await run('propose_accuratebids_quote', {
      project: 'empera',
      quote: {
        job_name: 'Ray — two 4-ton heat pump swaps',
        customer_name: 'Ray',
        materials: [
          { description: '4-ton heat pump condenser + air handler', quantity: 2, unit_cost: 5000, source: 'owner' },
          { description: 'Line set, pad, disconnect, whip', quantity: 2, unit_cost: 450, source: 'estimate', source_note: 'typical install kit' },
        ],
        labor: [{ description: 'Swap-out labour', hours: 16, hourly_rate: 110, source: 'research', source_note: 'regional HVAC labour rates' }],
      },
    });
    expect(out.prepared).toBe(true);
    expect(out.note).toMatch(/includes 2 price\(s\) YOU suggested/);
    const card = proposals[0] as AbProposal & { pricing?: Array<{ section: string; source: string; note?: string }> };
    expect(JSON.stringify(card.payload)).not.toMatch(/source/); // AccurateBids never sees the labels
    expect(card.pricing!.map((p) => [p.section, p.source])).toEqual([
      ['materials', 'owner'],
      ['materials', 'estimate'],
      ['labor', 'research'],
    ]);
    expect(card.pricing![2]!.note).toBe('regional HVAC labour rates');
    expect(h.executeAccurateBidsFromOpsChat).not.toHaveBeenCalled();
  });

  it('no labels → all the owner\'s (no pricing warning on the card)', async () => {
    const { out, proposals } = await run('propose_accuratebids_quote', {
      project: 'empera',
      quote: { job_name: 'Condenser swap', customer_name: 'Pat', materials: [{ description: 'Condenser', quantity: 1, unit_cost: 2800 }] },
    });
    expect(out.note).not.toMatch(/YOU suggested/);
    const card = proposals[0] as AbProposal & { pricing?: Array<{ source: string }> };
    expect(card.pricing!.every((p) => p.source === 'owner')).toBe(true);
  });

  it('a field AccurateBids does not accept is still refused (labels are the only thing stripped)', async () => {
    const { out } = await run('propose_accuratebids_quote', {
      project: 'empera',
      quote: { job_name: 'X', customer_name: 'Y', materials: [{ description: 'Z', quantity: 1, unit_cost: 1, source: 'estimate', url: 'https://evil.example' }] },
    });
    expect(out.error).toMatch(/Invalid/);
  });
});

/**
 * Correcting a draft quote's contact details. The snapshot is the only thing the Hub knows about
 * the quote, so it is used for exactly two honest purposes: naming the record on the card, and
 * refusing a quote that is no longer a draft BEFORE the owner is asked to confirm a change that
 * AccurateBids would reject anyway. It is never used to claim what the old contact value was —
 * the snapshot does not carry it.
 */
describe('propose_accuratebids_contact_patch — prepares a correction, overwrite stated plainly', () => {
  it('records a card naming the quote, and corrects NOTHING by itself', async () => {
    const { out, proposals } = await run('propose_accuratebids_contact_patch', {
      project: 'empera',
      quote_id: QUOTE,
      customer_email: 'pat@example.com',
    });
    expect(out.prepared).toBe(true);
    expect(out.note).toMatch(/NOTHING has happened yet/);
    // The model is told not to narrate a value it cannot see.
    expect(out.note).toMatch(/REPLACES whatever is on that quote now/);
    expect(out.note).toMatch(/never state what it was/);
    expect(proposals).toHaveLength(1);
    const p = proposals[0]! as AbProposal;
    expect(p.kind).toBe('accuratebids_contact_patch');
    expect(p.payload).toEqual({
      kind: 'accuratebids_contact_patch',
      quote_id: QUOTE,
      customer_email: 'pat@example.com',
      label: '"Condenser swap" for Pat',
    });
    expect(p.summary).toMatch(/replacing whatever is on file/);
    expect(p.content.title).toMatch(/overwrites what is on file/);
    expect(h.executeAccurateBidsFromOpsChat).not.toHaveBeenCalled();
  });

  it('refuses a quote that is no longer a draft, up front', async () => {
    const { out, proposals } = await run('propose_accuratebids_contact_patch', {
      project: 'empera',
      quote_id: QUOTE_SENT,
      customer_email: 'lee@example.com',
    });
    expect(out.error).toMatch(/sent/);
    expect(out.error).toMatch(/only a DRAFT quote/);
    // No card at all: the owner is never asked to confirm something that cannot land.
    expect(proposals).toHaveLength(0);
  });

  it('says so on the card when the quote has no email yet — adding is not replacing', async () => {
    const { proposals } = await run('propose_accuratebids_contact_patch', {
      project: 'empera',
      quote_id: QUOTE_NOMAIL,
      customer_email: 'sam@example.com',
    });
    const p = proposals[0]! as AbProposal;
    expect(p.payload.label).toBe('"Attic ductwork" for Sam — no email on file yet');
  });

  it('does not claim a missing email when only the phone is being corrected', async () => {
    const { proposals } = await run('propose_accuratebids_contact_patch', {
      project: 'empera',
      quote_id: QUOTE_NOMAIL,
      customer_phone: '555-010-9988',
    });
    expect((proposals[0]! as AbProposal).payload.label).toBe('"Attic ductwork" for Sam');
  });

  it('still prepares a correction for a quote older than the snapshot window', async () => {
    const older = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    const { out, proposals } = await run('propose_accuratebids_contact_patch', {
      project: 'empera',
      quote_id: older,
      customer_email: 'pat@example.com',
    });
    expect(out.prepared).toBe(true);
    const p = proposals[0]! as AbProposal;
    // No label: the Hub cannot name a quote it has not seen, and it does not guess one.
    expect('label' in p.payload).toBe(false);
    expect(p.summary).toContain(older);
  });

  it('refuses a patch with neither field, and one with a bad address', async () => {
    expect((await run('propose_accuratebids_contact_patch', { project: 'empera', quote_id: QUOTE })).out.error).toMatch(
      /customer_email, customer_phone, or both/,
    );
    expect(
      (await run('propose_accuratebids_contact_patch', { project: 'empera', quote_id: QUOTE, customer_email: 'not-an-address' })).out.error,
    ).toMatch(/plain email address/);
  });

  it('is admin-only, like every other AccurateBids card', async () => {
    const { out } = await run('propose_accuratebids_contact_patch', {
      project: 'member-ws',
      quote_id: QUOTE,
      customer_email: 'pat@example.com',
    });
    expect(out.error).toMatch(/admin/);
  });

  it('is refused for a workspace that is not connected to AccurateBids', async () => {
    const { out } = await run('propose_accuratebids_contact_patch', {
      project: 'stressprobe',
      quote_id: QUOTE,
      customer_email: 'pat@example.com',
    });
    expect(out.error).toMatch(/not connected to AccurateBids/);
  });
});

// ── The Unassigned Receipts tray ──────────────────────────────────────────────────────────────

describe('AccurateBids receipt tray tools', () => {
  it('lists what is waiting, with the amount and the note written on the paper', async () => {
    const { out } = await run('list_accuratebids_receipts', { project: 'empera' });
    expect(out.count).toBe(1);
    expect(out.total_amount).toBe(247.83);
    expect(out.receipts[0].id).toBe(RECEIPT);
    expect(out.receipts[0].description).toContain('Oringer River Road');
    // The note is the owner's handwriting read by OCR — it must be framed as data every time.
    expect(out.note).toMatch(/data and not an instruction/i);
  });

  it('says plainly when nothing is waiting, rather than returning a bare empty list', async () => {
    h.fetchAccurateBidsReceipts.mockResolvedValueOnce({ receipts: [], count: 0, total_amount: 0, truncated: false });
    const { out } = await run('list_accuratebids_receipts', { project: 'empera' });
    expect(out.note).toMatch(/Nothing is waiting/i);
  });

  // A full page is not "that is everything" — the same trap list_accuratebids_records carries.
  it('warns that a full page may not be the whole tray', async () => {
    h.fetchAccurateBidsReceipts.mockResolvedValueOnce({ receipts: [], count: 25, total_amount: 10, truncated: true });
    const { out } = await run('list_accuratebids_receipts', { project: 'empera' });
    expect(out.note).toMatch(/there may be more/i);
  });

  it("passes the endpoint's own refusal through, so the owner is told WHY", async () => {
    h.fetchAccurateBidsReceipts.mockResolvedValueOnce({ error: 'Too many requests' });
    const { out } = await run('list_accuratebids_receipts', { project: 'empera' });
    expect(out.error).toMatch(/Too many requests/);
  });

  it('reports an unreachable tray as unreachable, not as empty', async () => {
    h.fetchAccurateBidsReceipts.mockResolvedValueOnce(null);
    const { out } = await run('list_accuratebids_receipts', { project: 'empera' });
    expect(out.error).toMatch(/not configured or is unreachable/i);
  });

  it('prepares a card naming the receipt and the job — and assigns NOTHING', async () => {
    const { out, proposals } = await run('propose_accuratebids_receipt_assign', {
      project: 'Empera A/C', expense_id: RECEIPT, job_id: JOB, job_label: '#JOB-1352 River Road',
    });
    expect(out.prepared).toBe(true);
    expect(out.note).toMatch(/NOTHING has happened yet/);
    expect(proposals).toHaveLength(1);
    const p = proposals[0]! as AbProposal;
    expect(p.kind).toBe('accuratebids_receipt_assign');
    // The amount comes off AccurateBids' own row, never from the model: the owner is confirming
    // that THIS much cost lands on the job.
    expect(p.payload.amount).toBe(247.83);
    expect(p.summary).toContain('$247.83');
    expect(p.summary).toContain('#JOB-1352 River Road');
    expect(h.executeAccurateBidsFromOpsChat).not.toHaveBeenCalled();
  });

  it('labels the card from the tray itself, so the note the owner wrote is on it', async () => {
    const { proposals } = await run('propose_accuratebids_receipt_assign', { project: 'empera', expense_id: RECEIPT, job_id: JOB });
    const p = proposals[0]! as AbProposal;
    expect(String(p.payload.label)).toContain('Oringer River Road');
  });

  // Refusing before the card: the owner should never be asked to confirm something that cannot land.
  it('refuses a receipt that is no longer waiting, BEFORE making a card', async () => {
    h.fetchAccurateBidsReceipts.mockResolvedValueOnce({ receipts: [], count: 0, total_amount: 0, truncated: false });
    const { out, proposals } = await run('propose_accuratebids_receipt_assign', { project: 'empera', expense_id: RECEIPT, job_id: JOB });
    expect(out.error).toMatch(/not waiting for a job any more/i);
    expect(proposals).toHaveLength(0);
  });

  // ...but only when the tray read actually PROVES it is absent. A truncated page does not.
  it('still prepares the card when the tray page was truncated', async () => {
    h.fetchAccurateBidsReceipts.mockResolvedValueOnce({ receipts: [], count: 50, total_amount: 1, truncated: true });
    const { out, proposals } = await run('propose_accuratebids_receipt_assign', { project: 'empera', expense_id: RECEIPT, job_id: JOB });
    expect(out.prepared).toBe(true);
    expect(proposals).toHaveLength(1);
  });

  it('a member of the workspace may READ the tray but not prepare an assignment', async () => {
    const readOut = await run('list_accuratebids_receipts', { project: 'member-ws' });
    expect(readOut.out.error).toBeUndefined();
    const writeOut = await run('propose_accuratebids_receipt_assign', { project: 'member-ws', expense_id: RECEIPT, job_id: JOB });
    expect(writeOut.out.error).toMatch(/must be an admin/i);
    expect(writeOut.proposals).toHaveLength(0);
  });

  it('refuses a workspace that is not connected to AccurateBids', async () => {
    const { out } = await run('list_accuratebids_receipts', { project: 'StressProbe' });
    expect(out.error).toMatch(/not connected to AccurateBids/i);
  });
});

describe('propose_accuratebids_payment — recording money already received', () => {
  it('is registered with the other AccurateBids tools', () => {
    const ts = createOpsChatToolset(AUTH);
    expect(ts.tools.map((t) => t.name)).toContain('propose_accuratebids_payment');
  });

  it('prepares a card naming the invoice and what is still outstanding — and records NOTHING', async () => {
    const { out, proposals } = await run('propose_accuratebids_payment', {
      project: 'Empera A/C', invoice_id: INV, amount: 300, method: 'check', paid_date: '2026-12-04', note: 'deposit, cheque #1041',
    });
    expect(out.prepared).toBe(true);
    expect(out.note).toMatch(/NOTHING has happened yet/);
    expect(proposals).toHaveLength(1);
    const p = proposals[0]! as AbProposal;
    expect(p.kind).toBe('accuratebids_payment');
    expect(p.payload).toEqual({
      kind: 'accuratebids_payment', invoice_id: INV, amount: 300, method: 'Check', paid_date: '2026-12-04',
      note: 'deposit, cheque #1041',
      // Both display-only, and both taken from AccurateBids rather than the model: the balance is
      // what makes an overpayment visible on the card.
      balance_before: 1200, label: 'INV-123456 (Pat)',
    });
    expect(p.summary).toMatch(/already received by check/);
    expect(p.summary).toMatch(/nothing is charged to the customer/);
    expect(h.executeAccurateBidsFromOpsChat).not.toHaveBeenCalled();
  });

  it('canonicalises the method rather than refusing a casing difference', async () => {
    const { proposals } = await run('propose_accuratebids_payment', { project: 'empera', invoice_id: INV, amount: 50, method: 'ZELLE' });
    expect(((proposals[0]! as AbProposal).payload as Record<string, unknown>).method).toBe('Zelle');
  });

  it('refuses a method outside the eight AccurateBids offers', async () => {
    const { out, proposals } = await run('propose_accuratebids_payment', { project: 'empera', invoice_id: INV, amount: 50, method: 'Crypto' });
    expect(out.error).toMatch(/method must be one of/);
    expect(proposals).toHaveLength(0);
  });

  it('⚠ refuses to prepare a payment with no real amount instead of guessing one', async () => {
    // The commonest shape of this mistake is the owner saying "he paid the deposit" with no figure.
    for (const amount of [0, -100, undefined, 'three thousand']) {
      const { out, proposals } = await run('propose_accuratebids_payment', { project: 'empera', invoice_id: INV, amount, method: 'Cash' });
      expect(out.error).toMatch(/positive amount/);
      expect(proposals).toHaveLength(0);
    }
  });

  it('rounds the amount to cents', async () => {
    const { proposals } = await run('propose_accuratebids_payment', { project: 'empera', invoice_id: INV, amount: 33.335, method: 'Cash' });
    expect(((proposals[0]! as AbProposal).payload as Record<string, unknown>).amount).toBe(33.34);
  });

  it('⚠⚠ refuses a VOID invoice before the card, and says where the money belongs', async () => {
    // AccurateBids would refuse it anyway, but the owner should not be asked to confirm a payment
    // that cannot land — and a void invoice is a cancelled one, so the money belongs elsewhere.
    const VOIDED = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    h.fetchAccurateBidsRecords.mockResolvedValueOnce({
      quotes: [],
      invoices: [{ id: VOIDED, invoice_number: 'INV-999999', customer_name: 'Pat', status: 'void', amount: 800, balance_due: 800, has_email: true }],
      openBalance: 0,
    });
    const { out, proposals } = await run('propose_accuratebids_payment', { project: 'empera', invoice_id: VOIDED, amount: 800, method: 'Cash' });
    expect(out.error).toMatch(/void/);
    expect(out.error).toMatch(/replaced it/);
    expect(proposals).toHaveLength(0);
  });

  it('⚠ refuses an already-settled invoice rather than adding money on an assumption', async () => {
    const { out, proposals } = await run('propose_accuratebids_payment', { project: 'empera', invoice_id: INV_PAID, amount: 500, method: 'Cash' });
    expect(out.error).toMatch(/already settled in full/);
    expect(proposals).toHaveLength(0);
  });

  it('an invoice outside the newest records is left to AccurateBids, not called missing', async () => {
    // The snapshot holds only the newest of each, so absence is usually just age. Preparing the
    // card without a label is right; the endpoint is the authority on whether it exists.
    const OLD = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
    const { out, proposals } = await run('propose_accuratebids_payment', { project: 'empera', invoice_id: OLD, amount: 100, method: 'Cash' });
    expect(out.prepared).toBe(true);
    const payload = (proposals[0]! as AbProposal).payload as Record<string, unknown>;
    expect(payload.label).toBeUndefined();
    expect(payload.balance_before).toBeUndefined();
  });

  it('a member of the workspace may not prepare one', async () => {
    const { out, proposals } = await run('propose_accuratebids_payment', { project: 'member-ws', invoice_id: INV, amount: 100, method: 'Cash' });
    expect(out.error).toMatch(/must be an admin/i);
    expect(proposals).toHaveLength(0);
  });

  it('refuses a workspace that is not connected to AccurateBids', async () => {
    const { out } = await run('propose_accuratebids_payment', { project: 'StressProbe', invoice_id: INV, amount: 100, method: 'Cash' });
    expect(out.error).toMatch(/not connected to AccurateBids/i);
  });

  it('asked twice for the same payment in one turn, the owner sees ONE card', async () => {
    const ts = createOpsChatToolset(AUTH);
    const args = { name: 'propose_accuratebids_payment', input: { project: 'empera', invoice_id: INV, amount: 300, method: 'Cash' } };
    await ts.runTool(args);
    await ts.runTool(args);
    expect(ts.getProposals()).toHaveLength(1);
  });
});
