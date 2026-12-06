import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, request as httpsRequest, type Server } from 'node:https';
import { createConnection } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve, win32 as windowsPath } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  KINEMA_HOST_CAPABILITIES_OFF,
  KINEMA_HOST_MAX_REQUEST_BYTES,
  KINEMA_HOST_PROTOCOL_VERSION,
  hashKinemaCredentialSecret,
  parseKinemaHostRequest,
  serializeKinemaMessage,
  type KinemaHostEnvelope,
} from '../../src/domain/kinema/host-transport-contract';
import {
  InMemoryKinemaHostCredentialStore,
  KinemaHostReceiver,
  type KinemaHostCredentialRecord,
} from '../../src/domain/kinema/host-receiver';
import {
  KINEMA_HOST_ENDPOINT_PATH,
  KinemaOutboundHostClient,
  type KinemaHostCredentialSource,
  type KinemaOutboundRequest,
  type KinemaOutboundResponse,
  type KinemaOutboundTransport,
} from '../../src/domain/kinema/outbound-host-client';
import { DisposableKinemaHostStateStore, validateDisposableRehearsalRoot } from '../../src/domain/kinema/disposable-host-state';
import { KINEMA_ROOT_IDENTITY_FILE, KinemaReadOnlyAdapter } from '../../src/domain/kinema/read-only-adapter';

const CONFIRMATION_FLAG = '--confirm-disposable-rehearsal';
const HOST_VERSION = '1.0.0';
const FIXTURE_SHOT_ID = 'KC-S01E01-Sc1-01';
const MAX_TLS_FILE_BYTES = 128 * 1024;
const LOCK_SIGNAL_TIMEOUT_MS = 5_000;
const LOCKED_FIXTURE_BYTES = Buffer.from('exclusive-lock-fixture\n', 'utf8');

export interface DisposableRehearsalArguments {
  readonly rehearsalRoot: string;
  readonly pfxPath: string;
  readonly caPath: string;
}

export function parseDisposableRehearsalArguments(argv: readonly string[]): DisposableRehearsalArguments {
  if (!argv.includes(CONFIRMATION_FLAG)) {
    throw new Error(`explicit ${CONFIRMATION_FLAG} is required`);
  }
  const allowed = new Set([CONFIRMATION_FLAG, '--root', '--pfx', '--ca']);
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!allowed.has(argument)) throw new Error(`unknown rehearsal argument: ${argument}`);
    if (argument === CONFIRMATION_FLAG) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith('--') || values.has(argument)) throw new Error(`rehearsal argument ${argument} is missing or duplicated`);
    values.set(argument, value);
    index += 1;
  }
  const rehearsalRoot = values.get('--root');
  const pfxPath = values.get('--pfx');
  const caPath = values.get('--ca');
  if (!rehearsalRoot || !pfxPath || !caPath) throw new Error('rehearsal root, PFX, and CA paths are required');
  if (![rehearsalRoot, pfxPath, caPath].every(isAbsolute)) throw new Error('all rehearsal paths must be absolute');
  return { rehearsalRoot, pfxPath, caPath };
}

export function assertLoopbackOnly(address: string | null | undefined): void {
  const normalized = address?.toLocaleLowerCase('en-US');
  if (normalized !== '127.0.0.1' && normalized !== '::ffff:127.0.0.1') {
    throw new Error('KINEMA rehearsal receiver accepted a non-loopback connection');
  }
}

