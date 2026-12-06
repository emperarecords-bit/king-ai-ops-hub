import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import {
  KINEMA_BRIDGE_ID,
  KINEMA_WORKSPACE_KEY,
  canonicalizeKinemaRelativePath,
  isKinemaReadPath,
} from './bridge-contract';

export const KINEMA_ROOT_IDENTITY_FILE = 'KINEMA_ROOT_IDENTITY.json' as const;
export const KINEMA_DEFAULT_MAX_READ_BYTES = 8 * 1024 * 1024;
export const KINEMA_MAX_READ_BYTES = 64 * 1024 * 1024;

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

export class KinemaReadOnlyAdapter {
  readonly #rootPath: string;
  readonly #expectedRootIdentity: string;
  readonly #maxReadBytes: number;

  constructor(options: { readonly rootPath: string; readonly expectedRootIdentity: string; readonly maxReadBytes?: number }) {
    if (options.rootPath.trim().length === 0 || !isAbsolute(options.rootPath)) throw new Error('KINEMA root must be an absolute local path');
    if (!SHA256.test(options.expectedRootIdentity)) throw new Error('KINEMA root identity must be an exact lowercase SHA-256');
    const maxReadBytes = options.maxReadBytes ?? KINEMA_DEFAULT_MAX_READ_BYTES;
    if (!Number.isSafeInteger(maxReadBytes) || maxReadBytes <= 0 || maxReadBytes > KINEMA_MAX_READ_BYTES) {
      throw new Error('KINEMA read limit is invalid');
    }
    this.#rootPath = options.rootPath;
    this.#expectedRootIdentity = options.expectedRootIdentity;
    this.#maxReadBytes = maxReadBytes;
  }

  async verifyRoot(): Promise<KinemaRootEvidence> {
    const root = await inspectRoot(this.#rootPath);
    return verifyRootAt(root.realPath, this.#expectedRootIdentity);
  }

  async readFile(relativePath: unknown): Promise<KinemaReadEvidence> {
    const canonical = canonicalizeKinemaRelativePath(relativePath);
    if (!canonical.allowed || !isKinemaReadPath(canonical.normalizedPath)) throw new Error('KINEMA read path is outside the allowlist');

    const root = await inspectRoot(this.#rootPath);
    await verifyRootAt(root.realPath, this.#expectedRootIdentity);
    const components = canonical.normalizedPath.split('/');
    let current = root.realPath;
    for (const component of components) {
      current = join(current, component);
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) throw new Error('KINEMA read path contains a link or reparse boundary');
    }
    const targetRealPath = await realpath(current);
    if (!isContained(root.realPath, targetRealPath)) throw new Error('KINEMA read path escapes the approved root');

    const result = await readStableRegularFile(targetRealPath, this.#maxReadBytes);
    const rootAfterRead = await inspectRoot(this.#rootPath);
    if (rootAfterRead.realPath !== root.realPath) throw new Error('KINEMA root changed while the source was being read');
    await verifyRootAt(root.realPath, this.#expectedRootIdentity);
    return {
      relativePath: canonical.normalizedPath,
      rootIdentity: this.#expectedRootIdentity,
      sizeBytes: result.bytes.length,
      sha256: sha256(result.bytes),
      bytes: result.bytes,
    };
  }
}

async function verifyRootAt(rootRealPath: string, expectedRootIdentity: string): Promise<KinemaRootEvidence> {
  const identityPath = join(rootRealPath, KINEMA_ROOT_IDENTITY_FILE);
  const identity = await readStableRegularFile(identityPath, 64 * 1024);
  const parsed = parseRootIdentity(identity.bytes);
  const rootIdentity = sha256(identity.bytes);
  if (rootIdentity !== expectedRootIdentity) throw new Error('KINEMA root identity mismatch');
  return { ...parsed, rootIdentity };
}

async function inspectRoot(rootPath: string): Promise<{ readonly realPath: string }> {
  const root = await lstat(rootPath);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('KINEMA root is unavailable or is a link/reparse boundary');
  return { realPath: await realpath(rootPath) };
}

async function readStableRegularFile(path: string, maxBytes: number): Promise<{ readonly bytes: Buffer }> {
  const noFollow = 'O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0;
  const handle = await open(path, constants.O_RDONLY | noFollow);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error('KINEMA source is not a regular file');
    if (before.nlink !== 1n) throw new Error('KINEMA source has an unexpected hard-link count');
    if (before.size > BigInt(maxBytes)) throw new Error('KINEMA source exceeds the read limit');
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

function parseRootIdentity(bytes: Buffer): { readonly bridgeId: typeof KINEMA_BRIDGE_ID; readonly workspaceKey: typeof KINEMA_WORKSPACE_KEY } {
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
  if (Object.keys(value).sort().join(',') !== 'bridgeId,rootNonce,schemaVersion,workspaceKey') {
    throw new Error('KINEMA root identity document contains unexpected fields');
  }
  return { bridgeId: KINEMA_BRIDGE_ID, workspaceKey: KINEMA_WORKSPACE_KEY };
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
