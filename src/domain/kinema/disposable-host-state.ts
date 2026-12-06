import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep, win32 as windowsPath } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import {
  parseKinemaHostRequest,
} from './host-transport-contract';
import type { KinemaHostDurableState, KinemaHostStateStore } from './outbound-host-client';

export const KINEMA_REHEARSAL_PREFIX = 'kinema-rehearsal-' as const;
export const KINEMA_REHEARSAL_MAX_STATE_FILES = 128;
export const KINEMA_REHEARSAL_MAX_STATE_BYTES = 128 * 1024;

const REHEARSAL_NAME = /^kinema-rehearsal-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const STATE_FILE = /^state-(\d{8})\.json$/;
const TEMP_STATE_FILE = /^\.state-(\d{8})-[0-9a-f-]{36}\.tmp$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;

interface StateJournalRecord {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly generation: number;
  readonly state: KinemaHostDurableState;
  readonly stateSha256: string;
}

export interface DisposableRehearsalPaths {
  readonly tempRoot: string;
  readonly rehearsalRoot: string;
  readonly stateDirectory: string;
  readonly runId: string;
}

/**
 * Append-only rehearsal state journal. It is intentionally unsuitable for a
 * live service: Gate 1 uses it only beneath one disposable temp rehearsal root.
 */
export class DisposableKinemaHostStateStore implements KinemaHostStateStore {
  readonly #paths: DisposableRehearsalPaths;

  private constructor(paths: DisposableRehearsalPaths) {
    this.#paths = paths;
  }

  static async open(options: {
    readonly rehearsalRoot: string;
    readonly expectedTempRoot?: string;
  }): Promise<DisposableKinemaHostStateStore> {
    const paths = await validateDisposableRehearsalRoot(options);
    await mkdir(paths.stateDirectory, { mode: 0o700 });
    await assertNoLinkDirectory(paths.stateDirectory, paths.rehearsalRoot);
    return new DisposableKinemaHostStateStore(paths);
  }