export async function runDisposableHostRehearsal(
  args: DisposableRehearsalArguments,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  if (process.platform !== 'win32') throw new Error('live disposable KINEMA rehearsal is Windows-only');
  const passphrase = env.KINEMA_REHEARSAL_PFX_PASSWORD;
  if (!passphrase || passphrase.length < 32) throw new Error('ephemeral rehearsal TLS passphrase is unavailable');
  const paths = await validateDisposableRehearsalRoot({ rehearsalRoot: args.rehearsalRoot });
  const fixtureRoot = await requireDirectDirectory(join(paths.rehearsalRoot, 'root'), paths.rehearsalRoot);
  const pfx = await readBoundedDirectFile(args.pfxPath, join(paths.rehearsalRoot, 'tls'), MAX_TLS_FILE_BYTES);
  const ca = await readBoundedDirectFile(args.caPath, join(paths.rehearsalRoot, 'tls'), MAX_TLS_FILE_BYTES);
  const state = await DisposableKinemaHostStateStore.open({ rehearsalRoot: paths.rehearsalRoot, expectedTempRoot: paths.tempRoot });

  const secret = randomBytes(32).toString('base64url');
  const credentialId = randomUUID();
  const hostInstanceId = randomUUID();
  const credentialHash = hashKinemaCredentialSecret(secret);
  let credential = makeCredential({
    credentialId,
    hostInstanceId,
    tokenHashHex: credentialHash.hashHex,
    tokenSaltHex: credentialHash.saltHex,
    paused: true,
    killSwitchTripped: false,
    controlVersion: 1,
  });
  const store = new InMemoryKinemaHostCredentialStore();
  store.addCredential(credential);
  const receiver = new KinemaHostReceiver({
    store,
    minimumHostVersion: HOST_VERSION,
    maximumHostVersion: HOST_VERSION,
  });
  const server = createLoopbackReceiver(receiver, pfx, passphrase);
  const port = await listenLoopback(server);
  const transport = new LoopbackHttpsTransport(ca);
  const credentialSource: KinemaHostCredentialSource = {
    async getCredential() {
      return { credentialId, secret };
    },
  };
  const client = (outbound: KinemaOutboundTransport) => new KinemaOutboundHostClient({
    endpoint: `https://127.0.0.1:${port}${KINEMA_HOST_ENDPOINT_PATH}`,
    hostInstanceId,
    hostVersion: HOST_VERSION,
    installedContractSha256: sha256('kinema-disposable-rehearsal-contract-v1'),
    credentials: credentialSource,
    state,
    transport: outbound,
  });

  try {
    const paused = await client(transport).poll();
    requireOutcome(paused, 'paused', 'owner_pause');

    credential = { ...credential, paused: false, controlVersion: 2 };
    store.replaceCredential(credential);
    const idle = await client(transport).poll();
    requireOutcome(idle, 'accepted', 'capabilities_off');

    const observer = await runReadOnlyObserverChecks(fixtureRoot, env);

    const dropFirstResponse = new DropFirstResponseTransport(transport);
    const lostResponse = await client(dropFirstResponse).poll();
    requireOutcome(lostResponse, 'retry', 'network_error');
    const pending = await state.load();
    if (pending.pending === null || pending.pending.sequence !== pending.lastAcceptedSequence + 1) {
      throw new Error('rehearsal did not durably retain the ambiguous pending envelope');
    }
    const recovered = await client(transport).poll();
    requireOutcome(recovered, 'accepted', 'capabilities_off');
    const afterRecovery = await state.load();
    if (afterRecovery.pending !== null || afterRecovery.lastAcceptedSequence !== pending.pending.sequence) {
      throw new Error('rehearsal pending-envelope recovery advanced incorrectly');
    }

    credential = { ...credential, killSwitchTripped: true, controlVersion: 3 };
    store.replaceCredential(credential);
    const stopped = await client(transport).poll();
    requireOutcome(stopped, 'stopped', 'kill_switch');
    const protocolRejections = await runLiveProtocolRejectionChecks({
      transport,
      endpoint: `https://127.0.0.1:${port}${KINEMA_HOST_ENDPOINT_PATH}`,
      authorization: `Kinema ${credentialId}.${secret}`,
      credentialId,
      hostInstanceId,
      lastAcceptedSequence: (await state.load()).lastAcceptedSequence,
      acceptedReplayBody: dropFirstResponse.droppedRequestBody,
    });
    if (store.audit.some((entry) => JSON.stringify(entry).includes(secret))) throw new Error('credential leaked into Hub audit evidence');

    return {
      schemaVersion: 1,
      bridgeId: 'kinema-local-v1',
      workspaceKey: 'cosmic-core',
      runId: paths.runId,
      receiver: 'https-loopback-only',
      pause: 'passed',
      killSwitch: 'passed',
      pendingEnvelopeRecovery: 'passed',
      protocolRejections,
      observer,
      finalSequence: (await state.load()).lastAcceptedSequence,
      secretLogged: false,
    };
  } finally {
    await closeServer(server);
    await assertPortClosed(port);
  }
}

