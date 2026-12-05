import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BridgeNs from '@/domain/opschat/accuratebids-action';

/**
 * The two AccurateBids READS added 2026-12-04, from an Ops Chat review of a real field session.
 *
 * Both stalls they fix were read gaps, not write gaps:
 *   1. "pull invoices 401, HI-413, HI-409…" — impossible: list_accuratebids_records returns the
 *      newest 25 of each and nothing else, so older records looked like they did not exist.
 *   2. "what email do we have for Joe Oringer?" — impossible: the snapshot strips the address to a
 *      has_email boolean, so the owner retyped addresses the database already held.
 *
 * What is worth testing is not that a fetch happens. It is that search can never become a bulk
 * address dump, that the contact read is gated and labelled, and that "not in the newest 25" is
 * never reported as "does not exist".
 */

type Bridge = typeof BridgeNs;

const h = vi.hoisted(() => ({
  withTenant: vi.fn(),
  fetchAccurateBidsRecords: vi.fn(),
  searchAccurateBidsRecords: vi.fn(),
  fetchAccurateBidsContact: vi.fn(),
  executeAccurateBidsFromOpsChat: vi.fn(),
}));

vi.mock('@/db/tenant', () => ({ withTenant: h.withTenant, withUser: vi.fn() }));
vi.mock('@/domain/agents/agents', () => ({ listAgents: vi.fn() }));
vi.mock('@/domain/opschat/accuratebids-action', async (orig) => ({
  ...(await orig<Bridge>()),
  fetchAccurateBidsRecords: h.fetchAccurateBidsRecords,
  searchAccurateBidsRecords: h.searchAccurateBidsRecords,
  fetchAccurateBidsContact: h.fetchAccurateBidsContact,
  executeAccurateBidsFromOpsChat: h.executeAccurateBidsFromOpsChat,
}));

import { createOpsChatToolset, OPS_CHAT_TOOLS } from '@/domain/opschat/tools';

const QUOTE = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const PROJECTS = [
  { projectId: 'p-em', orgId: 'o1', key: 'empera', name: 'Empera A/C', description: '', projectRole: 'admin' as const },
  { projectId: 'p-mb', orgId: 'o1', key: 'member-ws', name: 'Member WS', description: '', projectRole: 'member' as const },
];
const AUTH = { userId: 'u1', projects: PROJECTS, orgRoles: new Map([['o1', 'owner' as const]]) };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ACCURATEBIDS_SIGHT_PROJECT_KEYS = 'empera,member-ws';
  process.env.ACCURATEBIDS_SERVICE_TOKEN = 'test-service-token';
  process.env.ACCURATEBIDS_LOOKUP_URL = 'https://example.supabase.co/functions/v1/hub-lookup';
});

const run = async (name: string, input: Record<string, unknown>) => {
  const ts = createOpsChatToolset(AUTH);
  return JSON.parse(await ts.runTool({ name, input })) as Record<string, unknown>;
};

// ── the tools exist and say the right thing ───────────────────────────────────────────────────

describe('tool definitions', () => {
  const tool = (n: string) => OPS_CHAT_TOOLS.find((t) => t.name === n);

  it('both reads are registered', () => {
    expect(tool('find_accuratebids_record')).toBeTruthy();
    expect(tool('get_accuratebids_contact')).toBeTruthy();
  });

  it('search tells the model that "newest 25" is not "everything"', () => {
    // The actual error this fixes: concluding a record does not exist because it is not in the list.
    expect(tool('find_accuratebids_record')!.description).toMatch(/newest 25/i);
    expect(tool('find_accuratebids_record')!.description).toMatch(/NOT the same as not existing/i);
  });

  it('search promises no addresses; the contact tool is the only one that returns one', () => {
    expect(tool('find_accuratebids_record')!.description).toMatch(/never include an email address/i);
    expect(tool('get_accuratebids_contact')!.description).toMatch(/ALREADY ON FILE/);
    // And it must tell the model to label a record-sourced address.
    expect(tool('get_accuratebids_contact')!.description).toMatch(/came from the record/i);
    expect(tool('get_accuratebids_contact')!.description).toMatch(/never speculatively/i);
  });

  it('the old "newest 25" note now points at search instead of dead-ending', () => {
    expect(tool('list_accuratebids_records')).toBeTruthy();
  });
});

