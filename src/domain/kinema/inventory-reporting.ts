import { createHash } from 'node:crypto';

import { KINEMA_BRIDGE_ID, KINEMA_WORKSPACE_KEY } from './bridge-contract';
import {
  canonicalizeKinemaInventory,
  type KinemaDiscoveryEvidence,
} from './read-only-adapter';

export const KINEMA_INVENTORY_REPORT_SCHEMA_VERSION = 1 as const;
export const KINEMA_INVENTORY_MAX_PREFIXES = 3;
export const KINEMA_INVENTORY_MAX_ENTRIES = 256;
export const KINEMA_INVENTORY_MAX_REPORT_BYTES = 4 * 1024;

const SHA256 = /^[0-9a-f]{64}$/;

export interface KinemaInventorySnapshotEntry {
  readonly relativePathSha256: string;
  readonly contentSha256: string;
  readonly sizeBytes: number;
}

export interface KinemaInventorySnapshot {
  readonly schemaVersion: typeof KINEMA_INVENTORY_REPORT_SCHEMA_VERSION;
  readonly rootIdentitySha256: string;
  readonly inventorySha256: string;
  readonly entries: readonly KinemaInventorySnapshotEntry[];
}

export interface KinemaInventoryChangeGroup {
  readonly count: number;
  readonly sha256: string;
}

export interface KinemaInventoryChangeReport {
  readonly schemaVersion: typeof KINEMA_INVENTORY_REPORT_SCHEMA_VERSION;
  readonly kind: 'inventory_change_report';
  readonly bridgeId: typeof KINEMA_BRIDGE_ID;
  readonly workspaceKey: typeof KINEMA_WORKSPACE_KEY;
  readonly rootIdentitySha256: string;
  readonly previousInventorySha256: string | null;
  readonly currentInventorySha256: string;
  readonly added: KinemaInventoryChangeGroup;
  readonly modified: KinemaInventoryChangeGroup;
  readonly removed: KinemaInventoryChangeGroup;
  readonly unchanged: KinemaInventoryChangeGroup;
  readonly reportSha256: string;
}

export interface KinemaInventoryReportReceipt {
  readonly schemaVersion: typeof KINEMA_INVENTORY_REPORT_SCHEMA_VERSION;
  readonly accepted: true;
  readonly reportSha256: string;
}

export interface KinemaInventoryReportReceiver {
  /** Gate 4A injects an in-memory receiver only. A live transport is not registered here. */
  receive(body: Uint8Array): Promise<KinemaInventoryReportReceipt>;
}

export type KinemaInventoryReportParseDecision =
  | { readonly ok: true; readonly value: KinemaInventoryChangeReport }
  | { readonly ok: false; readonly code: 'malformed' | 'oversized' };

interface ChangeRecord {
  readonly relativePathSha256: string;
  readonly previousContentSha256: string | null;
  readonly currentContentSha256: string | null;
  readonly previousSizeBytes: number | null;
  readonly currentSizeBytes: number | null;
}

