import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 as windowsPath } from 'node:path';
import { pathToFileURL } from 'node:url';

import { DisposableKinemaHostStateStore } from '../../src/domain/kinema/disposable-host-state';
import {
  EnvironmentKinemaCredentialSource,
  KinemaHttpsOutboundTransport,
} from '../../src/domain/kinema/https-outbound-transport';
import { runKinemaInventoryOutboundOnce } from '../../src/domain/kinema/inventory-outbound-runner';
import { KinemaOutboundHostClient } from '../../src/domain/kinema/outbound-host-client';
import { KinemaReadOnlyAdapter, type KinemaDiscoveryEvidence } from '../../src/domain/kinema/read-only-adapter';
import {
  REAL_ROOT_PILOT_CAPS,
  REAL_ROOT_PILOT_PREFIXES,
  assertKinemaManifestsRemainOff,
  configuredRootPathSha256,
} from './real-root-read-only-pilot';

const CONFIRMATION_FLAG = '--confirm-gate-4b-outbound-report';
const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_SUMMARY_BYTES = 4 * 1024;

export interface Gate4BOutboundArguments {
  readonly rootPath: string;
  readonly expectedRootPathSha256: string;
  readonly expectedRootIdentity: string;
  readonly endpoint: string;
  readonly hostInstanceId: string;
  readonly installedContractSha256: string;
}

export function parseGate4BOutboundArguments(argv: readonly string[]): Gate4BOutboundArguments {
  const allowed = new Set([
    '--root',
    '--expected-root-path-sha256',
    '--expected-root-identity',
    '--endpoint',
    '--host-instance-id',
    '--installed-contract-sha256',
  ]);
  const values = new Map<string, string>();
  let confirmed = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === CONFIRMATION_FLAG) {
      if (confirmed) throw new Error('duplicate Gate 4B confirmation');
      confirmed = true;
      continue;
    }
    if (!allowed.has(token)) throw new Error('unknown Gate 4B argument');
    const value = argv[index + 1];
    if (!value || value.startsWith('--') || values.has(token)) throw new Error('Gate 4B argument is missing or duplicated');
    values.set(token, value);
    index += 1;
  }
  if (!confirmed) throw new Error(`explicit ${CONFIRMATION_FLAG} is required`);
  const rootPath = values.get('--root');
  const expectedRootPathSha256 = values.get('--expected-root-path-sha256');
  const expectedRootIdentity = values.get('--expected-root-identity');
  const endpoint = values.get('--endpoint');
  const hostInstanceId = values.get('--host-instance-id');
  const installedContractSha256 = values.get('--installed-contract-sha256');
  if (!rootPath || !expectedRootPathSha256 || !expectedRootIdentity || !endpoint || !hostInstanceId || !installedContractSha256) {
    throw new Error('Gate 4B arguments are incomplete');
  }
  if (!isAbsolute(rootPath)) throw new Error('Gate 4B root must be absolute');
  if (!SHA256.test(expectedRootPathSha256) || !SHA256.test(expectedRootIdentity) || !SHA256.test(installedContractSha256)) {
    throw new Error('Gate 4B SHA-256 binding is invalid');
  }
  if (!UUID.test(hostInstanceId)) throw new Error('Gate 4B host instance id is invalid');
  return { rootPath, expectedRootPathSha256, expectedRootIdentity, endpoint, hostInstanceId, installedContractSha256 };
}

export async function collectGate4BInventory(input: {
  readonly rootPath: string;
  readonly expectedRootPathSha256: string;
  readonly expectedRootIdentity: string;
}): Promise<readonly KinemaDiscoveryEvidence[]> {
  if (configuredRootPathSha256(input.rootPath) !== input.expectedRootPathSha256) {
    throw new Error('Gate 4B configured root path hash mismatch');
  }
  const adapter = new KinemaReadOnlyAdapter({
    rootPath: input.rootPath,
    expectedRootIdentity: input.expectedRootIdentity,
    maxReadBytes: REAL_ROOT_PILOT_CAPS.maxFileBytes,
    approvedReadPrefixes: REAL_ROOT_PILOT_PREFIXES.map((policy) => policy.path),
    expectedRootNonceLength: 64,
  });
  await adapter.verifyRoot();
  const evidence: KinemaDiscoveryEvidence[] = [];
  for (const policy of REAL_ROOT_PILOT_PREFIXES) {
    const observed = await adapter.discoverFiles({
      prefix: policy.path,
      maxEntries: policy.expectedEntries,
      maxFiles: policy.expectedFiles,
      maxDepth: REAL_ROOT_PILOT_CAPS.maxDepth,
      maxPathSegments: REAL_ROOT_PILOT_CAPS.maxPathSegments,
      maxTotalBytes: policy.maxTotalBytes,
    });
    if (observed.entriesVisited !== policy.expectedEntries || observed.entries.length !== policy.expectedFiles) {
      throw new Error('Gate 4B inventory geometry mismatch');
    }
    if (observed.entries.some((entry) => !entry.relativePath.toLocaleLowerCase('en-US').endsWith(policy.extension))) {
      throw new Error('Gate 4B inventory extension policy mismatch');
    }
    evidence.push(observed);
  }
  return evidence;
}