  async load(): Promise<KinemaHostDurableState> {
    await this.#assertSafeStateDirectory();
    const entries = await readdir(this.#paths.stateDirectory);
    if (entries.length > KINEMA_REHEARSAL_MAX_STATE_FILES) throw new Error('KINEMA rehearsal state journal exceeds its file limit');
    const finals = entries.filter((entry) => STATE_FILE.test(entry)).sort();
    for (const entry of entries) {
      if (!STATE_FILE.test(entry) && !TEMP_STATE_FILE.test(entry)) {
        throw new Error('KINEMA rehearsal state directory contains an unexpected file');
      }
    }
    if (finals.length === 0) return initialState();
    return (await this.#readRecord(finals.at(-1)!)).state;
  }

  async save(state: KinemaHostDurableState): Promise<void> {
    assertDurableState(state);
    const normalizedState = canonicalDurableState(state);
    await this.#assertSafeStateDirectory();
    const entries = await readdir(this.#paths.stateDirectory);
    if (entries.length >= KINEMA_REHEARSAL_MAX_STATE_FILES) throw new Error('KINEMA rehearsal state journal is full');
    const generations = entries
      .map((entry) => STATE_FILE.exec(entry))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]));
    const generation = (generations.length === 0 ? 0 : Math.max(...generations)) + 1;
    if (!Number.isSafeInteger(generation) || generation > 99_999_999) throw new Error('KINEMA rehearsal state generation is exhausted');

    const unsigned = {
      schemaVersion: 1 as const,
      runId: this.#paths.runId,
      generation,
      state: normalizedState,
    };
    const record: StateJournalRecord = { ...unsigned, stateSha256: sha256(canonicalJson(unsigned)) };
    const bytes = Buffer.from(canonicalJson(record), 'utf8');
    if (bytes.byteLength > KINEMA_REHEARSAL_MAX_STATE_BYTES) throw new Error('KINEMA rehearsal state exceeds its byte limit');

    const number = generation.toString().padStart(8, '0');
    const temporaryPath = join(this.#paths.stateDirectory, `.state-${number}-${randomUUID()}.tmp`);
    const finalPath = join(this.#paths.stateDirectory, `state-${number}.json`);
    const handle = await open(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertSafeRegularFile(temporaryPath, this.#paths.stateDirectory, bytes.byteLength);
    await rename(temporaryPath, finalPath);
    await assertSafeRegularFile(finalPath, this.#paths.stateDirectory, bytes.byteLength);
    await this.#assertSafeStateDirectory();
  }

  async #readRecord(fileName: string): Promise<StateJournalRecord> {
    const filePath = join(this.#paths.stateDirectory, fileName);
    const entry = await lstat(filePath);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size <= 0 || entry.size > KINEMA_REHEARSAL_MAX_STATE_BYTES) {
      throw new Error('KINEMA rehearsal state file is unsafe');
    }
    const handle = await open(filePath, constants.O_RDONLY | noFollowFlag());
    let bytes: Buffer;
    try {
      const before = await handle.stat();
      bytes = await handle.readFile();
      const after = await handle.stat();
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
        throw new Error('KINEMA rehearsal state changed while being read');
      }
    } finally {
      await handle.close();
    }
    await assertSafeRegularFile(filePath, this.#paths.stateDirectory, bytes.byteLength);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch {
      throw new Error('KINEMA rehearsal state is not valid UTF-8 JSON');
    }
    const record = parseStateRecord(parsed);
    if (canonicalJson(record) !== bytes.toString('utf8')) throw new Error('KINEMA rehearsal state is not canonical JSON');
    const { stateSha256: _ignored, ...unsigned } = record;
    if (sha256(canonicalJson(unsigned)) !== record.stateSha256) throw new Error('KINEMA rehearsal state hash mismatch');
    return record;
  }

  async #assertSafeStateDirectory(): Promise<void> {
    const refreshed = await validateDisposableRehearsalRoot({
      rehearsalRoot: this.#paths.rehearsalRoot,
      expectedTempRoot: this.#paths.tempRoot,
    });
    if (!samePath(refreshed.stateDirectory, this.#paths.stateDirectory)) throw new Error('KINEMA rehearsal state directory identity changed');
    await assertNoLinkDirectory(this.#paths.stateDirectory, this.#paths.rehearsalRoot);
  }
}

export async function validateDisposableRehearsalRoot(options: {
  readonly rehearsalRoot: string;
  readonly expectedTempRoot?: string;
}): Promise<DisposableRehearsalPaths> {
  if (!isAbsolute(options.rehearsalRoot)) throw new Error('KINEMA rehearsal root must be absolute');
  const requestedTemp = options.expectedTempRoot ?? tmpdir();
  if (!isAbsolute(requestedTemp)) throw new Error('KINEMA temporary root must be absolute');
  const tempRoot = await realpath(requestedTemp);
  if (isForbiddenWindowsTempDrive(tempRoot)) throw new Error('KINEMA rehearsal refuses a temporary root on E:\\');
  await assertNoReparseComponents(tempRoot);

  const rootEntry = await lstat(options.rehearsalRoot);
  if (!rootEntry.isDirectory() || rootEntry.isSymbolicLink()) throw new Error('KINEMA rehearsal root is unavailable or is a reparse boundary');
  const rehearsalRoot = await realpath(options.rehearsalRoot);
  const match = REHEARSAL_NAME.exec(basename(rehearsalRoot));
  if (!match || !samePath(dirname(rehearsalRoot), tempRoot)) {
    throw new Error('KINEMA rehearsal root must be one direct kinema-rehearsal-UUID child of the resolved temporary root');
  }
  if (!samePath(resolve(options.rehearsalRoot), rehearsalRoot)) throw new Error('KINEMA rehearsal root resolves through an alias or reparse boundary');
  await assertNoReparseComponents(rehearsalRoot);
  return {
    tempRoot,
    rehearsalRoot,
    stateDirectory: join(rehearsalRoot, 'state'),
    runId: match[1]!.toLowerCase(),
  };
}

export function isForbiddenWindowsTempDrive(path: string, platform = process.platform): boolean {
  return platform === 'win32' && windowsPath.parse(path).root.slice(0, 2).toLocaleUpperCase('en-US') === 'E:';
}

function parseStateRecord(value: unknown): StateJournalRecord {
  if (!isPlainObject(value) || !hasExactKeys(value, ['schemaVersion', 'runId', 'generation', 'state', 'stateSha256'])) {
    throw new Error('KINEMA rehearsal state record contains missing or unknown fields');
  }
  if (value.schemaVersion !== 1 || typeof value.runId !== 'string' || !UUID.test(value.runId) ||
    !Number.isSafeInteger(value.generation) || (value.generation as number) < 1 || !SHA256.test(String(value.stateSha256))) {
    throw new Error('KINEMA rehearsal state record metadata is invalid');
  }
  const state = parseDurableState(value.state);
  return {
    schemaVersion: 1,
    runId: value.runId,
    generation: value.generation as number,
    state,
    stateSha256: String(value.stateSha256),
  };
}

function parseDurableState(value: unknown): KinemaHostDurableState {
  if (!isPlainObject(value) || !hasExactKeys(value, ['lastAcceptedSequence', 'lastHubReceiptId', 'pending', 'consecutiveFailures'])) {
    throw new Error('KINEMA rehearsal durable state contains missing or unknown fields');
  }
  const state: KinemaHostDurableState = {
    lastAcceptedSequence: Number(value.lastAcceptedSequence),
    lastHubReceiptId: value.lastHubReceiptId === null ? null : String(value.lastHubReceiptId),
    pending: value.pending === null ? null : parsePendingEnvelope(value.pending),
    consecutiveFailures: Number(value.consecutiveFailures),
  };
  assertDurableState(state);
  return state;
}

function canonicalDurableState(state: KinemaHostDurableState): KinemaHostDurableState {
  return {
    lastAcceptedSequence: state.lastAcceptedSequence,
    lastHubReceiptId: state.lastHubReceiptId,
    pending: state.pending === null ? null : parsePendingEnvelope(state.pending),
    consecutiveFailures: state.consecutiveFailures,
  };
}

function parsePendingEnvelope(value: unknown): NonNullable<KinemaHostDurableState['pending']> {
  const raw = Buffer.from(canonicalJson(value), 'utf8');
  const parsed = parseKinemaHostRequest(raw);
  if (!parsed.ok) throw new Error(`KINEMA pending envelope is invalid: ${parsed.message}`);
  return parsed.value;
}

function assertDurableState(state: KinemaHostDurableState): void {
  if (!Number.isSafeInteger(state.lastAcceptedSequence) || state.lastAcceptedSequence < 0) {
    throw new Error('KINEMA last accepted sequence is invalid');
  }
  if (!(state.lastHubReceiptId === null || UUID.test(state.lastHubReceiptId))) throw new Error('KINEMA last receipt id is invalid');
  if (!Number.isSafeInteger(state.consecutiveFailures) || state.consecutiveFailures < 0 || state.consecutiveFailures > 32) {
    throw new Error('KINEMA failure count is invalid');
  }
  if (state.pending !== null && state.pending.sequence !== state.lastAcceptedSequence + 1) {
    throw new Error('KINEMA pending envelope sequence is not the next sequence');
  }
}

async function assertNoReparseComponents(path: string): Promise<void> {
  const root = parse(path).root;
  let current = root;
  const parts = relative(root, path).split(sep).filter(Boolean);
  for (const part of parts) {
    current = join(current, part);
    const entry = await lstat(current);
    if (entry.isSymbolicLink()) throw new Error('KINEMA rehearsal path contains a symlink, junction, or reparse boundary');
  }
}

async function assertNoLinkDirectory(path: string, requiredParent: string): Promise<void> {
  const entry = await lstat(path);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('KINEMA rehearsal state directory is unsafe');
  const resolved = await realpath(path);
  if (!samePath(dirname(resolved), requiredParent) || !samePath(resolved, path)) {
    throw new Error('KINEMA rehearsal state directory escapes its disposable root');
  }
}

async function assertSafeRegularFile(path: string, directory: string, expectedBytes: number): Promise<void> {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size !== expectedBytes) {
    throw new Error('KINEMA rehearsal state file identity is unsafe');
  }
  const resolved = await realpath(path);
  if (!samePath(dirname(resolved), directory)) throw new Error('KINEMA rehearsal state file escapes its state directory');
}

function noFollowFlag(): number {
  return process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
}

function initialState(): KinemaHostDurableState {
  return { lastAcceptedSequence: 0, lastHubReceiptId: null, pending: null, consecutiveFailures: 0 };
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? resolve(left).toLocaleLowerCase('en-US') === resolve(right).toLocaleLowerCase('en-US')
    : resolve(left) === resolve(right);
}

function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}