export function createKinemaInventorySnapshot(
  evidence: readonly KinemaDiscoveryEvidence[],
): KinemaInventorySnapshot {
  if (evidence.length < 1 || evidence.length > KINEMA_INVENTORY_MAX_PREFIXES) {
    throw new Error('KINEMA inventory evidence prefix count is outside the Gate 4A bound');
  }
  const rootIdentitySha256 = evidence[0]!.rootIdentity;
  if (!SHA256.test(rootIdentitySha256) || evidence.some((item) => item.rootIdentity !== rootIdentitySha256)) {
    throw new Error('KINEMA inventory evidence root identities do not match');
  }

  const prefixes = evidence.map((item) => item.prefix);
  const allEntries = evidence.flatMap((item) => {
    if (item.entries.some((entry) => !entry.relativePath.startsWith(`${item.prefix}/`))) {
      throw new Error('KINEMA inventory evidence contains an entry outside its prefix');
    }
    const canonical = canonicalizeKinemaInventory(item.entries, [item.prefix]);
    const totalBytes = canonical.entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    if (canonical.inventorySha256 !== item.inventorySha256 || totalBytes !== item.totalBytes ||
        !Number.isSafeInteger(item.entriesVisited) || item.entriesVisited < canonical.entries.length ||
        item.entriesVisited > KINEMA_INVENTORY_MAX_ENTRIES) {
      throw new Error('KINEMA inventory evidence digest is invalid');
    }
    return canonical.entries;
  });
  if (allEntries.length > KINEMA_INVENTORY_MAX_ENTRIES) {
    throw new Error('KINEMA inventory evidence exceeds the Gate 4A entry bound');
  }
  const canonical = canonicalizeKinemaInventory(allEntries, prefixes);
  const entries = canonical.entries
    .map((entry): KinemaInventorySnapshotEntry => ({
      relativePathSha256: sha256(entry.relativePath),
      contentSha256: entry.sha256,
      sizeBytes: entry.sizeBytes,
    }))
    .sort((left, right) => left.relativePathSha256.localeCompare(right.relativePathSha256, 'en-US'));
  const inventorySha256 = snapshotDigest(rootIdentitySha256, entries);
  const snapshot: KinemaInventorySnapshot = {
    schemaVersion: KINEMA_INVENTORY_REPORT_SCHEMA_VERSION,
    rootIdentitySha256,
    inventorySha256,
    entries,
  };
  validateSnapshot(snapshot);
  return snapshot;
}

export function buildKinemaInventoryChangeReport(
  previous: KinemaInventorySnapshot | null,
  current: KinemaInventorySnapshot,
): KinemaInventoryChangeReport {
  validateSnapshot(current);
  if (previous !== null) {
    validateSnapshot(previous);
    if (previous.rootIdentitySha256 !== current.rootIdentitySha256) {
      throw new Error('KINEMA inventory snapshots belong to different roots');
    }
  }

  const previousByPath = new Map((previous?.entries ?? []).map((entry) => [entry.relativePathSha256, entry]));
  const currentByPath = new Map(current.entries.map((entry) => [entry.relativePathSha256, entry]));
  const added: ChangeRecord[] = [];
  const modified: ChangeRecord[] = [];
  const removed: ChangeRecord[] = [];
  const unchanged: ChangeRecord[] = [];

  for (const entry of current.entries) {
    const prior = previousByPath.get(entry.relativePathSha256);
    if (!prior) {
      added.push(changeRecord(null, entry));
    } else if (prior.contentSha256 !== entry.contentSha256 || prior.sizeBytes !== entry.sizeBytes) {
      modified.push(changeRecord(prior, entry));
    } else {
      unchanged.push(changeRecord(prior, entry));
    }
  }
  for (const entry of previous?.entries ?? []) {
    if (!currentByPath.has(entry.relativePathSha256)) removed.push(changeRecord(entry, null));
  }

  const unsigned = {
    schemaVersion: KINEMA_INVENTORY_REPORT_SCHEMA_VERSION,
    kind: 'inventory_change_report' as const,
    bridgeId: KINEMA_BRIDGE_ID,
    workspaceKey: KINEMA_WORKSPACE_KEY,
    rootIdentitySha256: current.rootIdentitySha256,
    previousInventorySha256: previous?.inventorySha256 ?? null,
    currentInventorySha256: current.inventorySha256,
    added: changeGroup(added),
    modified: changeGroup(modified),
    removed: changeGroup(removed),
    unchanged: changeGroup(unchanged),
  };
  return { ...unsigned, reportSha256: sha256(canonicalJson(unsigned)) };
}

export function serializeKinemaInventoryChangeReport(report: KinemaInventoryChangeReport): Uint8Array {
  validateReport(report);
  const body = Buffer.from(canonicalJson(report), 'utf8');
  if (body.byteLength > KINEMA_INVENTORY_MAX_REPORT_BYTES) {
    throw new Error('KINEMA inventory report exceeds the Gate 4A payload bound');
  }
  return body;
}