async function runReadOnlyObserverChecks(fixtureRoot: string, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const identityPath = join(fixtureRoot, KINEMA_ROOT_IDENTITY_FILE);
  const identityBytes = await readFile(identityPath);
  const adapter = new KinemaReadOnlyAdapter({ rootPath: fixtureRoot, expectedRootIdentity: sha256(identityBytes) });
  await adapter.verifyRoot();

  const shared = await adapter.readFile('pilot/shared.md');
  if (shared.bytes.toString('utf8') !== 'shared-read-fixture\n') throw new Error('read-shared fixture content mismatch');

  const lockedPath = await realpath(join(fixtureRoot, 'pilot', 'locked.md'));
  await verifyExclusiveLockFixture({ adapter, lockedPath, env });
  await expectBoundedFailure(adapter.readFile('pilot/junction/escape.md'), 2_000, 'junction read');

  let writeDenied = false;
  try {
    await writeFile(join(fixtureRoot, 'pilot', 'write-probe.md'), 'must-not-write', { flag: 'wx' });
  } catch (error) {
    writeDenied = isAccessDenied(error);
  }
  if (!writeDenied) throw new Error('NTFS read-only ACL did not deny the write probe');

  const handoffPath = join(fixtureRoot, 'jobs', 'completed', `${FIXTURE_SHOT_ID}.json`);
  const handoff = await readFile(handoffPath);
  const observed = await adapter.observeCompletedJob({
    shotId: FIXTURE_SHOT_ID,
    expectedHandoffSha256: sha256(handoff),
    evidencePaths: ['reports/shots/Sc1-01/SC1_01_BUILD.json', 'output/previews/Sc1-01.txt'],
  });
  return {
    rootIdentity: observed.rootIdentity,
    observationSha256: observed.observationSha256,
    sharedOpenRead: 'passed',
    exclusiveLockFailure: 'passed',
    exclusiveLockReleaseRead: 'passed',
    junctionRejection: 'passed',
    ntfsWriteDenial: 'passed',
  };
}

