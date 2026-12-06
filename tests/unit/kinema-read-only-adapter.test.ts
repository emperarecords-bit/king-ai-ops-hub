import { createHash } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KINEMA_MAX_READ_BYTES,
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
const identitySha = createHash('sha256').update(identityBytes).digest('hex');

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'kinema-read-only-'));
  roots.push(root);
  writeFileSync(join(root, KINEMA_ROOT_IDENTITY_FILE), identityBytes);
  return root;
}

function writeAt(root: string, relativePath: string, body: string): string {
  const path = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('KINEMA read-only adapter against disposable fixtures', () => {
  it('verifies the root sentinel and reads an allowlisted source with evidence', async () => {
    const root = fixtureRoot();
    writeAt(root, 'pilot/02_BIBLE/SOURCE_BIBLES/story.md', 'canon');
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha });

    await expect(adapter.verifyRoot()).resolves.toEqual({
      bridgeId: 'kinema-local-v1', workspaceKey: 'cosmic-core', rootIdentity: identitySha,
    });
    await expect(adapter.readFile('pilot/02_BIBLE/SOURCE_BIBLES/story.md')).resolves.toEqual(expect.objectContaining({
      relativePath: 'pilot/02_BIBLE/SOURCE_BIBLES/story.md',
      rootIdentity: identitySha,
      sizeBytes: 5,
      sha256: createHash('sha256').update('canon').digest('hex'),
      bytes: Buffer.from('canon'),
    }));
  });

  it('fails before returning data when root identity is missing, malformed, or changed', async () => {
    const root = fixtureRoot();
    writeAt(root, 'pilot/story.md', 'canon');
    await expect(new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: 'a'.repeat(64) }).readFile('pilot/story.md'))
      .rejects.toThrow('root identity mismatch');

    writeFileSync(join(root, KINEMA_ROOT_IDENTITY_FILE), '{"workspaceKey":"cosmic-core"}\n');
    await expect(new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha }).verifyRoot())
      .rejects.toThrow('does not match the bridge contract');

    rmSync(join(root, KINEMA_ROOT_IDENTITY_FILE));
    await expect(new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha }).verifyRoot()).rejects.toThrow();
  });

  it.each([
    'jobs/pending/KC-S01E02-Sc1-01.json',
    'work/Sc1-01/Sc1-01_work_v001.blend',
    '../outside.txt',
    'C:/outside.txt',
    'pilot\\story.md',
  ])('refuses path outside the read capability: %s', async (relativePath) => {
    const root = fixtureRoot();
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha });
    await expect(adapter.readFile(relativePath)).rejects.toThrow('outside the allowlist');
  });

  it('rejects a junction or symlink before following it', async () => {
    const root = fixtureRoot();
    const outside = mkdtempSync(join(tmpdir(), 'kinema-outside-'));
    roots.push(outside);
    writeAt(outside, 'secret.md', 'outside');
    mkdirSync(join(root, 'pilot'), { recursive: true });
    try {
      symlinkSync(outside, join(root, 'pilot', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha });
    await expect(adapter.readFile('pilot/linked/secret.md')).rejects.toThrow('link or reparse boundary');
  });

  it('rejects a junction in the configured root chain before sentinel access', async () => {
    const container = mkdtempSync(join(tmpdir(), 'kinema-root-chain-'));
    const target = mkdtempSync(join(tmpdir(), 'kinema-root-target-'));
    roots.push(container, target);
    const actualRoot = join(target, 'root');
    mkdirSync(actualRoot);
    writeFileSync(join(actualRoot, KINEMA_ROOT_IDENTITY_FILE), identityBytes);
    const linkedParent = join(container, 'linked-parent');
    try {
      symlinkSync(target, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const adapter = new KinemaReadOnlyAdapter({ rootPath: join(linkedParent, 'root'), expectedRootIdentity: identitySha });
    await expect(adapter.verifyRoot()).rejects.toThrow('root chain contains a link or reparse boundary');
  });

  it('rejects a hard-linked file that could alias data outside the root', async () => {
    const root = fixtureRoot();
    const outside = mkdtempSync(join(tmpdir(), 'kinema-hardlink-'));
    roots.push(outside);
    const source = writeAt(outside, 'outside.md', 'outside');
    const target = join(root, 'pilot', 'alias.md');
    mkdirSync(dirname(target), { recursive: true });
    try {
      linkSync(source, target);
    } catch {
      return;
    }
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha });
    await expect(adapter.readFile('pilot/alias.md')).rejects.toThrow('hard-link count');
  });

  it('enforces bounded reads and unavailable-root behavior', async () => {
    const root = fixtureRoot();
    writeAt(root, 'output/preview.txt', '12345');
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha, maxReadBytes: 4 });
    await expect(adapter.readFile('output/preview.txt')).rejects.toThrow('read limit');
    expect(() => new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha, maxReadBytes: KINEMA_MAX_READ_BYTES + 1 })).toThrow('read limit');

    const missing = join(root, 'missing');
    await expect(new KinemaReadOnlyAdapter({ rootPath: missing, expectedRootIdentity: identitySha }).verifyRoot()).rejects.toThrow();
  });

  it('supports only injected exact pilot prefixes and permits the approved four-segment geometry', async () => {
    const root = fixtureRoot();
    const prefix = 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/07_VISUAL_REFERENCE';
    writeAt(root, `${prefix}/characters/reference.png`, 'png');
    const adapter = new KinemaReadOnlyAdapter({
      rootPath: root,
      expectedRootIdentity: identitySha,
      approvedReadPrefixes: [prefix],
    });

    const result = await adapter.discoverFiles({
      prefix,
      maxEntries: 2,
      maxFiles: 1,
      maxDepth: 4,
      maxPathSegments: 4,
      maxTotalBytes: 3,
    });
    expect(result.entriesVisited).toBe(2);
    expect(result.entries).toEqual([expect.objectContaining({ relativePath: `${prefix}/characters/reference.png` })]);
    await expect(adapter.readFile('pilot/story.md')).rejects.toThrow('outside the allowlist');
  });

  it('fails closed on pilot entry, path-segment, collision, and overlap policy violations', async () => {
    const root = fixtureRoot();
    const prefix = 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/07_VISUAL_REFERENCE';
    writeAt(root, `${prefix}/characters/reference.png`, 'png');
    const adapter = new KinemaReadOnlyAdapter({ rootPath: root, expectedRootIdentity: identitySha, approvedReadPrefixes: [prefix] });

    await expect(adapter.discoverFiles({ prefix, maxEntries: 1 })).rejects.toThrow('entry limit');
    await expect(adapter.discoverFiles({ prefix, maxPathSegments: 3 })).rejects.toThrow('path-segment limit');
    expect(() => new KinemaReadOnlyAdapter({
      rootPath: root,
      expectedRootIdentity: identitySha,
      approvedReadPrefixes: [prefix, prefix.toLocaleLowerCase('en-US')],
    })).toThrow('collide');
    expect(() => new KinemaReadOnlyAdapter({
      rootPath: root,
      expectedRootIdentity: identitySha,
      approvedReadPrefixes: [prefix, `${prefix}/characters`],
    })).toThrow('overlap');
  });

  it('contains no process-launch or filesystem-write implementation', () => {
    const source = readFileSync(join(process.cwd(), 'src/domain/kinema/read-only-adapter.ts'), 'utf8');
    expect(source).not.toMatch(/node:child_process|\bspawn(?:Sync)?\b|\bexec(?:File|Sync)?\b|\bwriteFile(?:Sync)?\b|\bmkdir(?:Sync)?\b/);
  });

  it('refuses fault-injection hooks outside the test environment', () => {
    const root = fixtureRoot();
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect(() => new KinemaReadOnlyAdapter({
        rootPath: root,
        expectedRootIdentity: identitySha,
        testingHooks: { afterDirectoryListed() {} },
      })).toThrow('test-only');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
