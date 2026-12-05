import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static invariants of the PRODUCTION receipt-signing workflow (Gate 3) — the same guarantees the staging
 * workflow test pins, asserted on the mirror. Line endings are normalized first so the pins hold identically on
 * LF (CI) and CRLF (Windows working tree) checkouts.
 */

const wf = readFileSync(join('.github', 'workflows', 'sign-production-receipt.yml'), 'utf8').replaceAll('\r\n', '\n');

describe('sign-production-receipt workflow — least privilege + manual-only + production environment', () => {
  it('is manual (workflow_dispatch) only — no push/PR/schedule/repository_dispatch/pull_request_target', () => {
    expect(wf).toContain('workflow_dispatch:');
    for (const trigger of ['push:', 'pull_request:', 'schedule:', 'repository_dispatch:', 'pull_request_target:']) {
      expect(wf.includes(trigger), `forbidden trigger present: ${trigger}`).toBe(false);
    }
  });

  it('declares read-only contents permission and no write scopes / id-token', () => {
    expect(wf).toMatch(/permissions:\n\s+contents:\s+read/);
    expect(wf).not.toMatch(/:\s*write\b/);
    expect(wf).not.toMatch(/id-token\s*:/); // the PERMISSION grant — prose mentions of the word are fine
  });

  it('binds to the protected production environment and the canonical repository only', () => {
    expect(wf).toMatch(/environment:\s*production/);
    expect(wf).toContain("github.repository == 'emperarecords-bit/king-ai-ops-hub'");
  });

  it('materializes the signing key ONLY from the environment secret, in exactly one step', () => {
    const occurrences = wf.split('secrets.GBACKUP_RECEIPT_SIGNING_KEY_B64').length - 1;
    expect(occurrences).toBe(1);
    // Never as a workflow input:
    expect(wf).not.toMatch(/inputs\.[a-z_]*key[a-z_]*_b64/i);
  });

  it('invokes the production CLI (shared reviewed producer, production pins) and scans outputs for private material', () => {
    expect(wf).toContain('npx tsx scripts/ci/sign-production-receipt.ts');
    expect(wf).toContain('grep -rlZ "PRIVATE KEY" receipt-out');
  });

  it('verifies the source commit is an ancestor of protected main before any signing', () => {
    expect(wf).toContain('git merge-base --is-ancestor "$SRC" origin/main');
  });

  it('uploads only public material under the production artifact name', () => {
    expect(wf).toContain('name: production-receipt-v2');
    expect(wf).toContain('production-receipt.v2.json');
    expect(wf).toContain('trust-bundle.public.json');
  });

  it('production defaults: retention 30 days, applied_count 0 (fresh database)', () => {
    expect(wf).toMatch(/retention_days:[\s\S]{0,200}default:\s*'30'/);
    expect(wf).toMatch(/applied_count:[\s\S]{0,220}default:\s*'0'/);
  });

  // The one-approval mode (added 2026-12-05). The point of these is that the SAFER mode stays the
  // default and the publish steps cannot run unless it was explicitly chosen — a silent flip of
  // either would quietly drop the second human checkpoint from every production release.
  it('offers both receipt modes but DEFAULTS to the two-gate artifact-only path', () => {
    const block = wf.match(/receipt_mode:[\s\S]*?type: choice[\s\S]*?options:\n((?:\s+- \S+\n)+)/);
    expect(block).not.toBeNull();
    const options = (block?.[1] ?? '').match(/- (\S+)/g)?.map((o) => o.replace('- ', ''));
    expect(options).toEqual(['artifact-only', 'sign-and-publish']);
    expect(wf).toMatch(/receipt_mode:[\s\S]{0,1400}default:\s*artifact-only/);
  });

  it('gates EVERY publishing step on sign-and-publish, so artifact-only never publishes', () => {
    // Each publish-side step must carry the mode guard. Counting them together with the guards
    // catches a step added later without one.
    const guards = wf.split("if: inputs.receipt_mode == 'sign-and-publish'").length - 1;
    expect(guards).toBe(3);
    for (const step of [
      'Publish receipt (create-only) + anonymous read-back verification',
      'Assert no credential material in the evidence',
      'Upload sanitized publication evidence (public material only)',
    ]) {
      expect(wf).toMatch(
        new RegExp(`- name: ${step.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\s+if: inputs\\.receipt_mode == 'sign-and-publish'`),
      );
    }
  });

  it('publishes through the production-pinned CLI, never the staging one', () => {
    expect(wf).toContain('npx tsx scripts/ci/publish-production-receipt.ts');
    expect(wf).not.toMatch(/npx tsx scripts\/ci\/publish-receipt\.ts/);
    expect(wf).toContain('receipt-out/production-receipt.v2.json');
  });

  it('keeps the signing key out of the publishing step (it holds the S3 credential)', () => {
    // The key is referenced exactly once in the file (asserted above). Prove that single
    // reference sits BEFORE the publish step, i.e. in the signing step's own env.
    const keyAt = wf.indexOf('secrets.GBACKUP_RECEIPT_SIGNING_KEY_B64');
    const publishAt = wf.indexOf('- name: Publish receipt (create-only)');
    expect(keyAt).toBeGreaterThan(-1);
    expect(publishAt).toBeGreaterThan(-1);
    expect(keyAt).toBeLessThan(publishAt);
    // And the publish step's env carries the S3 credential, confirming the two are separated.
    expect(wf).toMatch(/- name: Publish receipt \(create-only\)[\s\S]*?GBACKUP_RECEIPT_S3_SECRET_ACCESS_KEY/);
  });
});