export async function verifyExclusiveLockFixture(options: {
  readonly adapter: KinemaReadOnlyAdapter;
  readonly lockedPath: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const { adapter, lockedPath, env } = options;
  const lockHolder = await startExclusiveLockHolder(lockedPath, env);
  try {
    await expectBoundedFailure(
      adapter.readFile('pilot/locked.md'),
      2_000,
      'locked file read',
      isExpectedWindowsSharingViolation,
    );
  } finally {
    await lockHolder.release();
  }
  const afterRelease = await adapter.readFile('pilot/locked.md');
  if (!afterRelease.bytes.equals(LOCKED_FIXTURE_BYTES) || afterRelease.sha256 !== sha256(LOCKED_FIXTURE_BYTES)) {
    throw new Error('locked fixture identity or content changed after release');
  }
}

interface ExclusiveLockHolder {
  release(): Promise<void>;
}

async function startExclusiveLockHolder(lockedPath: string, env: NodeJS.ProcessEnv): Promise<ExclusiveLockHolder> {
  const pwshPath = env.KINEMA_REHEARSAL_PWSH_PATH;
  if (!pwshPath || !isAbsolute(pwshPath) || basename(pwshPath).toLocaleLowerCase('en-US') !== 'pwsh.exe') {
    throw new Error('the reviewed PowerShell 7 lock-holder path is unavailable');
  }
  const holderScript = join(dirname(fileURLToPath(import.meta.url)), 'hold-disposable-lock.ps1');
  const scriptEntry = await lstat(holderScript);
  if (!scriptEntry.isFile() || scriptEntry.isSymbolicLink()) throw new Error('the reviewed lock-holder script is unavailable');

  const holderEnv = { ...env };
  delete holderEnv.KINEMA_REHEARSAL_PFX_PASSWORD;
  const child = spawn(pwshPath, ['-NoProfile', '-File', holderScript, '-Target', lockedPath], {
    env: holderEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const signals = observeLockHolder(child);
  try {
    const ready = await withTimeout(signals.ready, LOCK_SIGNAL_TIMEOUT_MS, 'lock holder readiness');
    const [tag, encodedIdentity, holderSha256, ...extra] = ready.split('\t');
    if (tag !== 'LOCK_READY' || !encodedIdentity || !holderSha256 || extra.length > 0 || !/^[0-9a-f]{64}$/.test(holderSha256)) {
      throw new Error('lock holder emitted an invalid readiness signal');
    }
    const holderIdentity = Buffer.from(encodedIdentity, 'base64').toString('utf8');
    if (canonicalWindowsFileIdentity(holderIdentity) !== canonicalWindowsFileIdentity(lockedPath)) {
      throw new Error('lock holder and reader resolved different file identities');
    }
    if (holderSha256 !== sha256(LOCKED_FIXTURE_BYTES)) throw new Error('lock holder opened unexpected fixture content');
  } catch (error) {
    await terminateLockHolder(child, signals.exit);
    const detail = signals.stderr().trim();
    if (detail) throw new Error(`lock holder failed before readiness: ${redactLine(detail)}`, { cause: error });
    throw error;
  }

  let released = false;
  return {
    async release() {
      if (released) return;
      const releasedSignal = withTimeout(signals.released, LOCK_SIGNAL_TIMEOUT_MS, 'lock holder release');
      child.stdin.end('RELEASE_LOCK\n');
      try {
        await releasedSignal;
        const exit = await withTimeout(signals.exit, LOCK_SIGNAL_TIMEOUT_MS, 'lock holder exit');
        if (exit.code !== 0 || exit.signal !== null) throw new Error('lock holder exited abnormally after release');
        released = true;
      } catch (error) {
        await terminateLockHolder(child, signals.exit);
        const detail = signals.stderr().trim();
        if (detail) throw new Error(`lock holder release failed: ${redactLine(detail)}`, { cause: error });
        throw error;
      }
    },
  };
}

function observeLockHolder(child: ChildProcessWithoutNullStreams): {
  readonly ready: Promise<string>;
  readonly released: Promise<void>;
  readonly exit: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  stderr(): string;
} {
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-4_096); });

  let resolveReady!: (line: string) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<string>((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise;
    rejectReady = rejectPromise;
  });
  let resolveReleased!: () => void;
  let rejectReleased!: (error: Error) => void;
  const released = new Promise<void>((resolvePromise, rejectPromise) => {
    resolveReleased = resolvePromise;
    rejectReleased = rejectPromise;
  });
  let readySeen = false;
  let releasedSeen = false;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (!readySeen) {
      readySeen = true;
      resolveReady(line);
      return;
    }
    if (!releasedSeen && line === 'LOCK_RELEASED') {
      releasedSeen = true;
      resolveReleased();
    }
  });

  const exit = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolvePromise) => {
    child.once('error', (error) => {
      if (!readySeen) rejectReady(error);
      if (!releasedSeen) rejectReleased(error);
    });
    child.once('exit', (code, signal) => {
      lines.close();
      if (!readySeen) rejectReady(new Error('lock holder exited before readiness'));
      if (!releasedSeen) rejectReleased(new Error('lock holder exited before release confirmation'));
      resolvePromise({ code, signal });
    });
  });
  return { ready, released, exit, stderr: () => stderr };
}

async function terminateLockHolder(
  child: ChildProcessWithoutNullStreams,
  exit: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.stdin.end('RELEASE_LOCK\n'); } catch { /* best-effort release before termination */ }
  try {
    await withTimeout(exit, 1_000, 'lock holder cleanup');
  } catch {
    child.kill();
    try { await withTimeout(exit, 1_000, 'lock holder termination'); } catch { /* caller reports the primary failure */ }
  }
}

