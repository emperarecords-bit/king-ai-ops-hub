import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  KinemaReadOnlyAdapter,
  type KinemaDiscoveryEntry,
} from '../../src/domain/kinema/read-only-adapter';

const SHA256 = /^[0-9a-f]{64}$/;
const OUTPUT_LIMIT_BYTES = 32 * 1024;

export const REAL_ROOT_PILOT_CAPS = Object.freeze({
  maxPrefixes: 3,
  maxEntries: 256,
  maxFiles: 64,
  maxDepth: 4,
  maxPathSegments: 4,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  timeoutMs: 55_000,
});

export const REAL_ROOT_PILOT_PREFIXES = Object.freeze([
  Object.freeze({
    path: 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/01_SCREENPLAYS',
    expectedEntries: 1,
    expectedFiles: 1,
    extension: '.md',
    maxFileBytes: 23 * 1024,
    maxTotalBytes: 23 * 1024,
  }),
  Object.freeze({
    path: 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/02_BIBLES',
    expectedEntries: 5,
    expectedFiles: 5,
    extension: '.md',
    maxFileBytes: 21 * 1024,
    maxTotalBytes: 77 * 1024,
  }),
  Object.freeze({
    path: 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/07_VISUAL_REFERENCE',
    expectedEntries: 19,
    expectedFiles: 15,
    extension: '.png',
    maxFileBytes: 375 * 1024,
    maxTotalBytes: 3_193 * 1024,
  }),
] as const);

interface PilotArguments {
  readonly rootPath: string;
  readonly expectedRootPathSha256: string;
  readonly expectedRootIdentity: string;
}

interface ObservedFileSummary {
  readonly relativePathSha256: string;
  readonly sizeBytes: number;
  readonly contentSha256: string;
  readonly classification: 'markdown' | 'png';
}

interface PrefixSummary {
  readonly prefixSha256: string;
  readonly entriesVisited: number;
  readonly filesObserved: number;
  readonly totalBytesRead: number;
  readonly inventorySha256: string;
}

export interface RealRootPilotSummary {
  readonly schemaVersion: 1;
  readonly pilot: 'kinema-real-root-read-only-v1';
  readonly bridgeId: 'kinema-local-v1';
  readonly workspaceKey: 'cosmic-core';
  readonly result: 'passed' | 'blocked';
  readonly durationMs: number;
  readonly manifestEnabled: false;
  readonly root: {
    readonly configuredPathSha256: string;
    readonly sentinelSha256: string;
    readonly sentinelClassification: 'kinema-root-identity-v1' | 'unverified';
  };
  readonly caps: typeof REAL_ROOT_PILOT_CAPS;
  readonly scan: {
    readonly directoriesVisited: number;
    readonly filesObserved: number;
    readonly totalBytesRead: number;
    readonly classifications: {
      readonly rootIdentityV1: number;
      readonly markdown: number;
      readonly png: number;
      readonly completedJobV1: 0;
      readonly reportJsonObject: 0;
      readonly unknownJson: 0;
    };
    readonly inventorySha256: string;
    readonly prefixes: readonly PrefixSummary[];
    readonly observedFiles: readonly ObservedFileSummary[];
  };
  readonly rejectedAnomalies: readonly {
    readonly code: string;
    readonly relativePathSha256: null;
    readonly count: 1;
  }[];
  readonly writesAttempted: 0;
  readonly rawContentLogged: false;
  readonly secretsLogged: false;
}

export function configuredRootPathSha256(rootPath: string): string {
  if (!isAbsolute(rootPath)) throw new Error('pilot root must be absolute');
  return sha256(resolve(rootPath).normalize('NFC').toLocaleLowerCase('en-US'));
}

