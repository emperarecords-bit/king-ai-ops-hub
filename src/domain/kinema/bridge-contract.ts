import { createHash } from 'node:crypto';

export const KINEMA_BRIDGE_ID = 'kinema-local-v1' as const;
export const KINEMA_WORKSPACE_KEY = 'cosmic-core' as const;
export const KINEMA_CONTRACT_VERSION = 1 as const;
export const KINEMA_READ_PREFIXES = ['pilot/', 'assets/', 'reports/', 'output/', 'jobs/completed/'] as const;
export const KINEMA_HANDOFF_WRITE_PREFIX = 'jobs/pending/' as const;

const SHA256 = /^[0-9a-f]{64}$/;
const SHOT_ID = /^KC-S\d{2}E\d{2}-Sc\d+-\d{2}$/;
const SAFE_SEGMENT = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,99}$/u;

export type KinemaDialogueStatus = 'silent' | 'pending' | 'ready' | 'locked';

export interface CanonicalKinemaHandoff {
  readonly contractVersion: typeof KINEMA_CONTRACT_VERSION;
  readonly bridgeId: typeof KINEMA_BRIDGE_ID;
  readonly workspaceKey: typeof KINEMA_WORKSPACE_KEY;
  readonly rootIdentity: string;
  readonly shotId: string;
  readonly jobTarget: string;
  readonly sourceBlend: {
    readonly relativePath: string;
    readonly sha256: string;
  };
  readonly framing: string;
  readonly lensMm: number;
  readonly frameRange: {
    readonly start: number;
    readonly end: number;
    readonly duration: number;
  };
  readonly assetPaths: readonly string[];
  readonly dialogue: {
    readonly status: KinemaDialogueStatus;
    readonly relativePath: string | null;
  };
  readonly expectedOutputs: {
    readonly workingBlendPath: string;
    readonly provenanceReportPath: string;
  };
}

export type KinemaHandoffDecision =
  | {
      readonly allowed: true;
      readonly handoff: CanonicalKinemaHandoff;
      readonly canonicalJson: string;
      readonly canonicalSha256: string;
    }
  | { readonly allowed: false; readonly reason: string };

export type KinemaPathDecision =
  | { readonly allowed: true; readonly normalizedPath: string; readonly collisionKey: string }
  | { readonly allowed: false; readonly reason: string };

/**
 * Canonical manifest paths always use forward slashes, even though the future
 * bridge host is Windows. Converting them to a host path belongs to the
 * separately gated host adapter, after root-identity and no-link checks.
 */