export function canonicalWindowsFileIdentity(path: string): string {
  const withoutDevicePrefix = path.startsWith('\\\\?\\UNC\\')
    ? `\\\\${path.slice(8)}`
    : path.replace(/^\\\\\?\\/, '');
  return windowsPath.normalize(withoutDevicePrefix).toLocaleLowerCase('en-US');
}

export function isExpectedWindowsSharingViolation(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const value = error as NodeJS.ErrnoException & { readonly win32Code?: unknown };
  return value.code === 'EBUSY' || value.code === 'EPERM' || value.code === 'ERROR_SHARING_VIOLATION' ||
    value.errno === 32 || value.win32Code === 32;
}

function redactLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').slice(0, 512);
}

class LoopbackHttpsTransport implements KinemaOutboundTransport {
  constructor(private readonly ca: Buffer) {}

  async post(input: KinemaOutboundRequest): Promise<KinemaOutboundResponse> {
    const url = new URL(input.url);
    if (url.hostname !== '127.0.0.1') throw new Error('rehearsal transport refuses a non-loopback destination');
    return new Promise((resolvePromise, rejectPromise) => {
      const request = httpsRequest({
        protocol: 'https:',
        host: '127.0.0.1',
        port: url.port,
        path: url.pathname,
        method: input.method,
        headers: { ...input.headers, 'content-length': input.body.byteLength },
        ca: this.ca,
        servername: 'localhost',
        rejectUnauthorized: true,
        timeout: input.timeoutMs,
      }, (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > input.maximumResponseBytes) response.destroy(new Error('rehearsal response exceeds its byte limit'));
          else chunks.push(chunk);
        });
        response.on('end', () => resolvePromise({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
        response.on('error', rejectPromise);
      });
      request.on('timeout', () => request.destroy(new Error('rehearsal request timed out')));
      request.on('error', rejectPromise);
      request.end(input.body);
    });
  }
}

