import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REAL_ROOT_PILOT_PREFIXES,
  assertKinemaManifestsRemainOff,
  configuredRootPathSha256,
  isDirectPilotExecution,
  parseRealRootPilotArguments,
  runRealRootReadOnlyPilot,
  withPilotTimeout,
} from '../../scripts/kinema/real-root-read-only-pilot';

const roots: string[] = [];
const identityBytes = Buffer.from(`${JSON.stringify({
  schemaVersion: 1,
  bridgeId: 'kinema-local-v1',
  workspaceKey: 'cosmic-core',
  rootNonce: '0123456789abcdef'.repeat(4),
})}${' '.repeat(17)}\n`, 'utf8');
const identitySha256 = createHash('sha256').update(identityBytes).digest('hex');

function fixtureRoot(options: { readonly omitBible?: boolean } = {}): string {
  const root = join(resolve(tmpdir()), `kinema-real-root-pilot-${randomUUID()}`);
  roots.push(root);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'KINEMA_ROOT_IDENTITY.json'), identityBytes);
  writeAt(root, `${REAL_ROOT_PILOT_PREFIXES[0].path}/screenplay.md`, 'screenplay');
  for (let index = 1; index <= (options.omitBible ? 4 : 5); index += 1) {
    writeAt(root, `${REAL_ROOT_PILOT_PREFIXES[1].path}/bible-${index}.md`, `bible-${index}`);
  }
  const groups = [4, 4, 4, 3];
  groups.forEach((count, groupIndex) => {
    for (let fileIndex = 1; fileIndex <= count; fileIndex += 1) {
      writeAt(root, `${REAL_ROOT_PILOT_PREFIXES[2].path}/group-${groupIndex + 1}/reference-${fileIndex}.png`, Buffer.from([groupIndex, fileIndex]));
    }
  });
  return root;
}

