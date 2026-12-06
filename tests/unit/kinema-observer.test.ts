import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KINEMA_ROOT_IDENTITY_FILE,
  KinemaReadOnlyAdapter,
  canonicalizeKinemaInventory,
} from '@/domain/kinema/read-only-adapter';

const roots: string[] = [];
const identityBytes = Buffer.from(`${JSON.stringify({
  schemaVersion: 1,
  bridgeId: 'kinema-local-v1',
  workspaceKey: 'cosmic-core',
  rootNonce: 'abcdef0123456789abcdef0123456789',
})}\n`, 'utf8');
const identitySha = hash(identityBytes);

function rootFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'kinema-observer-'));
  roots.push(root);
  writeFileSync(join(root, KINEMA_ROOT_IDENTITY_FILE), identityBytes);
  return root;
}

function writeAt(root: string, relativePath: string, bytes: string | Buffer): string {
  const path = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('KINEMA bounded discovery and completed-job observation', () => {
  it('discovers a deterministic, bounded inventory without returning file bytes', async () => {
    const root = rootFixture();
    writeAt(root, 'pilot/02_BIBLE/SOURCE_BIBLES/story.md', 'story');
    writeAt(root, 'pilot/02_BIBLE/SOURCE_BIBLES/world.txt', 'world');
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha });
    const result = await adapter.discoverFiles({ prefix: 'pilot' });

    expect(result.entries).toEqual([
      { relativePath: 'pilot/02_BIBLE/SOURCE_BIBLES/story.md', sizeBytes: 5, sha256: hash('story') },
      { relativePath: 'pilot/02_BIBLE/SOURCE_BIBLES/world.txt', sizeBytes: 5, sha256: hash('world') },
    ]);
    expect(result.totalBytes).toBe(10);
    expect(result.inventorySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result).not.toHaveProperty('bytes');
  });

  it('enforces file, depth, byte, and prefix bounds', async () => {
    const root = rootFixture();
    writeAt(root, 'pilot/a/one.md', '111');
    writeAt(root, 'pilot/a/two.md', '222');
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha });

    await expect(adapter.discoverFiles({ prefix: 'pilot', maxFiles: 1 })).rejects.toThrow('file limit');
    await expect(adapter.discoverFiles({ prefix: 'pilot', maxDepth: 0 })).rejects.toThrow('depth limit');
    await expect(adapter.discoverFiles({ prefix: 'pilot', maxTotalBytes: 5 })).rejects.toThrow('byte limit');
    await expect(adapter.discoverFiles({ prefix: 'work' })).rejects.toThrow('outside the allowlist');
  });

  it('rejects case-fold collisions independently of host filesystem behavior', () => {
    expect(() => canonicalizeKinemaInventory([
      { relativePath: 'output/Preview.mp4', sizeBytes: 1, sha256: 'a'.repeat(64) },
      { relativePath: 'output/preview.mp4', sizeBytes: 1, sha256: 'b'.repeat(64) },
    ])).toThrow('case-fold collision');
  });

  it('observes only the exact completed handoff and explicit report/output evidence', async () => {
    const root = rootFixture();
    const shotId = 'KC-S01E02-Sc1-01';
    const handoff = `${JSON.stringify({ contractVersion: 1, shotId })}\n`;
    writeAt(root, `jobs/completed/${shotId}.json`, handoff);
    writeAt(root, 'reports/shots/Sc1-01/SC1_01_BUILD.json', '{"status":"complete","frames":144}\n');
    writeAt(root, 'output/previews/Sc1-01.mp4', Buffer.from([0, 1, 2, 3]));
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha });

    const observation = await adapter.observeCompletedJob({
      shotId,
      expectedHandoffSha256: hash(handoff),
      evidencePaths: ['output/previews/Sc1-01.mp4', 'reports/shots/Sc1-01/SC1_01_BUILD.json'],
    });
    expect(observation.completedJob.sha256).toBe(hash(handoff));
    expect(observation.evidence.map((entry) => entry.relativePath)).toEqual([
      'output/previews/Sc1-01.mp4',
      'reports/shots/Sc1-01/SC1_01_BUILD.json',
    ]);
    expect(observation.observationSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fails closed on a moved handoff, truncated report, duplicate evidence, or disallowed evidence path', async () => {
    const root = rootFixture();
    const shotId = 'KC-S01E02-Sc1-01';
    const handoff = '{"contractVersion":1}\n';
    writeAt(root, `jobs/completed/${shotId}.json`, handoff);
    writeAt(root, 'reports/shots/Sc1-01/report.json', '{"truncated":');
    writeAt(root, 'pilot/source.md', 'source');
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha });

    await expect(adapter.observeCompletedJob({ shotId, expectedHandoffSha256: 'f'.repeat(64), evidencePaths: ['reports/shots/Sc1-01/report.json'] }))
      .rejects.toThrow('approved handoff hash');
    await expect(adapter.observeCompletedJob({ shotId, expectedHandoffSha256: hash(handoff), evidencePaths: ['reports/shots/Sc1-01/report.json'] }))
      .rejects.toThrow('truncated or invalid');
    await expect(adapter.observeCompletedJob({ shotId, expectedHandoffSha256: hash(handoff), evidencePaths: ['output/a.mp4', 'output/A.mp4'] }))
      .rejects.toThrow('collide');
    await expect(adapter.observeCompletedJob({ shotId, expectedHandoffSha256: hash(handoff), evidencePaths: ['pilot/source.md'] }))
      .rejects.toThrow('outside reports/output');
  });

  it('deterministically rejects a directory changed after enumeration', async () => {
    const root = rootFixture();
    writeAt(root, 'pilot/story.md', 'original');
    let injected = false;
    const adapter = new KinemaReadOnlyAdapter({
      rootPath: root,
      expectedRootIdentity: identitySha,
      testingHooks: {
        afterDirectoryListed(relativeDirectory) {
          if (relativeDirectory === 'pilot' && !injected) {
            injected = true;
            writeAt(root, 'pilot/late.md', 'late');
          }
        },
      },
    });
    await expect(adapter.discoverFiles({ prefix: 'pilot' })).rejects.toThrow('directory changed during discovery');
  });

  it('deterministically rejects evidence changed after its initial file identity check', async () => {
    const root = rootFixture();
    const shotId = 'KC-S01E02-Sc1-01';
    const handoff = '{"contractVersion":1}\n';
    const reportPath = 'reports/shots/Sc1-01/report.json';
    writeAt(root, `jobs/completed/${shotId}.json`, handoff);
    writeAt(root, reportPath, '{"status":"complete"}\n');
    let injected = false;
    const adapter = new KinemaReadOnlyAdapter({
      rootPath: root,
      expectedRootIdentity: identitySha,
      testingHooks: {
        afterFileStat(relativePath) {
          if (relativePath === reportPath && !injected) {
            injected = true;
            writeAt(root, reportPath, '{"status":"changed-after-stat"}\n');
          }
        },
      },
    });
    await expect(adapter.observeCompletedJob({
      shotId,
      expectedHandoffSha256: hash(handoff),
      evidencePaths: [reportPath],
    })).rejects.toThrow('source changed while it was being read');
  });
});

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