export function parseKinemaInventoryChangeReport(raw: Uint8Array): KinemaInventoryReportParseDecision {
  if (raw.byteLength > KINEMA_INVENTORY_MAX_REPORT_BYTES) return { ok: false, code: 'oversized' };
  let source: string;
  let parsed: unknown;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    parsed = JSON.parse(source) as unknown;
  } catch {
    return { ok: false, code: 'malformed' };
  }
  try {
    validateReport(parsed);
    const normalized = normalizeReport(parsed);
    if (source !== canonicalJson(normalized)) return { ok: false, code: 'malformed' };
    return { ok: true, value: normalized };
  } catch {
    return { ok: false, code: 'malformed' };
  }
}

export async function submitKinemaInventoryReport(input: {
  readonly previous: KinemaInventorySnapshot | null;
  readonly currentEvidence: readonly KinemaDiscoveryEvidence[];
  readonly receiver: KinemaInventoryReportReceiver;
}): Promise<{
  readonly snapshot: KinemaInventorySnapshot;
  readonly report: KinemaInventoryChangeReport;
  readonly receipt: KinemaInventoryReportReceipt;
}> {
  const snapshot = createKinemaInventorySnapshot(input.currentEvidence);
  const report = buildKinemaInventoryChangeReport(input.previous, snapshot);
  const receipt = await input.receiver.receive(serializeKinemaInventoryChangeReport(report));
  if (!isPlainObject(receipt) || !hasExactKeys(receipt, ['schemaVersion', 'accepted', 'reportSha256']) ||
      receipt.schemaVersion !== KINEMA_INVENTORY_REPORT_SCHEMA_VERSION || receipt.accepted !== true ||
      receipt.reportSha256 !== report.reportSha256) {
    throw new Error('KINEMA inventory receiver returned an invalid receipt');
  }
  return { snapshot, report, receipt };
}

function validateSnapshot(value: KinemaInventorySnapshot): void {
  const candidate: unknown = value;
  if (!isPlainObject(candidate) || !hasExactKeys(candidate, ['schemaVersion', 'rootIdentitySha256', 'inventorySha256', 'entries']) ||
      candidate.schemaVersion !== KINEMA_INVENTORY_REPORT_SCHEMA_VERSION ||
      typeof candidate.rootIdentitySha256 !== 'string' || !SHA256.test(candidate.rootIdentitySha256) ||
      typeof candidate.inventorySha256 !== 'string' || !SHA256.test(candidate.inventorySha256) ||
      !Array.isArray(candidate.entries) || candidate.entries.length > KINEMA_INVENTORY_MAX_ENTRIES) {
    throw new Error('KINEMA inventory snapshot is invalid');
  }
  const seen = new Set<string>();
  const entries: KinemaInventorySnapshotEntry[] = [];
  for (const entry of candidate.entries) {
    if (!isPlainObject(entry) || !hasExactKeys(entry, ['relativePathSha256', 'contentSha256', 'sizeBytes']) ||
        typeof entry.relativePathSha256 !== 'string' || !SHA256.test(entry.relativePathSha256) ||
        typeof entry.contentSha256 !== 'string' || !SHA256.test(entry.contentSha256) ||
        typeof entry.sizeBytes !== 'number' || !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0 ||
        seen.has(entry.relativePathSha256)) {
      throw new Error('KINEMA inventory snapshot entry is invalid');
    }
    seen.add(entry.relativePathSha256);
    entries.push({
      relativePathSha256: entry.relativePathSha256,
      contentSha256: entry.contentSha256,
      sizeBytes: entry.sizeBytes,
    });
  }
  const sorted = [...entries].sort((left, right) => left.relativePathSha256.localeCompare(right.relativePathSha256, 'en-US'));
  if (entries.some((entry, index) => entry.relativePathSha256 !== sorted[index]!.relativePathSha256) ||
      snapshotDigest(candidate.rootIdentitySha256, entries) !== candidate.inventorySha256) {
    throw new Error('KINEMA inventory snapshot digest is invalid');
  }
}