export async function runRealRootReadOnlyPilot(input: PilotArguments): Promise<RealRootPilotSummary> {
  const startedAt = Date.now();
  const configuredPathSha256 = configuredRootPathSha256(input.rootPath);
  const base = summaryBase(
    configuredPathSha256,
    SHA256.test(input.expectedRootIdentity) ? input.expectedRootIdentity : '0'.repeat(64),
    startedAt,
  );
  try {
    if (!SHA256.test(input.expectedRootPathSha256) || configuredPathSha256 !== input.expectedRootPathSha256) {
      throw new Error('configured root path hash mismatch');
    }
    if (!SHA256.test(input.expectedRootIdentity)) throw new Error('root identity hash is invalid');
    await assertKinemaManifestsRemainOff();

    const approvedReadPrefixes = REAL_ROOT_PILOT_PREFIXES.map((policy) => policy.path);
    const adapter = new KinemaReadOnlyAdapter({
      rootPath: input.rootPath,
      expectedRootIdentity: input.expectedRootIdentity,
      maxReadBytes: REAL_ROOT_PILOT_CAPS.maxFileBytes,
      approvedReadPrefixes,
      expectedRootNonceLength: 64,
    });
    await withPilotTimeout(adapter.verifyRoot(), REAL_ROOT_PILOT_CAPS.timeoutMs, 'root verification');

    const entries: KinemaDiscoveryEntry[] = [];
    const prefixSummaries: PrefixSummary[] = [];
    let entriesVisited = 0;
    let totalBytes = 0;
    for (const policy of REAL_ROOT_PILOT_PREFIXES) {
      const remainingEntries = REAL_ROOT_PILOT_CAPS.maxEntries - entriesVisited;
      const remainingFiles = REAL_ROOT_PILOT_CAPS.maxFiles - entries.length;
      const remainingBytes = REAL_ROOT_PILOT_CAPS.maxTotalBytes - totalBytes;
      const result = await withPilotTimeout(adapter.discoverFiles({
        prefix: policy.path,
        maxEntries: Math.min(policy.expectedEntries, remainingEntries),
        maxFiles: Math.min(policy.expectedFiles, remainingFiles),
        maxDepth: REAL_ROOT_PILOT_CAPS.maxDepth,
        maxPathSegments: REAL_ROOT_PILOT_CAPS.maxPathSegments,
        maxTotalBytes: Math.min(policy.maxTotalBytes, remainingBytes),
      }), REAL_ROOT_PILOT_CAPS.timeoutMs, 'bounded inventory scan');
      if (result.entriesVisited !== policy.expectedEntries || result.entries.length !== policy.expectedFiles) {
        throw new Error('pilot inventory geometry mismatch');
      }
      if (result.entries.some((entry) => !entry.relativePath.toLocaleLowerCase('en-US').endsWith(policy.extension))) {
        throw new Error('pilot inventory extension policy mismatch');
      }
      if (result.entries.some((entry) => entry.sizeBytes > policy.maxFileBytes)) {
        throw new Error('pilot per-file byte policy exceeded');
      }
      entriesVisited += result.entriesVisited;
      totalBytes += result.totalBytes;
      entries.push(...result.entries);
      prefixSummaries.push({
        prefixSha256: sha256(policy.path),
        entriesVisited: result.entriesVisited,
        filesObserved: result.entries.length,
        totalBytesRead: result.totalBytes,
        inventorySha256: result.inventorySha256,
      });
    }

    const observedFiles = entries
      .map((entry): ObservedFileSummary => ({
        relativePathSha256: sha256(entry.relativePath),
        sizeBytes: entry.sizeBytes,
        contentSha256: entry.sha256,
        classification: entry.relativePath.toLocaleLowerCase('en-US').endsWith('.md') ? 'markdown' : 'png',
      }))
      .sort((a, b) => a.relativePathSha256.localeCompare(b.relativePathSha256, 'en-US'));
    const markdown = observedFiles.filter((entry) => entry.classification === 'markdown').length;
    const png = observedFiles.filter((entry) => entry.classification === 'png').length;
    const directoriesVisited = entriesVisited - entries.length;
    const inventorySha256 = sha256(JSON.stringify(observedFiles));
    return {
      ...base,
      result: 'passed',
      durationMs: boundedDuration(startedAt),
      root: { ...base.root, sentinelClassification: 'kinema-root-identity-v1' },
      scan: {
        directoriesVisited,
        filesObserved: entries.length,
        totalBytesRead: totalBytes,
        classifications: { rootIdentityV1: 1, markdown, png, completedJobV1: 0, reportJsonObject: 0, unknownJson: 0 },
        inventorySha256,
        prefixes: prefixSummaries,
        observedFiles,
      },
    };
  } catch (error) {
    return {
      ...base,
      result: 'blocked',
      durationMs: boundedDuration(startedAt),
      rejectedAnomalies: [{ code: classifyPilotError(error), relativePathSha256: null, count: 1 }],
    };
  }
}

