import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DisposableKinemaHostStateStore,
  isForbiddenWindowsTempDrive,
  validateDisposableRehearsalRoot,
} from '@/domain/kinema/disposable-host-state';
import type { KinemaHostDurableState } from '@/domain/kinema/outbound-host-client';
import { KinemaReadOnlyAdapter } from '@/domain/kinema/read-only-adapter';
import {
  assertLoopbackOnly,
  canonicalWindowsFileIdentity,
  isExpectedWindowsSharingViolation,
  parseDisposableRehearsalArguments,
  requireProtocolRejection,
  verifyExclusiveLockFixture,
} from '../../scripts/kinema/disposable-host-rehearsal';

const roots: string[] = [];

function rehearsalRoot(): string {
  const root = join(resolve(tmpdir()), `kinema-rehearsal-${randomUUID()}`);
  mkdirSync(root);
  roots.push(root);
  return root;
}

function pendingState(): KinemaHostDurableState {
  return {
    lastAcceptedSequence: 0,
    lastHubReceiptId: null,
    consecutiveFailures: 1,
    pending: {
      protocolVersion: 1,
      bridgeId: 'kinema-local-v1',
      workspaceKey: 'cosmic-core',
      credentialId: '11111111-1111-4111-8111-111111111111',
      hostInstanceId: '22222222-2222-4222-8222-222222222222',
      sequence: 1,
      requestId: '33333333-3333-4333-8333-333333333333',
      sentAt: '2026-12-06T12:00:00.000Z',
      kind: 'poll',
      payload: {
        hostVersion: '1.0.0',
        supportedProtocolVersions: [1],
        installedContractSha256: 'a'.repeat(64),
        lastHubReceiptId: null,
        capabilities: {
          indexSources: false,
          observeCompletedJobs: false,
          ingestRenderEvidence: false,
          stageHandoffs: false,
          launchProcesses: false,
          launchBlender: false,
        },
      },
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('disposable KINEMA state journal', () => {
  it('accepts only one direct kinema-rehearsal-UUID child of the resolved temp root', async () => {
    const root = rehearsalRoot();
    const paths = await validateDisposableRehearsalRoot({ rehearsalRoot: root });
    expect(paths.rehearsalRoot.toLocaleLowerCase('en-US')).toBe(resolve(root).toLocaleLowerCase('en-US'));
    expect(paths.stateDirectory.toLocaleLowerCase('en-US')).toBe(join(resolve(root), 'state').toLocaleLowerCase('en-US'));

    const wrong = join(resolve(tmpdir()), `other-${randomUUID()}`);
    mkdirSync(wrong);
    roots.push(wrong);
    await expect(validateDisposableRehearsalRoot({ rehearsalRoot: wrong })).rejects.toThrow(/direct kinema-rehearsal-UUID child/);
  });

  it('rejects E: as a Windows temp drive without touching it', () => {
    expect(isForbiddenWindowsTempDrive('E:\\Temp', 'win32')).toBe(true);
    expect(isForbiddenWindowsTempDrive('e:\\Temp', 'win32')).toBe(true);
    expect(isForbiddenWindowsTempDrive('C:\\Temp', 'win32')).toBe(false);
    expect(isForbiddenWindowsTempDrive('/tmp', 'linux')).toBe(false);
  });

  it('round-trips the exact pending envelope through an append-only canonical journal', async () => {
    const root = rehearsalRoot();
    const store = await DisposableKinemaHostStateStore.open({ rehearsalRoot: root });
    await expect(store.load()).resolves.toEqual({
      lastAcceptedSequence: 0,
      lastHubReceiptId: null,
      pending: null,
      consecutiveFailures: 0,
    });
    const state = pendingState();
    await store.save(state);
    await expect(store.load()).resolves.toEqual(state);

    const recovered: KinemaHostDurableState = {
      lastAcceptedSequence: 1,
      lastHubReceiptId: '44444444-4444-4444-8444-444444444444',
      pending: null,
      consecutiveFailures: 0,
    };
    await store.save(recovered);
    await expect(store.load()).resolves.toEqual(recovered);
    expect(readFileSync(join(root, 'state', 'state-00000001.json'), 'utf8')).not.toContain('authorization');
  });

  it('recovers the last committed generation when a crash leaves only a temporary file', async () => {
    const root = rehearsalRoot();
    const store = await DisposableKinemaHostStateStore.open({ rehearsalRoot: root });
    const state = pendingState();
    await store.save(state);
    writeFileSync(join(root, 'state', `.state-00000002-${randomUUID()}.tmp`), '{partial');
    await expect(store.load()).resolves.toEqual(state);
  });

  it('fails closed on a corrupt newest committed generation or unexpected state file', async () => {
    const root = rehearsalRoot();
    const store = await DisposableKinemaHostStateStore.open({ rehearsalRoot: root });
    await store.save(pendingState());
    writeFileSync(join(root, 'state', 'state-00000001.json'), '{"corrupt":true}\n');
    await expect(store.load()).rejects.toThrow();

    const root2 = rehearsalRoot();
    const store2 = await DisposableKinemaHostStateStore.open({ rehearsalRoot: root2 });
    writeFileSync(join(root2, 'state', 'unexpected.txt'), 'no');
    await expect(store2.load()).rejects.toThrow(/unexpected file/);
  });

  it('rejects a rehearsal root reached through a symlink or junction', async () => {
    const target = rehearsalRoot();
    const alias = join(resolve(tmpdir()), `kinema-rehearsal-${randomUUID()}`);
    try {
      symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // Host cannot create even a disposable test link; production path still rejects links.
    }
    roots.push(alias);
    await expect(validateDisposableRehearsalRoot({ rehearsalRoot: alias })).rejects.toThrow(/reparse boundary/);
  });

  it('rejects an out-of-sequence pending envelope before writing a state file', async () => {
    const root = rehearsalRoot();
    const store = await DisposableKinemaHostStateStore.open({ rehearsalRoot: root });
    const bad = pendingState();
    await expect(store.save({ ...bad, lastAcceptedSequence: 4 })).rejects.toThrow(/next sequence/);
  });
});

describe('disposable rehearsal execution gates', () => {
  const root = resolve(tmpdir(), 'kinema-rehearsal-11111111-1111-4111-8111-111111111111');
  const pfx = join(root, 'tls', 'loopback.pfx');
  const ca = join(root, 'tls', 'loopback-ca.pem');

  it('requires explicit confirmation and all absolute paths', () => {
    expect(() => parseDisposableRehearsalArguments(['--root', root, '--pfx', pfx, '--ca', ca])).toThrow(/explicit/);
    expect(() => parseDisposableRehearsalArguments([
      '--confirm-disposable-rehearsal', '--root', root, '--pfx', pfx, '--ca', ca,
    ])).not.toThrow();
    expect(() => parseDisposableRehearsalArguments([
      '--confirm-disposable-rehearsal', '--root', root, '--pfx', pfx, '--ca', ca, '--listen', '0.0.0.0',
    ])).toThrow(/unknown/);
  });

  it('accepts loopback peers only', () => {
    expect(() => assertLoopbackOnly('127.0.0.1')).not.toThrow();
    expect(() => assertLoopbackOnly('::ffff:127.0.0.1')).not.toThrow();
    expect(() => assertLoopbackOnly('0.0.0.0')).toThrow(/non-loopback/);
    expect(() => assertLoopbackOnly('::1')).toThrow(/non-loopback/);
  });

  it('requires an explicit Windows sharing-violation error for the exclusive-lock proof', () => {
    expect(isExpectedWindowsSharingViolation(Object.assign(new Error('busy'), { code: 'EBUSY' }))).toBe(true);
    expect(isExpectedWindowsSharingViolation(Object.assign(new Error('denied'), { code: 'EPERM' }))).toBe(true);
    expect(isExpectedWindowsSharingViolation({ code: 'ERROR_SHARING_VIOLATION' })).toBe(true);
    expect(isExpectedWindowsSharingViolation({ errno: 32 })).toBe(true);
    expect(isExpectedWindowsSharingViolation(Object.assign(new Error('ACL denied'), { code: 'EACCES' }))).toBe(false);
    expect(isExpectedWindowsSharingViolation(new Error('generic failure'))).toBe(false);
  });

  it('normalizes Windows device, case, and separator aliases to one canonical identity', () => {
    expect(canonicalWindowsFileIdentity('\\\\?\\C:\\Temp\\KINEMA\\locked.md'))
      .toBe(canonicalWindowsFileIdentity('c:/temp/kinema/locked.md'));
    expect(canonicalWindowsFileIdentity('C:\\Temp\\KINEMA\\other.md'))
      .not.toBe(canonicalWindowsFileIdentity('C:\\Temp\\KINEMA\\locked.md'));
  });

  it('accepts only the exact expected protocol rejection status and code', () => {
    expect(() => requireProtocolRejection(
      { status: 409, body: Buffer.from('{"error":"sequence_gap"}\n') },
      409,
      'sequence_gap',
      'sequence gap',
    )).not.toThrow();
    expect(() => requireProtocolRejection(
      { status: 200, body: Buffer.from('{"error":"sequence_gap"}\n') },
      409,
      'sequence_gap',
      'sequence gap',
    )).toThrow(/HTTP 200/);
    expect(() => requireProtocolRejection(
      { status: 409, body: Buffer.from('{"error":"other"}\n') },
      409,
      'sequence_gap',
      'sequence gap',
    )).toThrow(/unexpected rejection code/);
  });

  it.runIf(process.platform === 'win32' && !isForbiddenWindowsTempDrive(resolve(tmpdir()), 'win32'))(
    'holds the exact observer content read behind the real Windows exclusive lock until RELEASE_LOCK',
    async () => {
      const rehearsal = rehearsalRoot();
      const fixtureRoot = join(rehearsal, 'root');
      const pilotRoot = join(fixtureRoot, 'pilot');
      mkdirSync(pilotRoot, { recursive: true });
      const identityBytes = Buffer.from(`${JSON.stringify({
        schemaVersion: 1,
        bridgeId: 'kinema-local-v1',
        workspaceKey: 'cosmic-core',
        rootNonce: 'a'.repeat(32),
      })}\n`, 'utf8');
      writeFileSync(join(fixtureRoot, 'KINEMA_ROOT_IDENTITY.json'), identityBytes);
      const lockedPath = join(pilotRoot, 'locked.md');
      writeFileSync(lockedPath, 'exclusive-lock-fixture\n');
      const pwshPath = execFileSync('where.exe', ['pwsh.exe'], { encoding: 'utf8' }).split(/\r?\n/).find(Boolean);
      expect(pwshPath).toBeTruthy();
      const adapter = new KinemaReadOnlyAdapter({
        rootPath: fixtureRoot,
        expectedRootIdentity: createHash('sha256').update(identityBytes).digest('hex'),
      });
      const aclEnv = { ...process.env, KINEMA_LOCK_TEST_ROOT: fixtureRoot };
      const originalSddl = execFileSync(pwshPath!, ['-NoProfile', '-Command', [
        "$acl = Get-Acl -LiteralPath $env:KINEMA_LOCK_TEST_ROOT",
        "$original = $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All)",
        "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
        "$rights = [System.Security.AccessControl.FileSystemRights]::WriteData -bor [System.Security.AccessControl.FileSystemRights]::AppendData -bor [System.Security.AccessControl.FileSystemRights]::CreateFiles -bor [System.Security.AccessControl.FileSystemRights]::CreateDirectories -bor [System.Security.AccessControl.FileSystemRights]::Delete -bor [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [System.Security.AccessControl.FileSystemRights]::WriteAttributes -bor [System.Security.AccessControl.FileSystemRights]::WriteExtendedAttributes",
        "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, $rights, [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Deny)",
        '[void] $acl.AddAccessRule($rule)',
        'Set-Acl -LiteralPath $env:KINEMA_LOCK_TEST_ROOT -AclObject $acl',
        '[Console]::Out.Write($original)',
      ].join('; ')], { encoding: 'utf8', env: aclEnv });
      try {
        await expect(verifyExclusiveLockFixture({
          adapter,
          lockedPath: await realpath(lockedPath),
          env: { ...process.env, KINEMA_REHEARSAL_PWSH_PATH: pwshPath! },
        })).resolves.toBeUndefined();
      } finally {
        execFileSync(pwshPath!, ['-NoProfile', '-Command', [
          '$acl = [System.Security.AccessControl.DirectorySecurity]::new()',
          '$acl.SetSecurityDescriptorSddlForm($env:KINEMA_LOCK_TEST_SDDL)',
          'Set-Acl -LiteralPath $env:KINEMA_LOCK_TEST_ROOT -AclObject $acl',
        ].join('; ')], { env: { ...aclEnv, KINEMA_LOCK_TEST_SDDL: originalSddl } });
      }
    },
    15_000,
  );

  it('keeps the foreground entrypoint unregistered and doubly confirmed', () => {
    const script = readFileSync(join(process.cwd(), 'scripts', 'kinema', 'run-disposable-host-rehearsal.ps1'), 'utf8');
    const holder = readFileSync(join(process.cwd(), 'scripts', 'kinema', 'hold-disposable-lock.ps1'), 'utf8');
    expect(script).toContain('[switch] $ConfirmDisposableRehearsal');
    expect(script).toContain('--confirm-disposable-rehearsal');
    expect(script).not.toMatch(/New-Service|Register-ScheduledTask|New-NetFirewallRule|Import-PfxCertificate/i);
    expect(holder).toContain('$stream.Lock(0, [long]::MaxValue)');
    expect(holder).toContain('$stream.Unlock(0, [long]::MaxValue)');
    expect(holder).toContain('LOCK_READY');
    expect(holder).toContain('RELEASE_LOCK');
    expect(holder).not.toMatch(/New-Service|Register-ScheduledTask|New-NetFirewallRule|Import-PfxCertificate/i);
  });
});