function validateReport(value: unknown): asserts value is KinemaInventoryChangeReport {
  if (!isPlainObject(value) || !hasExactKeys(value, [
    'schemaVersion', 'kind', 'bridgeId', 'workspaceKey', 'rootIdentitySha256',
    'previousInventorySha256', 'currentInventorySha256', 'added', 'modified',
    'removed', 'unchanged', 'reportSha256',
  ]) || value.schemaVersion !== KINEMA_INVENTORY_REPORT_SCHEMA_VERSION || value.kind !== 'inventory_change_report' ||
      value.bridgeId !== KINEMA_BRIDGE_ID || value.workspaceKey !== KINEMA_WORKSPACE_KEY ||
      typeof value.rootIdentitySha256 !== 'string' || !SHA256.test(value.rootIdentitySha256) ||
      !(value.previousInventorySha256 === null ||
        (typeof value.previousInventorySha256 === 'string' && SHA256.test(value.previousInventorySha256))) ||
      typeof value.currentInventorySha256 !== 'string' || !SHA256.test(value.currentInventorySha256) ||
      !isChangeGroup(value.added) || !isChangeGroup(value.modified) || !isChangeGroup(value.removed) ||
      !isChangeGroup(value.unchanged) || typeof value.reportSha256 !== 'string' || !SHA256.test(value.reportSha256)) {
    throw new Error('KINEMA inventory report is invalid');
  }
  const count = value.added.count + value.modified.count + value.removed.count + value.unchanged.count;
  if (count > KINEMA_INVENTORY_MAX_ENTRIES * 2) throw new Error('KINEMA inventory report count exceeds the bound');
  const report = value as unknown as KinemaInventoryChangeReport;
  if (sha256(canonicalJson(unsignedReport(report))) !== report.reportSha256) {
    throw new Error('KINEMA inventory report digest is invalid');
  }
}

function isChangeGroup(value: unknown): value is KinemaInventoryChangeGroup {
  return isPlainObject(value) && hasExactKeys(value, ['count', 'sha256']) &&
    typeof value.count === 'number' && Number.isSafeInteger(value.count) &&
    value.count >= 0 && value.count <= KINEMA_INVENTORY_MAX_ENTRIES &&
    typeof value.sha256 === 'string' && SHA256.test(value.sha256);
}

function changeRecord(
  previous: KinemaInventorySnapshotEntry | null,
  current: KinemaInventorySnapshotEntry | null,
): ChangeRecord {
  const identity = current?.relativePathSha256 ?? previous?.relativePathSha256;
  if (!identity) throw new Error('KINEMA inventory change has no path identity');
  return {
    relativePathSha256: identity,
    previousContentSha256: previous?.contentSha256 ?? null,
    currentContentSha256: current?.contentSha256 ?? null,
    previousSizeBytes: previous?.sizeBytes ?? null,
    currentSizeBytes: current?.sizeBytes ?? null,
  };
}

function changeGroup(records: readonly ChangeRecord[]): KinemaInventoryChangeGroup {
  const sorted = [...records].sort((left, right) => left.relativePathSha256.localeCompare(right.relativePathSha256, 'en-US'));
  return { count: sorted.length, sha256: sha256(canonicalJson(sorted)) };
}

function unsignedReport(value: Omit<KinemaInventoryChangeReport, 'reportSha256'> | KinemaInventoryChangeReport) {
  return {
    schemaVersion: KINEMA_INVENTORY_REPORT_SCHEMA_VERSION,
    kind: 'inventory_change_report' as const,
    bridgeId: KINEMA_BRIDGE_ID,
    workspaceKey: KINEMA_WORKSPACE_KEY,
    rootIdentitySha256: value.rootIdentitySha256,
    previousInventorySha256: value.previousInventorySha256,
    currentInventorySha256: value.currentInventorySha256,
    added: { count: value.added.count, sha256: value.added.sha256 },
    modified: { count: value.modified.count, sha256: value.modified.sha256 },
    removed: { count: value.removed.count, sha256: value.removed.sha256 },
    unchanged: { count: value.unchanged.count, sha256: value.unchanged.sha256 },
  };
}

function normalizeReport(value: KinemaInventoryChangeReport): KinemaInventoryChangeReport {
  return { ...unsignedReport(value), reportSha256: value.reportSha256 };
}

function snapshotDigest(rootIdentitySha256: string, entries: readonly KinemaInventorySnapshotEntry[]): string {
  return sha256(canonicalJson({ rootIdentitySha256, entries }));
}

function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}
