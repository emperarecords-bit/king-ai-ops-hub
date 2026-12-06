import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import {
  KINEMA_BRIDGE_ID,
  KINEMA_READ_PREFIXES,
  KINEMA_WORKSPACE_KEY,
  canonicalizeKinemaRelativePath,
} from './bridge-contract';

export const KINEMA_ROOT_IDENTITY_FILE = 'KINEMA_ROOT_IDENTITY.json' as const;
export const KINEMA_DEFAULT_MAX_READ_BYTES = 8 * 1024 * 1024;
export const KINEMA_MAX_READ_BYTES = 64 * 1024 * 1024;
export const KINEMA_MAX_DISCOVERY_FILES = 256;
export const KINEMA_MAX_DISCOVERY_DEPTH = 8;
export const KINEMA_MAX_DISCOVERY_ENTRIES = 1024;

const SHA256 = /^[0-9a-f]{64}$/;

export interface KinemaReadEvidence {
  readonly relativePath: string;
  readonly rootIdentity: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly bytes: Buffer;
}

export interface KinemaRootEvidence {
  readonly bridgeId: typeof KINEMA_BRIDGE_ID;
  readonly workspaceKey: typeof KINEMA_WORKSPACE_KEY;
  readonly rootIdentity: string;
}

export interface KinemaDiscoveryEntry {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface KinemaDiscoveryEvidence {
  readonly rootIdentity: string;
  readonly prefix: string;
  readonly entries: readonly KinemaDiscoveryEntry[];
  readonly entriesVisited: number;
  readonly totalBytes: number;
  readonly inventorySha256: string;
}

export interface KinemaCompletedJobObservation {
  readonly rootIdentity: string;
  readonly shotId: string;
  readonly completedJob: KinemaDiscoveryEntry;
  readonly evidence: readonly KinemaDiscoveryEntry[];
  readonly observationSha256: string;
}

/** Test-only fault injection. Production construction must omit this. */
export interface KinemaReadOnlyTestingHooks {
  readonly afterDirectoryListed?: (relativeDirectory: string) => void | Promise<void>;
  readonly afterFileStat?: (relativePath: string) => void | Promise<void>;
}

export class KinemaReadOnlyAdapter {
  readonly #rootPath: string;
  readonly #expectedRootIdentity: string;
  readonly #maxReadBytes: number;
  readonly #approvedReadPrefixes: readonly string[];
  readonly #expectedRootNonceLength: number | undefined;
  readonly #testingHooks: KinemaReadOnlyTestingHooks | undefined;

  constructor(options: {
    readonly rootPath: string;
    readonly expectedRootIdentity: string;
    readonly maxReadBytes?: number;
    readonly approvedReadPrefixes?: readonly string[];
    readonly expectedRootNonceLength?: number;
    readonly testingHooks?: KinemaReadOnlyTestingHooks;
  }) {
    if (options.rootPath.trim().length === 0 || !isAbsolute(options.rootPath)) throw new Error('KINEMA root must be an absolute local path');
    if (!SHA256.test(options.expectedRootIdentity)) throw new Error('KINEMA root identity must be an exact lowercase SHA-256');
    if (options.testingHooks !== undefined && process.env.NODE_ENV !== 'test') throw new Error('KINEMA fault hooks are test-only');
    const maxReadBytes = options.maxReadBytes ?? KINEMA_DEFAULT_MAX_READ_BYTES;
    if (!Number.isSafeInteger(maxReadBytes) || maxReadBytes <= 0 || maxReadBytes > KINEMA_MAX_READ_BYTES) {
      throw new Error('KINEMA read limit is invalid');
    }
    this.#rootPath = options.rootPath;
    this.#expectedRootIdentity = options.expectedRootIdentity;
    this.#maxReadBytes = maxReadBytes;
    this.#approvedReadPrefixes = normalizeApprovedReadPrefixes(options.approvedReadPrefixes);
    if (options.expectedRootNonceLength !== undefined && (!Number.isSafeInteger(options.expectedRootNonceLength) || options.expectedRootNonceLength < 32 || options.expectedRootNonceLength > 128)) {
      throw new Error('KINEMA expected root nonce length is invalid');
    }
    this.#expectedRootNonceLength = options.expectedRootNonceLength;
    this.#testingHooks = options.testingHooks;
  }