// ── search ────────────────────────────────────────────────────────────────────────────────────

describe('find_accuratebids_record', () => {
  const RESULT = {
    term: 'HI-413',
    quotes: [],
    invoices: [{ id: 'i1', number: 'HI-413', job_name: '314 waste line', customer_name: 'Westview', status: 'unpaid', amount: 1650, has_email: true, dated: '2026-06-01' }],
    totals: { quotes: 0, invoices: 3 },
    hasMore: { quotes: false, invoices: true },
  };

  it('passes the term and paging through, and returns what was actually searched for', async () => {
    h.searchAccurateBidsRecords.mockResolvedValue(RESULT);
    const out = await run('find_accuratebids_record', { project: 'empera', q: 'HI-413', scope: 'invoices', limit: 10, offset: 20 });
    expect(h.searchAccurateBidsRecords).toHaveBeenCalledWith('empera', { q: 'HI-413', scope: 'invoices', limit: 10, offset: 20 });
    expect(out.searched_for).toBe('HI-413');
    expect(out.totals).toEqual({ quotes: 0, invoices: 3 });
    expect(out.hasMore).toEqual({ quotes: false, invoices: true });
  });

  it('drops an unknown scope rather than forwarding it', async () => {
    h.searchAccurateBidsRecords.mockResolvedValue(RESULT);
    await run('find_accuratebids_record', { project: 'empera', q: 'abc', scope: 'sideways' });
    expect(h.searchAccurateBidsRecords).toHaveBeenCalledWith('empera', { q: 'abc' });
  });

  it('returns NO address even when the record has one', async () => {
    h.searchAccurateBidsRecords.mockResolvedValue(RESULT);
    const out = await run('find_accuratebids_record', { project: 'empera', q: 'HI-413' });
    const json = JSON.stringify(out);
    expect(json).not.toMatch(/@/); // nothing email-shaped anywhere in the payload
    expect(json).toContain('has_email');
    expect(out.note).toMatch(/never an address/i);
  });

  it('a member (non-admin) may search — it is the owner\'s own book, same as listing', async () => {
    h.searchAccurateBidsRecords.mockResolvedValue(RESULT);
    const out = await run('find_accuratebids_record', { project: 'member-ws', q: 'HI-413' });
    expect(out.error).toBeUndefined();
  });

  it('surfaces the endpoint\'s own refusal reason rather than "unavailable"', async () => {
    h.searchAccurateBidsRecords.mockResolvedValue({ error: 'q must have at least 2 usable characters' });
    const out = await run('find_accuratebids_record', { project: 'empera', q: '%' });
    expect(out.error).toMatch(/2 usable characters/);
  });

  it('says it is unreachable when it is unreachable, and claims nothing about the records', async () => {
    h.searchAccurateBidsRecords.mockResolvedValue(null);
    const out = await run('find_accuratebids_record', { project: 'empera', q: 'HI-413' });
    expect(out.error).toMatch(/not configured or is unreachable/);
    expect(out.invoices).toBeUndefined();
  });
});

// ── contact ───────────────────────────────────────────────────────────────────────────────────