async function runGate4BOutboundReport(input: Gate4BOutboundArguments): Promise<void> {
  if (process.platform !== 'win32') throw new Error('live Gate 4B outbound reporting is Windows-only');
  await assertKinemaManifestsRemainOff();
  const temporaryRoot = await requireSafeWindowsTemporaryRoot();
  const runRoot = join(temporaryRoot, `kinema-rehearsal-${randomUUID()}`);
  await mkdir(runRoot, { mode: 0o700 });
  let output: string | null = null;
  try {
    const state = await DisposableKinemaHostStateStore.open({ rehearsalRoot: runRoot, expectedTempRoot: temporaryRoot });
    const client = new KinemaOutboundHostClient({
      endpoint: input.endpoint,
      hostInstanceId: input.hostInstanceId,
      hostVersion: '1.0.0',
      installedContractSha256: input.installedContractSha256,
      credentials: new EnvironmentKinemaCredentialSource(),
      state,
      transport: new KinemaHttpsOutboundTransport(),
    });
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: () => collectGate4BInventory(input),
      client,
      state,
      recoverPendingOnce: true,
    });
    output = JSON.stringify(summary);
    if (Buffer.byteLength(output, 'utf8') > MAX_SUMMARY_BYTES) throw new Error('Gate 4B summary exceeds its output limit');
    process.stdout.write(`${output}\n`);
    if (summary.result !== 'reported') process.exitCode = 1;
  } finally {
    await removeDisposableRunRoot(runRoot, temporaryRoot);
  }
}

async function requireSafeWindowsTemporaryRoot(): Promise<string> {
  const temporaryRoot = await realpath(tmpdir());
  if (windowsPath.parse(temporaryRoot).root.toLocaleUpperCase('en-US') !== 'C:\\') {
    throw new Error('Gate 4B requires a C:\\ temporary root');
  }
  const entry = await lstat(temporaryRoot);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Gate 4B temporary root is unsafe');
  return temporaryRoot;
}

async function removeDisposableRunRoot(runRoot: string, temporaryRoot: string): Promise<void> {
  if (dirname(resolve(runRoot)).toLocaleLowerCase('en-US') !== resolve(temporaryRoot).toLocaleLowerCase('en-US') ||
      !/^kinema-rehearsal-[0-9a-f-]{36}$/i.test(runRoot.split(/[\\/]/).at(-1) ?? '')) {
    throw new Error('Gate 4B cleanup target is outside the disposable temporary root');
  }
  const entry = await lstat(runRoot);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Gate 4B cleanup target became unsafe');
  await rm(runRoot, { recursive: true, force: false });
}

export function isDirectGate4BExecution(importMetaUrl: string, argvEntry: string | undefined): boolean {
  if (!argvEntry) return false;
  const expected = pathToFileURL(resolve(argvEntry)).href;
  return process.platform === 'win32'
    ? importMetaUrl.toLocaleLowerCase('en-US') === expected.toLocaleLowerCase('en-US')
    : importMetaUrl === expected;
}

if (isDirectGate4BExecution(import.meta.url, process.argv[1])) {
  let input: Gate4BOutboundArguments | null = null;
  try {
    input = parseGate4BOutboundArguments(process.argv.slice(2));
  } catch {
    process.stderr.write('KINEMA Gate 4B outbound report refused invalid arguments.\n');
    process.exitCode = 1;
  }
  if (input !== null) {
    runGate4BOutboundReport(input).catch(() => {
      process.stderr.write('KINEMA Gate 4B outbound report stopped fail-closed.\n');
      process.exitCode = 1;
    });
  }
}