class DropFirstResponseTransport implements KinemaOutboundTransport {
  #dropped = false;
  #droppedRequestBody: Uint8Array | null = null;
  constructor(private readonly inner: KinemaOutboundTransport) {}
  get droppedRequestBody(): Uint8Array {
    if (this.#droppedRequestBody === null) throw new Error('synthetic response loss did not capture an accepted request');
    return this.#droppedRequestBody;
  }
  async post(request: KinemaOutboundRequest): Promise<KinemaOutboundResponse> {
    const response = await this.inner.post(request);
    if (!this.#dropped) {
      this.#dropped = true;
      this.#droppedRequestBody = request.body.slice();
      throw new Error('synthetic response loss after Hub acceptance');
    }
    return response;
  }
}

async function runLiveProtocolRejectionChecks(options: {
  readonly transport: KinemaOutboundTransport;
  readonly endpoint: string;
  readonly authorization: string;
  readonly credentialId: string;
  readonly hostInstanceId: string;
  readonly lastAcceptedSequence: number;
  readonly acceptedReplayBody: Uint8Array;
}): Promise<Record<string, 'passed'>> {
  const post = (body: Uint8Array) => options.transport.post({
    url: options.endpoint,
    method: 'POST',
    headers: {
      authorization: options.authorization,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
    body,
    timeoutMs: 15_000,
    maximumResponseBytes: 32 * 1024,
  });

  requireProtocolRejection(await post(Buffer.from('{', 'utf8')), 400, 'malformed_payload', 'malformed JSON');
  requireProtocolRejection(await post(Buffer.from('{"unexpected":true}\n', 'utf8')), 400, 'malformed_payload', 'malformed schema');
  requireProtocolRejection(
    await post(new Uint8Array(KINEMA_HOST_MAX_REQUEST_BYTES + 1)),
    413,
    'payload_oversized',
    'oversized payload',
  );

  const nextSequence = options.lastAcceptedSequence + 1;
  const stale = makeProbeEnvelope({
    credentialId: options.credentialId,
    hostInstanceId: options.hostInstanceId,
    sequence: nextSequence,
    sentAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  });
  requireProtocolRejection(await post(serializeKinemaMessage(stale)), 409, 'stale_request', 'stale timestamp');

  const gap = makeProbeEnvelope({
    credentialId: options.credentialId,
    hostInstanceId: options.hostInstanceId,
    sequence: nextSequence + 1,
  });
  requireProtocolRejection(await post(serializeKinemaMessage(gap)), 409, 'sequence_gap', 'sequence gap');

  const outOfOrder = makeProbeEnvelope({
    credentialId: options.credentialId,
    hostInstanceId: options.hostInstanceId,
    sequence: options.lastAcceptedSequence,
  });
  requireProtocolRejection(await post(serializeKinemaMessage(outOfOrder)), 409, 'sequence_replay', 'out-of-order sequence');

  const acceptedReplay = parseKinemaHostRequest(options.acceptedReplayBody);
  if (!acceptedReplay.ok || acceptedReplay.value.kind !== 'poll') {
    throw new Error('accepted replay fixture is not a valid polling envelope');
  }
  const conflictingReplay: KinemaHostEnvelope = {
    ...acceptedReplay.value,
    payload: {
      ...acceptedReplay.value.payload,
      installedContractSha256: sha256('conflicting-replay-payload'),
    },
  };
  requireProtocolRejection(
    await post(serializeKinemaMessage(conflictingReplay)),
    409,
    'request_conflict',
    'conflicting replay',
  );

  return {
    malformedJson: 'passed',
    malformedSchema: 'passed',
    oversizedPayload: 'passed',
    staleTimestamp: 'passed',
    sequenceGap: 'passed',
    outOfOrderSequence: 'passed',
    conflictingReplay: 'passed',
  };
}

function makeProbeEnvelope(input: {
  readonly credentialId: string;
  readonly hostInstanceId: string;
  readonly sequence: number;
  readonly sentAt?: string;
}): KinemaHostEnvelope {
  return {
    protocolVersion: KINEMA_HOST_PROTOCOL_VERSION,
    bridgeId: 'kinema-local-v1',
    workspaceKey: 'cosmic-core',
    credentialId: input.credentialId,
    hostInstanceId: input.hostInstanceId,
    sequence: input.sequence,
    requestId: randomUUID(),
    sentAt: input.sentAt ?? new Date().toISOString(),
    kind: 'poll',
    payload: {
      hostVersion: HOST_VERSION,
      supportedProtocolVersions: [KINEMA_HOST_PROTOCOL_VERSION],
      installedContractSha256: sha256('kinema-disposable-rehearsal-contract-v1'),
      lastHubReceiptId: null,
      capabilities: KINEMA_HOST_CAPABILITIES_OFF,
    },
  };
}

export function requireProtocolRejection(
  response: KinemaOutboundResponse,
  expectedStatus: number,
  expectedCode: string,
  label: string,
): void {
  if (response.status !== expectedStatus) {
    throw new Error(`${label} returned HTTP ${response.status}, expected ${expectedStatus}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(response.body).toString('utf8')) as unknown;
  } catch {
    throw new Error(`${label} returned a non-JSON rejection`);
  }
  if (!isExactErrorResponse(parsed, expectedCode)) throw new Error(`${label} returned an unexpected rejection code`);
}

function isExactErrorResponse(value: unknown, expectedCode: string): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 1 && (value as Record<string, unknown>).error === expectedCode;
}

function createLoopbackReceiver(receiver: KinemaHostReceiver, pfx: Buffer, passphrase: string): Server {
  return createServer({ pfx, passphrase }, async (request, response) => {
    try {
      assertLoopbackOnly(request.socket.remoteAddress);
      if (request.method !== 'POST' || request.url !== KINEMA_HOST_ENDPOINT_PATH) {
        response.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end('{"error":"not_found"}\n');
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let oversized = false;
      for await (const chunk of request) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += bytes.byteLength;
        if (total > KINEMA_HOST_MAX_REQUEST_BYTES) {
          oversized = true;
          chunks.length = 0;
        } else if (!oversized) {
          chunks.push(bytes);
        }
      }
      const result = await receiver.receive({
        authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : null,
        body: oversized ? new Uint8Array(KINEMA_HOST_MAX_REQUEST_BYTES + 1) : Buffer.concat(chunks),
      });
      response.writeHead(result.status, result.headers);
      response.end(result.body);
    } catch {
      response.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end('{"error":"rehearsal_request_rejected"}\n');
    }
  });
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => resolvePromise());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('rehearsal receiver did not bind a TCP loopback port');
  assertLoopbackOnly(address.address);
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolvePromise, rejectPromise) => server.close((error) => error ? rejectPromise(error) : resolvePromise()));
}

async function assertPortClosed(port: number): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      rejectPromise(new Error('rehearsal listener teardown could not be verified'));
    }, 1_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      rejectPromise(new Error('rehearsal listener remained open after teardown'));
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

async function requireDirectDirectory(path: string, parent: string): Promise<string> {
  const entry = await lstat(path);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('rehearsal fixture root is unsafe');
  const resolved = await realpath(path);
  if (dirname(resolved).toLocaleLowerCase('en-US') !== resolve(parent).toLocaleLowerCase('en-US')) {
    throw new Error('rehearsal fixture root escapes the disposable root');
  }
  return resolved;
}

async function readBoundedDirectFile(path: string, requiredDirectory: string, maximumBytes: number): Promise<Buffer> {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size <= 0 || entry.size > maximumBytes) {
    throw new Error('rehearsal TLS file is unsafe');
  }
  const resolved = await realpath(path);
  if (resolve(dirname(resolved)).toLocaleLowerCase('en-US') !== resolve(requiredDirectory).toLocaleLowerCase('en-US') ||
    basename(resolved) !== basename(path)) throw new Error('rehearsal TLS file escapes its disposable directory');
  const handle = await open(resolved, constants.O_RDONLY);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function expectBoundedFailure(
  operation: Promise<unknown>,
  timeoutMs: number,
  label: string,
  expectedError: (error: unknown) => boolean = () => true,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      operation.then(() => { throw new Error(`${label} unexpectedly succeeded`); }),
      new Promise((_, rejectPromise) => {
        timer = setTimeout(() => rejectPromise(new Error(`${label} exceeded its bounded timeout`)), timeoutMs);
      }),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('unexpectedly succeeded') || message.includes('bounded timeout')) throw error;
    if (!expectedError(error)) throw new Error(`${label} failed with an unexpected error class`, { cause: error });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, rejectPromise) => {
        timer = setTimeout(() => rejectPromise(new Error(`${label} exceeded its bounded timeout`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function makeCredential(input: {
  readonly credentialId: string;
  readonly hostInstanceId: string;
  readonly tokenHashHex: string;
  readonly tokenSaltHex: string;
  readonly paused: boolean;
  readonly killSwitchTripped: boolean;
  readonly controlVersion: number;
}): KinemaHostCredentialRecord {
  return {
    credentialId: input.credentialId,
    bridgeId: 'kinema-local-v1',
    workspaceKey: 'cosmic-core',
    hostInstanceId: input.hostInstanceId,
    tokenHashHex: input.tokenHashHex,
    tokenSaltHex: input.tokenSaltHex,
    enabled: true,
    paused: input.paused,
    killSwitchTripped: input.killSwitchTripped,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    controlVersion: input.controlVersion,
  };
}

function requireOutcome(result: { readonly outcome: string; readonly reason: string }, expected: string, reason: string): void {
  if (result.outcome !== expected || result.reason !== reason) {
    throw new Error(`expected ${reason} outcome ${expected}, received ${result.outcome}/${result.reason}`);
  }
}

function isAccessDenied(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error &&
    ((error as NodeJS.ErrnoException).code === 'EACCES' || (error as NodeJS.ErrnoException).code === 'EPERM');
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function main(): Promise<void> {
  const args = parseDisposableRehearsalArguments(process.argv.slice(2));
  try {
    const result = await runDisposableHostRehearsal(args);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const root = args.rehearsalRoot;
    const message = (error instanceof Error ? error.message : String(error)).split(root).join('%REHEARSAL_ROOT%');
    process.stderr.write(`KINEMA disposable rehearsal failed: ${message}\n`);
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) void main();
