import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  KINEMA_INVENTORY_MAX_REPORT_BYTES,
  buildKinemaInventoryChangeReport,
  createKinemaInventorySnapshot,
  parseKinemaInventoryChangeReport,
  serializeKinemaInventoryChangeReport,
  submitKinemaInventoryReport,
  type KinemaInventoryChangeReport,
  type KinemaInventoryReportReceiver,
  type KinemaInventoryReportReceipt,
} from '@/domain/kinema/inventory-reporting';
import {
  KINEMA_ROOT_IDENTITY_FILE,
  KinemaReadOnlyAdapter,
} from '@/domain/kinema/read-only-adapter';

const roots: string[] = [];
const identityBytes = Buffer.from(`${JSON.stringify({
  schemaVersion: 1,
  bridgeId: 'kinema-local-v1',
  workspaceKey: 'cosmic-core',
  rootNonce: '0123456789abcdef0123456789abcdef',
})}\n`, 'utf8');
const identitySha256 = sha256(identityBytes);

class MockHubReceiver implements KinemaInventoryReportReceiver {
  readonly bodies: Uint8Array[] = [];

  async receive(body: Uint8Array): Promise<KinemaInventoryReportReceipt> {
    this.bodies.push(Buffer.from(body));
    const parsed = parseKinemaInventoryChangeReport(body);
    if (!parsed.ok) throw new Error(`mock receiver rejected ${parsed.code}`);
    return { schemaVersion: 1, accepted: true, reportSha256: parsed.value.reportSha256 };
  }
}

function rootFixture(identity = identityBytes): string {
  const root = mkdtempSync(join(resolve(tmpdir()), `kinema-inventory-${randomUUID()}-`));
  roots.push(root);
  if (process.platform === 'win32') expect(root.toLocaleLowerCase('en-US').startsWith('c:\\')).toBe(true);
  writeFileSync(join(root, KINEMA_ROOT_IDENTITY_FILE), identity);
  return root;
}