function writeAt(root: string, relativePath: string, bytes: string | Buffer): void {
  const path = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function runPowerShellPilot(root: string) {
  const windowsAppsPwsh = join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'pwsh.exe');
  const pwsh = existsSync(windowsAppsPwsh) ? windowsAppsPwsh : 'pwsh.exe';
  const entrypoint = join(process.cwd(), 'scripts/kinema/run-real-root-read-only-pilot.ps1');
  return spawnSync(pwsh, [
    '-NoProfile',
    '-File', entrypoint,
    '-ConfirmRealRootReadOnlyPilot',
    '-RootPath', root,
    '-ExpectedRootPathSha256', configuredRootPathSha256(root),
    '-ExpectedRootIdentity', identitySha256,
  ], {
    cwd: resolve(tmpdir()),
    encoding: 'utf8',
    timeout: 70_000,
    windowsHide: true,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Gate 3A real-root read-only pilot against disposable fixtures', () => {
  it('requires the explicit confirmation and all immutable root bindings', () => {
    const args = ['--confirm-real-root-read-only-pilot', '--root', 'C:\\safe', '--expected-root-path-sha256', 'a'.repeat(64), '--expected-root-identity', 'b'.repeat(64)];
    expect(parseRealRootPilotArguments(args)).toEqual({
      rootPath: 'C:\\safe',
      expectedRootPathSha256: 'a'.repeat(64),
      expectedRootIdentity: 'b'.repeat(64),
    });
    expect(() => parseRealRootPilotArguments(args.slice(1))).toThrow('confirmation');
    expect(() => parseRealRootPilotArguments([...args, '--unknown'])).toThrow('unknown');
  });

  it('keeps both KINEMA manifests OFF without modifying them', async () => {
    await expect(assertKinemaManifestsRemainOff()).resolves.toBeUndefined();
    const transport = JSON.parse(readFileSync(join(process.cwd(), 'config/kinema/windows-host-transport.manifest.json'), 'utf8'));
    const bridge = JSON.parse(readFileSync(join(process.cwd(), 'config/kinema/bridge.manifest.json'), 'utf8'));
    expect(transport).toMatchObject({ enabled: false, transport: { pollingEnabled: false, reportingEnabled: false } });
    expect(Object.values(transport.capabilities).every((value) => value === false)).toBe(true);
    expect(bridge.enabled).toBe(false);
    expect(Object.values(bridge.capabilities).every((value) => value === false)).toBe(true);
  });

  it('produces bounded, content-free evidence for the exact owner-approved geometry', async () => {
    const root = fixtureRoot();
    const summary = await runRealRootReadOnlyPilot({
      rootPath: root,
      expectedRootPathSha256: configuredRootPathSha256(root),
      expectedRootIdentity: identitySha256,
    });

    expect(summary.result).toBe('passed');
    expect(summary.scan).toMatchObject({
      directoriesVisited: 4,
      filesObserved: 21,
      classifications: { rootIdentityV1: 1, markdown: 6, png: 15, completedJobV1: 0, reportJsonObject: 0, unknownJson: 0 },
    });
    expect(summary.scan.prefixes.map((prefix) => prefix.entriesVisited)).toEqual([1, 5, 19]);
    expect(summary.scan.observedFiles).toHaveLength(21);
    expect(summary.scan.observedFiles.every((entry) => /^[0-9a-f]{64}$/.test(entry.relativePathSha256))).toBe(true);
    const output = JSON.stringify(summary);
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    expect(output).not.toContain(root);
    expect(output).not.toContain('screenplay');
    expect(output).not.toContain('rootNonce');
  });

  it('permits the four-segment visual-reference path without an off-by-one rejection', async () => {
    const root = fixtureRoot();
    const summary = await runRealRootReadOnlyPilot({
      rootPath: root,
      expectedRootPathSha256: configuredRootPathSha256(root),
      expectedRootIdentity: identitySha256,
    });
    expect(summary.result).toBe('passed');
    expect(summary.scan.classifications.png).toBe(15);
  });

  it.runIf(process.platform === 'win32')('runs the actual PowerShell entrypoint against an exact disposable C: fixture', () => {
    const root = fixtureRoot();
    expect(identityBytes).toHaveLength(174);
    expect(resolve(root).toLocaleLowerCase('en-US').startsWith('c:\\')).toBe(true);
    const result = runPowerShellPilot(root);

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const summary = JSON.parse(result.stdout) as { result: string; scan: { prefixes: { entriesVisited: number }[] } };
    expect(summary.result).toBe('passed');
    expect(summary.scan.prefixes.map((prefix) => prefix.entriesVisited)).toEqual([1, 5, 19]);
  }, 80_000);

  it.runIf(process.platform === 'win32')('preserves a valid bounded blocked summary from the real child runner', () => {
    const root = fixtureRoot();
    const screenplay = join(root, ...REAL_ROOT_PILOT_PREFIXES[0].path.split('/'), 'screenplay.md');
    linkSync(screenplay, join(root, 'outside-approved-prefix-hard-link.md'));
    const result = runPowerShellPilot(root);

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    const summary = JSON.parse(result.stdout) as { result: string; rejectedAnomalies: { code: string }[] };
    expect(summary.result).toBe('blocked');
    expect(summary.rejectedAnomalies).toEqual([expect.objectContaining({ code: 'hard_link' })]);
  }, 80_000);

  it.runIf(process.platform === 'win32')('matches direct execution when only the Windows file-URL drive casing differs', () => {
    const entry = join(process.cwd(), 'scripts/kinema/real-root-read-only-pilot.ts');
    const entryUrl = pathToFileURL(resolve(entry)).href;
    const driveCaseVariant = entryUrl.replace(/^file:\/\/\/([a-z]):/i, (_match, drive: string) => (
      `file:///${drive === drive.toLocaleLowerCase('en-US') ? drive.toLocaleUpperCase('en-US') : drive.toLocaleLowerCase('en-US')}:`
    ));
    expect(driveCaseVariant).not.toBe(entryUrl);
    expect(isDirectPilotExecution(driveCaseVariant, entry, 'win32')).toBe(true);
    expect(isDirectPilotExecution(driveCaseVariant, entry, 'linux')).toBe(false);
  });

  it('blocks an incomplete inventory and emits only an enumerated anomaly', async () => {
    const root = fixtureRoot({ omitBible: true });
    const summary = await runRealRootReadOnlyPilot({
      rootPath: root,
      expectedRootPathSha256: configuredRootPathSha256(root),
      expectedRootIdentity: identitySha256,
    });
    expect(summary.result).toBe('blocked');
    expect(summary.rejectedAnomalies).toEqual([{ code: 'inventory_geometry', relativePathSha256: null, count: 1 }]);
    expect(JSON.stringify(summary)).not.toContain(root);
  });

  it('requires the owner-approved 64-character root nonce contract', async () => {
    const root = fixtureRoot();
    const invalidIdentityBytes = Buffer.from(`${JSON.stringify({
      schemaVersion: 1,
      bridgeId: 'kinema-local-v1',
      workspaceKey: 'cosmic-core',
      rootNonce: '0123456789abcdef'.repeat(2),
    })}\n`, 'utf8');
    writeFileSync(join(root, 'KINEMA_ROOT_IDENTITY.json'), invalidIdentityBytes);
    const summary = await runRealRootReadOnlyPilot({
      rootPath: root,
      expectedRootPathSha256: configuredRootPathSha256(root),
      expectedRootIdentity: createHash('sha256').update(invalidIdentityBytes).digest('hex'),
    });
    expect(summary.result).toBe('blocked');
    expect(summary.rejectedAnomalies[0]?.code).toBe('sentinel_invalid');
  });

  it('binds root identity to the raw sentinel bytes, not canonical field values', async () => {
    const root = fixtureRoot();
    const semanticallyEquivalentBytes = Buffer.from(`${JSON.stringify({
      schemaVersion: 1,
      bridgeId: 'kinema-local-v1',
      workspaceKey: 'cosmic-core',
      rootNonce: '0123456789abcdef'.repeat(4),
    })}${' '.repeat(16)}\r\n`, 'utf8');
    expect(semanticallyEquivalentBytes).toHaveLength(174);
    writeFileSync(join(root, 'KINEMA_ROOT_IDENTITY.json'), semanticallyEquivalentBytes);
    const summary = await runRealRootReadOnlyPilot({
      rootPath: root,
      expectedRootPathSha256: configuredRootPathSha256(root),
      expectedRootIdentity: identitySha256,
    });
    expect(summary.result).toBe('blocked');
    expect(summary.rejectedAnomalies[0]?.code).toBe('sentinel_invalid');
  });

  it('binds the configured root path and enforces a bounded timeout', async () => {
    const root = fixtureRoot();
    const mismatch = await runRealRootReadOnlyPilot({
      rootPath: root,
      expectedRootPathSha256: 'f'.repeat(64),
      expectedRootIdentity: identitySha256,
    });
    expect(mismatch.rejectedAnomalies[0]?.code).toBe('root_path_mismatch');
    await expect(withPilotTimeout(new Promise<never>(() => {}), 5, 'test operation')).rejects.toThrow('bounded timeout');
  });

  it('contains no host mutation, network, generic child-process, service, task, or ACL command path', () => {
    const runner = readFileSync(join(process.cwd(), 'scripts/kinema/real-root-read-only-pilot.ts'), 'utf8');
    const entrypoint = readFileSync(join(process.cwd(), 'scripts/kinema/run-real-root-read-only-pilot.ps1'), 'utf8');
    expect(runner).not.toMatch(/node:child_process|node:net|node:https|\b(?:writeFile|appendFile|rename|unlink|rm|mkdir)\b/);
    expect(entrypoint).not.toMatch(/\b(?:icacls|Set-Acl|Start-Process|Invoke-Expression|New-Service|Register-ScheduledTask|New-NetFirewallRule|Import-PfxCertificate)\b/i);
    expect(`${runner}\n${entrypoint}`).not.toMatch(/[Ee]:\\COSMIC_THRONES_TRANSFER/);
    expect(entrypoint).toContain('[System.Diagnostics.ProcessStartInfo]::new()');
    expect(entrypoint).toContain('$process.WaitForExit(60000)');
  });
});