export async function withPilotTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded the bounded timeout`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function assertKinemaManifestsRemainOff(): Promise<void> {
  const transport = JSON.parse(await readFile(resolve('config/kinema/windows-host-transport.manifest.json'), 'utf8')) as Record<string, unknown>;
  const bridge = JSON.parse(await readFile(resolve('config/kinema/bridge.manifest.json'), 'utf8')) as Record<string, unknown>;
  const transportBody = JSON.stringify(transport);
  const bridgeBody = JSON.stringify(bridge);
  if (
    transport.enabled !== false
    || transportBody.includes('"pollingEnabled":true')
    || transportBody.includes('"reportingEnabled":true')
    || /"(?:indexSources|observeCompletedJobs|ingestRenderEvidence|stageHandoffs|launchProcesses|launchBlender)":true/.test(transportBody)
  ) {
    throw new Error('Windows host transport manifest is not OFF');
  }
  if (bridge.enabled !== false || /"(?:indexSources|observeCompletedJobs|ingestRenderEvidence|stageHandoffs|launchProcesses|launchBlender)":true/.test(bridgeBody)) {
    throw new Error('KINEMA bridge manifest is not OFF');
  }
}

export function parseRealRootPilotArguments(argv: readonly string[]): PilotArguments {
  const values = new Map<string, string>();
  let confirmed = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--confirm-real-root-read-only-pilot') {
      if (confirmed) throw new Error('duplicate pilot confirmation');
      confirmed = true;
      continue;
    }
    if (token !== '--root' && token !== '--expected-root-path-sha256' && token !== '--expected-root-identity') {
      throw new Error('unknown pilot argument');
    }
    const value = argv[index + 1];
    if (!value || values.has(token)) throw new Error('pilot argument is missing or duplicated');
    values.set(token, value);
    index += 1;
  }
  if (!confirmed) throw new Error('explicit pilot confirmation is required');
  const rootPath = values.get('--root');
  const expectedRootPathSha256 = values.get('--expected-root-path-sha256');
  const expectedRootIdentity = values.get('--expected-root-identity');
  if (!rootPath || !expectedRootPathSha256 || !expectedRootIdentity) throw new Error('pilot arguments are incomplete');
  return { rootPath, expectedRootPathSha256, expectedRootIdentity };
}

function summaryBase(configuredPathSha256: string, sentinelSha256: string, startedAt: number): RealRootPilotSummary {
  return {
    schemaVersion: 1,
    pilot: 'kinema-real-root-read-only-v1',
    bridgeId: 'kinema-local-v1',
    workspaceKey: 'cosmic-core',
    result: 'blocked',
    durationMs: boundedDuration(startedAt),
    manifestEnabled: false,
    root: { configuredPathSha256, sentinelSha256, sentinelClassification: 'unverified' },
    caps: REAL_ROOT_PILOT_CAPS,
    scan: {
      directoriesVisited: 0,
      filesObserved: 0,
      totalBytesRead: 0,
      classifications: { rootIdentityV1: 0, markdown: 0, png: 0, completedJobV1: 0, reportJsonObject: 0, unknownJson: 0 },
      inventorySha256: sha256('[]'),
      prefixes: [],
      observedFiles: [],
    },
    rejectedAnomalies: [],
    writesAttempted: 0,
    rawContentLogged: false,
    secretsLogged: false,
  };
}

function classifyPilotError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/manifest.*OFF/i.test(message)) return 'manifest_not_off';
  if (/root path hash mismatch/i.test(message)) return 'root_path_mismatch';
  if (/root identity|sentinel/i.test(message)) return 'sentinel_invalid';
  if (/hard-link/i.test(message)) return 'hard_link';
  if (/link|reparse|escape/i.test(message)) return 'reparse_boundary';
  if (/case-fold collision/i.test(message)) return 'case_collision';
  if (/extension policy/i.test(message)) return 'extension_policy';
  if (/geometry/i.test(message)) return 'inventory_geometry';
  if (/limit|cap|byte policy|timeout/i.test(message)) return 'cap_or_timeout';
  if (/changed/i.test(message)) return 'unstable_source';
  return 'read_failed';
}

function boundedDuration(startedAt: number): number {
  return Math.max(0, Math.min(Date.now() - startedAt, REAL_ROOT_PILOT_CAPS.timeoutMs));
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') throw new Error('real-root pilot is Windows-only');
  const input = parseRealRootPilotArguments(process.argv.slice(2));
  const summary = await runRealRootReadOnlyPilot(input);
  const output = JSON.stringify(summary);
  if (Buffer.byteLength(output, 'utf8') > OUTPUT_LIMIT_BYTES) throw new Error('pilot summary exceeds the output limit');
  process.stdout.write(`${output}\n`);
  if (summary.result !== 'passed') process.exitCode = 1;
}

export function isDirectPilotExecution(
  importMetaUrl: string,
  argvEntry: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!argvEntry) return false;
  const entryUrl = pathToFileURL(resolve(argvEntry)).href;
  return platform === 'win32'
    ? importMetaUrl.toLocaleLowerCase('en-US') === entryUrl.toLocaleLowerCase('en-US')
    : importMetaUrl === entryUrl;
}

const entry = process.argv[1];
if (isDirectPilotExecution(import.meta.url, entry)) {
  main().catch(() => {
    process.stderr.write('KINEMA real-root read-only pilot failed closed before bounded evidence.\n');
    process.exitCode = 1;
  });
}