function writeAt(root: string, relativePath: string, bytes: string | Buffer): string {
  const path = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

function adapter(root: string, rootIdentity = identitySha256): KinemaReadOnlyAdapter {
  return new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: rootIdentity });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('KINEMA Gate 4A deterministic inventory reporting', () => {
  it('builds the same bounded initial report regardless of evidence order', async () => {
    const root = rootFixture();
    writeAt(root, 'pilot/story.md', 'story');
    writeAt(root, 'assets/reference.png', Buffer.from([1, 2, 3]));
    const readOnly = adapter(root);
    const pilot = await readOnly.discoverFiles({ prefix: 'pilot' });
    const assets = await readOnly.discoverFiles({ prefix: 'assets' });

    const first = createKinemaInventorySnapshot([pilot, assets]);
    const second = createKinemaInventorySnapshot([assets, pilot]);
    expect(second).toEqual(first);

    const report = buildKinemaInventoryChangeReport(null, first);
    expect(report).toMatchObject({
      previousInventorySha256: null,
      currentInventorySha256: first.inventorySha256,
      added: { count: 2 },
      modified: { count: 0 },
      removed: { count: 0 },
      unchanged: { count: 0 },
    });
    const body = serializeKinemaInventoryChangeReport(report);
    expect(body.byteLength).toBeLessThanOrEqual(KINEMA_INVENTORY_MAX_REPORT_BYTES);
    expect(Buffer.from(body).toString('utf8')).not.toContain('story.md');
    expect(Buffer.from(body).toString('utf8')).not.toContain('reference.png');
    expect(parseKinemaInventoryChangeReport(body)).toEqual({ ok: true, value: report });
  });

  it('reports deterministic added, modified, removed, and unchanged counts and hashes', async () => {
    const root = rootFixture();
    writeAt(root, 'pilot/unchanged.md', 'same');
    writeAt(root, 'pilot/modified.md', 'before');
    const removedPath = writeAt(root, 'pilot/removed.md', 'removed');
    const readOnly = adapter(root);
    const previousEvidence = await readOnly.discoverFiles({ prefix: 'pilot' });
    const previous = createKinemaInventorySnapshot([previousEvidence]);

    writeAt(root, 'pilot/modified.md', 'after-with-new-size');
    rmSync(removedPath);
    writeAt(root, 'pilot/added.md', 'added');
    const currentEvidence = await readOnly.discoverFiles({ prefix: 'pilot' });
    const current = createKinemaInventorySnapshot([currentEvidence]);
    const report = buildKinemaInventoryChangeReport(previous, current);

    expect(report.previousInventorySha256).toBe(previous.inventorySha256);
    expect(report.currentInventorySha256).toBe(current.inventorySha256);
    expect(report.added.count).toBe(1);
    expect(report.modified.count).toBe(1);
    expect(report.removed.count).toBe(1);
    expect(report.unchanged.count).toBe(1);
    for (const group of [report.added, report.modified, report.removed, report.unchanged]) {
      expect(group.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(buildKinemaInventoryChangeReport(previous, current)).toEqual(report);
    expect(JSON.stringify(report)).not.toMatch(/unchanged\.md|modified\.md|removed\.md|added\.md|before|after-with-new-size/);
  });

  it('submits canonical bytes only to an injected in-memory mock receiver', async () => {
    const root = rootFixture();
    writeAt(root, 'pilot/source.md', 'source');
    const evidence = await adapter(root).discoverFiles({ prefix: 'pilot' });
    const receiver = new MockHubReceiver();

    const result = await submitKinemaInventoryReport({ previous: null, currentEvidence: [evidence], receiver });
    expect(receiver.bodies).toHaveLength(1);
    expect(result.receipt).toEqual({ schemaVersion: 1, accepted: true, reportSha256: result.report.reportSha256 });
    expect(parseKinemaInventoryChangeReport(receiver.bodies[0]!)).toEqual({ ok: true, value: result.report });
  });

  it('fails closed on tampered evidence, snapshots, roots, receipts, and payloads', async () => {
    const root = rootFixture();
    writeAt(root, 'pilot/source.md', 'source');
    const evidence = await adapter(root).discoverFiles({ prefix: 'pilot' });
    expect(() => createKinemaInventorySnapshot([{ ...evidence, inventorySha256: 'a'.repeat(64) }]))
      .toThrow('evidence digest');
    expect(() => createKinemaInventorySnapshot([{ ...evidence, totalBytes: evidence.totalBytes + 1 }]))
      .toThrow('evidence digest');
    expect(() => createKinemaInventorySnapshot([{ ...evidence, entriesVisited: 0 }]))
      .toThrow('evidence digest');

    const snapshot = createKinemaInventorySnapshot([evidence]);
    const tampered = { ...snapshot, entries: snapshot.entries.map((entry) => ({ ...entry, sizeBytes: entry.sizeBytes + 1 })) };
    expect(() => buildKinemaInventoryChangeReport(tampered, snapshot)).toThrow('snapshot digest');

    const otherIdentityBytes = Buffer.from(`${JSON.stringify({
      schemaVersion: 1,
      bridgeId: 'kinema-local-v1',
      workspaceKey: 'cosmic-core',
      rootNonce: 'abcdef0123456789abcdef0123456789',
    })}\n`, 'utf8');
    const otherRoot = rootFixture(otherIdentityBytes);
    writeAt(otherRoot, 'assets/other.png', 'other');
    const otherEvidence = await adapter(otherRoot, sha256(otherIdentityBytes)).discoverFiles({ prefix: 'assets' });
    expect(() => createKinemaInventorySnapshot([evidence, otherEvidence])).toThrow('root identities');

    const badReceiver: KinemaInventoryReportReceiver = {
      async receive(): Promise<KinemaInventoryReportReceipt> {
        return { schemaVersion: 1, accepted: true, reportSha256: 'f'.repeat(64) };
      },
    };
    await expect(submitKinemaInventoryReport({ previous: null, currentEvidence: [evidence], receiver: badReceiver }))
      .rejects.toThrow('invalid receipt');
    expect(parseKinemaInventoryChangeReport(new Uint8Array(KINEMA_INVENTORY_MAX_REPORT_BYTES + 1))).toEqual({ ok: false, code: 'oversized' });
    expect(parseKinemaInventoryChangeReport(Buffer.from('{"bad":true}\n'))).toEqual({ ok: false, code: 'malformed' });
  });

  it('rejects non-canonical or digest-altered report bodies', async () => {
    const root = rootFixture();
    writeAt(root, 'pilot/source.md', 'source');
    const evidence = await adapter(root).discoverFiles({ prefix: 'pilot' });
    const snapshot = createKinemaInventorySnapshot([evidence]);
    const report = buildKinemaInventoryChangeReport(null, snapshot);
    const pretty = Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
    expect(parseKinemaInventoryChangeReport(pretty)).toEqual({ ok: false, code: 'malformed' });
    const { reportSha256, ...reportWithoutDigest } = report;
    const reordered = Buffer.from(`${JSON.stringify({ reportSha256, ...reportWithoutDigest })}\n`, 'utf8');
    expect(parseKinemaInventoryChangeReport(reordered)).toEqual({ ok: false, code: 'malformed' });
    const altered: KinemaInventoryChangeReport = { ...report, reportSha256: '0'.repeat(64) };
    expect(() => serializeKinemaInventoryChangeReport(altered)).toThrow('digest');
  });

  it('contains no network, credential, process-launch, or filesystem-write implementation', () => {
    const source = readFileSync(join(process.cwd(), 'src/domain/kinema/inventory-reporting.ts'), 'utf8');
    expect(source).not.toMatch(/node:(?:net|https|http|tls|child_process|fs)|\b(?:fetch|spawn|execFile|writeFile|appendFile|rename|unlink|mkdir)\b/);
    expect(source).not.toMatch(/[Ee]:\\|credential|authorization/i);
  });
});

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