export function canonicalizeKinemaRelativePath(input: unknown): KinemaPathDecision {
  if (typeof input !== 'string' || input.length === 0) return { allowed: false, reason: 'path must be a non-empty string' };
  if (input !== input.normalize('NFC')) return { allowed: false, reason: 'path must already be NFC-normalized' };
  if (Buffer.byteLength(input, 'utf8') > 240) return { allowed: false, reason: 'path exceeds 240 UTF-8 bytes' };
  if (input.startsWith('/') || input.startsWith('\\') || input.includes('\\') || /^[A-Za-z]:/.test(input)) {
    return { allowed: false, reason: 'absolute, UNC, drive, and backslash paths are denied' };
  }
  if (/[\0-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(input)) {
    return { allowed: false, reason: 'control and invisible direction-changing characters are denied' };
  }
  const parts = input.split('/');
  if (parts.length > 16) return { allowed: false, reason: 'path depth exceeds 16 segments' };
  for (const part of parts) {
    if (!SAFE_SEGMENT.test(part) || part.startsWith('.') || part.endsWith('.') || part.endsWith(' ')) {
      return { allowed: false, reason: 'path contains an empty, dot-prefixed, whitespace, or unsafe segment' };
    }
  }
  const normalizedPath = parts.join('/');
  return { allowed: true, normalizedPath, collisionKey: normalizedPath.toLocaleLowerCase('en-US') };
}

export function isKinemaReadPath(input: unknown): boolean {
  const path = canonicalizeKinemaRelativePath(input);
  return path.allowed && KINEMA_READ_PREFIXES.some((prefix) => path.normalizedPath.startsWith(prefix));
}

export function isKinemaHandoffTarget(input: unknown, shotId: string): boolean {
  const path = canonicalizeKinemaRelativePath(input);
  return path.allowed && path.normalizedPath === `${KINEMA_HANDOFF_WRITE_PREFIX}${shotId}.json`;
}

export function canonicalizeKinemaHandoff(input: {
  readonly workspaceKey: unknown;
  readonly rootIdentity: unknown;
  readonly shotId: unknown;
  readonly jobTarget: unknown;
  readonly sourceBlendPath: unknown;
  readonly expectedSourceSha256: unknown;
  readonly framing: unknown;
  readonly lensMm: unknown;
  readonly startFrame: unknown;
  readonly endFrame: unknown;
  readonly durationFrames: unknown;
  readonly assetPaths: unknown;
  readonly dialogueStatus: unknown;
  readonly dialoguePath?: unknown;
  readonly workingBlendPath: unknown;
  readonly provenanceReportPath: unknown;
}): KinemaHandoffDecision {
  if (input.workspaceKey !== KINEMA_WORKSPACE_KEY) return deny('handoff is limited to the cosmic-core workspace');
  if (typeof input.rootIdentity !== 'string' || !SHA256.test(input.rootIdentity)) return deny('root identity must be an exact lowercase SHA-256');
  if (typeof input.shotId !== 'string' || !SHOT_ID.test(input.shotId)) return deny('shot id must match KC-SxxExx-Scx-xx');
  if (!isKinemaHandoffTarget(input.jobTarget, input.shotId)) return deny('job target must be the exact shot JSON under jobs/pending');

  const sourceBlend = requirePath(input.sourceBlendPath, ['pilot/', 'work/'], '.blend', 'source blend');
  if (!sourceBlend.allowed) return sourceBlend;
  if (typeof input.expectedSourceSha256 !== 'string' || !SHA256.test(input.expectedSourceSha256)) return deny('source blend requires an exact lowercase SHA-256');
  if (typeof input.framing !== 'string' || input.framing.trim().length === 0 || input.framing.length > 500) return deny('framing must be 1-500 characters');
  if (typeof input.lensMm !== 'number' || !Number.isFinite(input.lensMm) || input.lensMm < 1 || input.lensMm > 300) return deny('lens must be between 1 and 300 mm');

  if (!Number.isSafeInteger(input.startFrame) || !Number.isSafeInteger(input.endFrame) || !Number.isSafeInteger(input.durationFrames)) {
    return deny('frame range values must be safe integers');
  }
  const start = input.startFrame as number;
  const end = input.endFrame as number;
  const duration = input.durationFrames as number;
  if (start < 0 || end < start || duration !== end - start + 1) return deny('duration must exactly match the inclusive frame range');

  if (!Array.isArray(input.assetPaths) || input.assetPaths.length > 64) return deny('asset paths must be an array of at most 64 entries');
  const assets: string[] = [];
  const seenAssets = new Set<string>();
  for (const candidate of input.assetPaths) {
    const asset = requirePath(candidate, ['assets/', 'pilot/'], null, 'asset');
    if (!asset.allowed) return asset;
    const collisionKey = asset.path.toLocaleLowerCase('en-US');
    if (seenAssets.has(collisionKey)) return deny('asset paths must be unique by collision key');
    seenAssets.add(collisionKey);
    assets.push(asset.path);
  }
  assets.sort((a, b) => a.localeCompare(b, 'en-US'));

  if (!isDialogueStatus(input.dialogueStatus)) return deny('dialogue status is invalid');
  let dialoguePath: string | null = null;
  if (input.dialoguePath != null) {
    const dialogue = requirePath(input.dialoguePath, ['output/voice/'], '.wav', 'dialogue');
    if (!dialogue.allowed) return dialogue;
    dialoguePath = dialogue.path;
  }
  if (input.dialogueStatus === 'silent' && dialoguePath !== null) return deny('silent shots cannot carry a dialogue path');
  if ((input.dialogueStatus === 'ready' || input.dialogueStatus === 'locked') && dialoguePath === null) return deny('ready or locked dialogue requires a WAV path');

  const workingBlend = requirePath(input.workingBlendPath, ['work/'], '.blend', 'working blend output');
  if (!workingBlend.allowed) return workingBlend;
  const report = requirePath(input.provenanceReportPath, ['reports/shots/'], '.json', 'provenance report output');
  if (!report.allowed) return report;

  const handoff: CanonicalKinemaHandoff = {
    contractVersion: KINEMA_CONTRACT_VERSION,
    bridgeId: KINEMA_BRIDGE_ID,
    workspaceKey: KINEMA_WORKSPACE_KEY,
    rootIdentity: input.rootIdentity,
    shotId: input.shotId,
    jobTarget: `${KINEMA_HANDOFF_WRITE_PREFIX}${input.shotId}.json`,
    sourceBlend: { relativePath: sourceBlend.path, sha256: input.expectedSourceSha256 },
    framing: input.framing.trim(),
    lensMm: input.lensMm,
    frameRange: { start, end, duration },
    assetPaths: assets,
    dialogue: { status: input.dialogueStatus, relativePath: dialoguePath },
    expectedOutputs: {
      workingBlendPath: workingBlend.path,
      provenanceReportPath: report.path,
    },
  };
  const canonicalJson = `${JSON.stringify(handoff)}\n`;
  return {
    allowed: true,
    handoff,
    canonicalJson,
    canonicalSha256: createHash('sha256').update(Buffer.from(canonicalJson, 'utf8')).digest('hex'),
  };
}

function requirePath(
  value: unknown,
  prefixes: readonly string[],
  extension: string | null,
  label: string,
): { readonly allowed: true; readonly path: string } | { readonly allowed: false; readonly reason: string } {
  const path = canonicalizeKinemaRelativePath(value);
  if (!path.allowed) return deny(`${label}: ${path.reason}`);
  if (!prefixes.some((prefix) => path.normalizedPath.startsWith(prefix))) return deny(`${label} is outside its allowed prefix`);
  if (extension !== null && !path.normalizedPath.toLocaleLowerCase('en-US').endsWith(extension)) return deny(`${label} must end in ${extension}`);
  return { allowed: true, path: path.normalizedPath };
}

function isDialogueStatus(value: unknown): value is KinemaDialogueStatus {
  return value === 'silent' || value === 'pending' || value === 'ready' || value === 'locked';
}

function deny(reason: string): { readonly allowed: false; readonly reason: string } {
  return { allowed: false, reason };
}