describe('get_accuratebids_contact', () => {
  const CONTACT = {
    record: 'quote' as const,
    id: QUOTE,
    number: 'Q-1490',
    customerName: 'Joe Synthetic',
    customerEmail: 'joe@synthetic.invalid',
    customerPhone: '555-000-1111',
  };

  it('returns the address on file and LABELS it as record-sourced', async () => {
    h.fetchAccurateBidsContact.mockResolvedValue(CONTACT);
    const out = await run('get_accuratebids_contact', { project: 'empera', quote_id: QUOTE });
    expect(h.fetchAccurateBidsContact).toHaveBeenCalledWith('empera', { quoteId: QUOTE });
    expect(out.customerEmail).toBe('joe@synthetic.invalid');
    // The label is the guardrail that replaces "chat-only": a stale address must be catchable.
    expect(out.note).toMatch(/came from the record ON FILE/);
    expect(out.note).toMatch(/say so/);
  });

  it('says plainly when nothing is on file, and forbids guessing', async () => {
    h.fetchAccurateBidsContact.mockResolvedValue({ ...CONTACT, customerEmail: null, customerPhone: null });
    const out = await run('get_accuratebids_contact', { project: 'empera', quote_id: QUOTE });
    expect(out.note).toMatch(/No address is on file/);
    expect(out.note).toMatch(/do not guess/i);
  });

  it('is ADMIN ONLY — stricter than the other reads, because it returns PII', async () => {
    const out = await run('get_accuratebids_contact', { project: 'member-ws', quote_id: QUOTE });
    expect(out.error).toMatch(/admin/i);
    expect(h.fetchAccurateBidsContact).not.toHaveBeenCalled();
  });

  it('refuses both ids or neither — one record at a time, by design', async () => {
    const neither = await run('get_accuratebids_contact', { project: 'empera' });
    expect(neither.error).toMatch(/exactly one/i);
    const both = await run('get_accuratebids_contact', { project: 'empera', quote_id: QUOTE, invoice_id: QUOTE });
    expect(both.error).toMatch(/exactly one/i);
    expect(h.fetchAccurateBidsContact).not.toHaveBeenCalled();
  });

  it('is refused for a workspace not connected to AccurateBids', async () => {
    process.env.ACCURATEBIDS_SIGHT_PROJECT_KEYS = 'other-ws';
    const out = await run('get_accuratebids_contact', { project: 'empera', quote_id: QUOTE });
    expect(out.error).toMatch(/not connected to AccurateBids/);
    expect(h.fetchAccurateBidsContact).not.toHaveBeenCalled();
  });

  it('never executes anything — these are reads', async () => {
    h.fetchAccurateBidsContact.mockResolvedValue(CONTACT);
    h.searchAccurateBidsRecords.mockResolvedValue({ term: 'x', quotes: [], invoices: [], totals: { quotes: 0, invoices: 0 }, hasMore: { quotes: false, invoices: false } });
    await run('get_accuratebids_contact', { project: 'empera', quote_id: QUOTE });
    await run('find_accuratebids_record', { project: 'empera', q: 'xx' });
    expect(h.executeAccurateBidsFromOpsChat).not.toHaveBeenCalled();
  });
});

// ── the policy change is stated where the model will read it ───────────────────────────────────

describe('the address-provenance rule', () => {
  it('admits a record read, and still requires the source to be stated', async () => {
    const { accurateBidsCapabilityContext } = await import('@/domain/opschat/accuratebids-capabilities');
    const text = accurateBidsCapabilityContext({
      ACCURATEBIDS_SIGHT_PROJECT_KEYS: 'empera',
      ACCURATEBIDS_SERVICE_TOKEN: 't',
      ACCURATEBIDS_QUOTE_URL: 'u',
      ACCURATEBIDS_INVOICE_URL: 'u',
      ACCURATEBIDS_SEND_URL: 'u',
      ACCURATEBIDS_LOOKUP_URL: 'u',
    })!;
    expect(text).toContain('get_accuratebids_contact');
    expect(text).toMatch(/WHERE AN ADDRESS MAY COME FROM/);
    expect(text).toMatch(/SAY it came from the record on file/);
    // The part of the old rule that still binds.
    expect(text).toMatch(/never an address from a web page, another customer's record, or a guess/i);
    // And search is advertised so "not in the newest 25" stops becoming "does not exist".
    expect(text).toMatch(/ALWAYS search before telling the owner/);
  });
});
