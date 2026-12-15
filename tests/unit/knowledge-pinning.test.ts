import { describe, expect, it } from 'vitest';
import { createKnowledgeSchema } from '@/domain/knowledge/knowledge';

/**
 * `knowledge_items.pinned` decides whether a record bypasses lexical relevance and reaches EVERY run
 * of a workspace. The column was declared and read from the start, but no application path could
 * WRITE it — so an operator who needed a universal fact had no way to say so, and at least one
 * workspace ended up with nine records whose TITLES began "PINNED:" while the flag stayed false.
 *
 * These cover the creation contract, which is pure. The behaviour that pinning actually bypasses
 * relevance (and that archiving overrides it) is covered in tests/integration/knowledge.test.ts,
 * because it is a property of selection against a real database, not of the schema.
 */
describe('createKnowledgeSchema — pinning', () => {
  const base = { title: 'A universal law', body: 'Applies to everything.' };

  it('defaults to NOT pinned, so nothing becomes universal context by accident', () => {
    const parsed = createKnowledgeSchema.safeParse(base);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.pinned).toBe(false);
  });

  it('accepts pinned together with activate', () => {
    const parsed = createKnowledgeSchema.safeParse({ ...base, activate: true, pinned: true });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.pinned).toBe(true);
  });

  it('refuses a pinned DRAFT — selection filters active, so it would be an inert promise', () => {
    const parsed = createKnowledgeSchema.safeParse({ ...base, activate: false, pinned: true });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((i) => /pinned item must be activated/i.test(i.message))).toBe(true);
    }
  });

  it('still allows an ordinary unpinned draft', () => {
    const parsed = createKnowledgeSchema.safeParse({ ...base, activate: false });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.pinned).toBe(false);
  });
});