  async verifyRoot(): Promise<KinemaRootEvidence> {
    const root = await inspectRoot(this.#rootPath);
    return verifyRootAt(root.realPath, this.#expectedRootIdentity, this.#expectedRootNonceLength);
  }

  async readFile(relativePath: unknown): Promise<KinemaReadEvidence> {
    const canonical = canonicalizeKinemaRelativePath(relativePath);
    if (!canonical.allowed || !isApprovedReadPath(canonical.normalizedPath, this.#approvedReadPrefixes)) {
      throw new Error('KINEMA read path is outside the allowlist');
    }

    const root = await inspectRoot(this.#rootPath);
    await verifyRootAt(root.realPath, this.#expectedRootIdentity, this.#expectedRootNonceLength);
    const components = canonical.normalizedPath.split('/');
    let current = root.realPath;
    for (const component of components) {
      current = join(current, component);
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) throw new Error('KINEMA read path contains a link or reparse boundary');
    }
    const targetRealPath = await realpath(current);
    if (!isContained(root.realPath, targetRealPath)) throw new Error('KINEMA read path escapes the approved root');

    const result = await readStableRegularFile(targetRealPath, this.#maxReadBytes, async () => {
      await this.#testingHooks?.afterFileStat?.(canonical.normalizedPath);
    });
    const rootAfterRead = await inspectRoot(this.#rootPath);
    if (rootAfterRead.realPath !== root.realPath) throw new Error('KINEMA root changed while the source was being read');
    await verifyRootAt(root.realPath, this.#expectedRootIdentity, this.#expectedRootNonceLength);
    return {
      relativePath: canonical.normalizedPath,
      rootIdentity: this.#expectedRootIdentity,
      sizeBytes: result.bytes.length,
      sha256: sha256(result.bytes),
      bytes: result.bytes,
    };
  }

  async discoverFiles(input: {
    readonly prefix: unknown;
    readonly maxFiles?: number;
    readonly maxDepth?: number;
    readonly maxEntries?: number;
    readonly maxPathSegments?: number;
    readonly maxTotalBytes?: number;
  }): Promise<KinemaDiscoveryEvidence> {
    const prefix = canonicalDiscoveryPrefix(input.prefix, this.#approvedReadPrefixes);
    const maxFiles = boundedInteger(input.maxFiles ?? KINEMA_MAX_DISCOVERY_FILES, 1, KINEMA_MAX_DISCOVERY_FILES, 'discovery file limit');
    const maxDepth = boundedInteger(input.maxDepth ?? KINEMA_MAX_DISCOVERY_DEPTH, 0, KINEMA_MAX_DISCOVERY_DEPTH, 'discovery depth limit');
    const maxEntries = boundedInteger(input.maxEntries ?? KINEMA_MAX_DISCOVERY_ENTRIES, 1, KINEMA_MAX_DISCOVERY_ENTRIES, 'discovery entry limit');
    const maxPathSegments = boundedInteger(input.maxPathSegments ?? 16, 1, 16, 'discovery path-segment limit');
    const maxTotalBytes = boundedInteger(input.maxTotalBytes ?? KINEMA_MAX_READ_BYTES, 1, KINEMA_MAX_READ_BYTES, 'discovery byte limit');

    const root = await inspectRoot(this.#rootPath);
    await verifyRootAt(root.realPath, this.#expectedRootIdentity, this.#expectedRootNonceLength);
    const directory = await resolveNoLinkDirectory(root.realPath, prefix);
    const entries: KinemaDiscoveryEntry[] = [];
    const state = { visitedEntries: 0, totalBytes: 0 };
    await scanDirectory({
      rootRealPath: root.realPath,
      approvedReadPrefixes: this.#approvedReadPrefixes,
      directoryRealPath: directory,
      relativeDirectory: prefix,
      depth: 0,
      maxDepth,
      maxEntries,
      maxPathSegments,
      maxFiles,
      maxTotalBytes,
      maxReadBytes: this.#maxReadBytes,
      entries,
      state,
      testingHooks: this.#testingHooks,
    });

    const rootAfterScan = await inspectRoot(this.#rootPath);
    if (rootAfterScan.realPath !== root.realPath) throw new Error('KINEMA root changed during discovery');
    await verifyRootAt(root.realPath, this.#expectedRootIdentity, this.#expectedRootNonceLength);
    const inventory = canonicalizeKinemaInventory(entries, this.#approvedReadPrefixes);
    return {
      rootIdentity: this.#expectedRootIdentity,
      prefix,
      entries: inventory.entries,
      entriesVisited: state.visitedEntries,
      totalBytes: state.totalBytes,
      inventorySha256: inventory.inventorySha256,
    };
  }

  async observeCompletedJob(input: {
    readonly shotId: unknown;
    readonly expectedHandoffSha256: unknown;
    readonly evidencePaths: unknown;
  }): Promise<KinemaCompletedJobObservation> {
    if (typeof input.shotId !== 'string' || !/^KC-S\d{2}E\d{2}-Sc\d+-\d{2}$/.test(input.shotId)) throw new Error('completed job shot id is invalid');
    if (typeof input.expectedHandoffSha256 !== 'string' || !SHA256.test(input.expectedHandoffSha256)) throw new Error('completed job requires the exact handoff SHA-256');
    if (!Array.isArray(input.evidencePaths) || input.evidencePaths.length === 0 || input.evidencePaths.length > 32) {
      throw new Error('completed job requires 1-32 evidence paths');
    }

    const completedJobPath = `jobs/completed/${input.shotId}.json`;
    const completedJobRead = await this.readFile(completedJobPath);
    if (completedJobRead.sha256 !== input.expectedHandoffSha256) throw new Error('completed job does not match the approved handoff hash');

    const canonicalEvidencePaths: string[] = [];
    const collisionKeys = new Set<string>();
    for (const candidate of input.evidencePaths) {
      const path = canonicalizeKinemaRelativePath(candidate);
      if (!path.allowed || (!path.normalizedPath.startsWith('reports/') && !path.normalizedPath.startsWith('output/'))) {
        throw new Error('completed-job evidence path is outside reports/output');
      }
      if (collisionKeys.has(path.collisionKey)) throw new Error('completed-job evidence paths collide');
      collisionKeys.add(path.collisionKey);
      canonicalEvidencePaths.push(path.normalizedPath);
    }

    const evidence: KinemaDiscoveryEntry[] = [];
    for (const path of canonicalEvidencePaths) {
      const read = await this.readFile(path);
      if (path.toLocaleLowerCase('en-US').endsWith('.json')) assertJsonObject(read.bytes);
      evidence.push({ relativePath: read.relativePath, sizeBytes: read.sizeBytes, sha256: read.sha256 });
    }
    const inventory = canonicalizeKinemaInventory(evidence);
    const completedJob = {
      relativePath: completedJobRead.relativePath,
      sizeBytes: completedJobRead.sizeBytes,
      sha256: completedJobRead.sha256,
    };
    const observationSha256 = sha256(Buffer.from(JSON.stringify({
      shotId: input.shotId,
      completedJob,
      evidence: inventory.entries,
    }), 'utf8'));
    return {
      rootIdentity: this.#expectedRootIdentity,
      shotId: input.shotId,
      completedJob,
      evidence: inventory.entries,
      observationSha256,
    };
  }
}

export function canonicalizeKinemaInventory(
  input: readonly KinemaDiscoveryEntry[],
  approvedReadPrefixes?: readonly string[],
): {
  readonly entries: readonly KinemaDiscoveryEntry[];
  readonly inventorySha256: string;
} {
  const prefixes = normalizeApprovedReadPrefixes(approvedReadPrefixes);
  const collisionKeys = new Set<string>();
  const entries = [...input].sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en-US'));
  for (const entry of entries) {
    const path = canonicalizeKinemaRelativePath(entry.relativePath);
    if (!path.allowed || !isApprovedReadPath(path.normalizedPath, prefixes)) {
      throw new Error('inventory contains a path outside the read allowlist');
    }
    if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) throw new Error('inventory contains an invalid size');
    if (!SHA256.test(entry.sha256)) throw new Error('inventory contains an invalid SHA-256');
    if (collisionKeys.has(path.collisionKey)) throw new Error('inventory contains a case-fold collision');
    collisionKeys.add(path.collisionKey);
  }
  return { entries, inventorySha256: sha256(Buffer.from(JSON.stringify(entries), 'utf8')) };
}

async function verifyRootAt(rootRealPath: string, expectedRootIdentity: string, expectedRootNonceLength?: number): Promise<KinemaRootEvidence> {
  const identityPath = join(rootRealPath, KINEMA_ROOT_IDENTITY_FILE);
  const identity = await readStableRegularFile(identityPath, 64 * 1024);
  const parsed = parseRootIdentity(identity.bytes, expectedRootNonceLength);
  const rootIdentity = sha256(identity.bytes);
  if (rootIdentity !== expectedRootIdentity) throw new Error('KINEMA root identity mismatch');
  return { ...parsed, rootIdentity };
}

async function inspectRoot(rootPath: string): Promise<{ readonly realPath: string }> {
  const absoluteRoot = resolve(rootPath);
  await rejectLinkPathComponents(absoluteRoot);
  const root = await lstat(absoluteRoot);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('KINEMA root is unavailable or is a link/reparse boundary');
  return { realPath: await realpath(absoluteRoot) };
}

async function rejectLinkPathComponents(absolutePath: string): Promise<void> {
  const parsed = parse(absolutePath);
  let current = parsed.root;
  const root = await lstat(current);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('KINEMA root chain contains a link or reparse boundary');
  const remainder = absolutePath.slice(parsed.root.length);
  for (const component of remainder.split(sep).filter(Boolean)) {
    current = join(current, component);
    const entry = await lstat(current);
    if (entry.isSymbolicLink()) throw new Error('KINEMA root chain contains a link or reparse boundary');
  }
}

async function resolveNoLinkDirectory(rootRealPath: string, relativePath: string): Promise<string> {
  let current = rootRealPath;
  for (const component of relativePath.split('/')) {
    current = join(current, component);
    const entry = await lstat(current);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('KINEMA discovery prefix contains a link, reparse boundary, or non-directory');
  }
  const directoryRealPath = await realpath(current);
  if (!isContained(rootRealPath, directoryRealPath)) throw new Error('KINEMA discovery prefix escapes the approved root');
  return directoryRealPath;
}

async function scanDirectory(options: {
  readonly rootRealPath: string;
  readonly approvedReadPrefixes: readonly string[];
  readonly directoryRealPath: string;
  readonly relativeDirectory: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxPathSegments: number;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxReadBytes: number;
  readonly entries: KinemaDiscoveryEntry[];
  readonly state: { visitedEntries: number; totalBytes: number };
  readonly testingHooks: KinemaReadOnlyTestingHooks | undefined;
}): Promise<void> {
  const before = await lstat(options.directoryRealPath, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('KINEMA discovery encountered a non-directory boundary');
  const children = await readdir(options.directoryRealPath, { withFileTypes: true });
  children.sort((a, b) => a.name.localeCompare(b.name, 'en-US'));
  await options.testingHooks?.afterDirectoryListed?.(options.relativeDirectory);
  const localCollisionKeys = new Set<string>();
  for (const child of children) {
    options.state.visitedEntries += 1;
    if (options.state.visitedEntries > options.maxEntries) throw new Error('KINEMA discovery entry limit exceeded');
    const collisionKey = child.name.toLocaleLowerCase('en-US');
    if (localCollisionKeys.has(collisionKey)) throw new Error('KINEMA discovery found a case-fold collision');
    localCollisionKeys.add(collisionKey);

    const relativePath = `${options.relativeDirectory}/${child.name}`;
    const canonical = canonicalizeKinemaRelativePath(relativePath);
    if (!canonical.allowed || !isApprovedReadPath(canonical.normalizedPath, options.approvedReadPrefixes)) {
      throw new Error('KINEMA discovery encountered an unsafe path');
    }
    if (canonical.normalizedPath.split('/').length > options.maxPathSegments) {
      throw new Error('KINEMA discovery path-segment limit exceeded');
    }
    const absolutePath = join(options.directoryRealPath, child.name);
    const entry = await lstat(absolutePath);
    if (entry.isSymbolicLink()) throw new Error('KINEMA discovery encountered a link or reparse boundary');
    const entryRealPath = await realpath(absolutePath);
    if (!isContained(options.rootRealPath, entryRealPath)) throw new Error('KINEMA discovery encountered a root escape');

    if (entry.isDirectory()) {
      if (options.depth >= options.maxDepth) throw new Error('KINEMA discovery depth limit exceeded');
      await scanDirectory({ ...options, directoryRealPath: entryRealPath, relativeDirectory: canonical.normalizedPath, depth: options.depth + 1 });
      continue;
    }
    if (!entry.isFile()) throw new Error('KINEMA discovery encountered a special file');
    if (options.entries.length >= options.maxFiles) throw new Error('KINEMA discovery file limit exceeded');
    const remainingBytes = options.maxTotalBytes - options.state.totalBytes;
    if (entry.size > remainingBytes) throw new Error('KINEMA discovery byte limit exceeded');
    const read = await readStableRegularFile(entryRealPath, Math.min(options.maxReadBytes, remainingBytes), async () => {
      await options.testingHooks?.afterFileStat?.(canonical.normalizedPath);
    });
    options.state.totalBytes += read.bytes.length;
    options.entries.push({ relativePath: canonical.normalizedPath, sizeBytes: read.bytes.length, sha256: sha256(read.bytes) });
  }
  const after = await lstat(options.directoryRealPath, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs) {
    throw new Error('KINEMA directory changed during discovery');
  }
}

async function readStableRegularFile(path: string, maxBytes: number, afterStat?: () => void | Promise<void>): Promise<{ readonly bytes: Buffer }> {
  const noFollow = 'O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0;
  const handle = await open(path, constants.O_RDONLY | noFollow);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error('KINEMA source is not a regular file');
    if (before.nlink !== 1n) throw new Error('KINEMA source has an unexpected hard-link count');
    if (before.size > BigInt(maxBytes)) throw new Error('KINEMA source exceeds the read limit');
    await afterStat?.();
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    if (
      before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || BigInt(bytes.length) !== after.size
    ) {
      throw new Error('KINEMA source changed while it was being read');
    }
    return { bytes };
  } finally {
    await handle.close();
  }
}

function parseRootIdentity(bytes: Buffer, expectedRootNonceLength?: number): { readonly bridgeId: typeof KINEMA_BRIDGE_ID; readonly workspaceKey: typeof KINEMA_WORKSPACE_KEY } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('KINEMA root identity document is invalid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('KINEMA root identity document is invalid');
  const value = parsed as Record<string, unknown>;
  if (value.schemaVersion !== 1 || value.bridgeId !== KINEMA_BRIDGE_ID || value.workspaceKey !== KINEMA_WORKSPACE_KEY) {
    throw new Error('KINEMA root identity document does not match the bridge contract');
  }
  if (typeof value.rootNonce !== 'string' || !/^[0-9a-f]{32,128}$/.test(value.rootNonce)) {
    throw new Error('KINEMA root identity nonce is invalid');
  }
  if (expectedRootNonceLength !== undefined && value.rootNonce.length !== expectedRootNonceLength) {
    throw new Error('KINEMA root identity nonce length does not match the approved pilot contract');
  }
  if (Object.keys(value).sort().join(',') !== 'bridgeId,rootNonce,schemaVersion,workspaceKey') {
    throw new Error('KINEMA root identity document contains unexpected fields');
  }
  return { bridgeId: KINEMA_BRIDGE_ID, workspaceKey: KINEMA_WORKSPACE_KEY };
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function canonicalDiscoveryPrefix(input: unknown, approvedReadPrefixes: readonly string[]): string {
  const path = canonicalizeKinemaRelativePath(input);
  if (!path.allowed) throw new Error('KINEMA discovery prefix is invalid');
  if (!approvedReadPrefixes.includes(path.normalizedPath)) throw new Error('KINEMA discovery prefix is outside the allowlist');
  return path.normalizedPath;
}

function normalizeApprovedReadPrefixes(input?: readonly string[]): readonly string[] {
  const candidates = input ?? KINEMA_READ_PREFIXES.map((prefix) => prefix.slice(0, -1));
  if (candidates.length === 0 || candidates.length > 16) throw new Error('KINEMA approved read-prefix list is invalid');
  const normalized: string[] = [];
  const collisionKeys = new Set<string>();
  for (const candidate of candidates) {
    const path = canonicalizeKinemaRelativePath(candidate);
    if (!path.allowed) throw new Error('KINEMA approved read prefix is invalid');
    const collisionKey = path.collisionKey;
    if (collisionKeys.has(collisionKey)) throw new Error('KINEMA approved read prefixes collide');
    if (normalized.some((prefix) => path.normalizedPath.startsWith(`${prefix}/`) || prefix.startsWith(`${path.normalizedPath}/`))) {
      throw new Error('KINEMA approved read prefixes overlap');
    }
    collisionKeys.add(collisionKey);
    normalized.push(path.normalizedPath);
  }
  return normalized.sort((a, b) => a.localeCompare(b, 'en-US'));
}

function isApprovedReadPath(relativePath: string, approvedReadPrefixes: readonly string[]): boolean {
  return approvedReadPrefixes.some((prefix) => relativePath.startsWith(`${prefix}/`));
}

function boundedInteger(value: number, min: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${label} is invalid`);
  return value;
}

function assertJsonObject(bytes: Buffer): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('KINEMA JSON evidence is truncated or invalid');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('KINEMA JSON evidence must be an object');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
