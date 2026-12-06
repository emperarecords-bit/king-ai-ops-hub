import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, request as httpsRequest, type Server } from 'node:https';
import { createConnection } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  KINEMA_HOST_MAX_REQUEST_BYTES,
  hashKinemaCredentialSecret,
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

    const observer = await runReadOnlyObserverChecks(fixtureRoot);

    const lostResponse = await client(new DropFirstResponseTransport(transport)).poll();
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
      observer,
      finalSequence: (await state.load()).lastAcceptedSequence,
      secretLogged: false,
    };
  } finally {
    await closeServer(server);
    await assertPortClosed(port);
  }
}

async function runReadOnlyObserverChecks(fixtureRoot: string): Promise<Record<string, unknown>> {
  const identityPath = join(fixtureRoot, KINEMA_ROOT_IDENTITY_FILE);
  const identityBytes = await readFile(identityPath);
  const adapter = new KinemaReadOnlyAdapter({ rootPath: fixtureRoot, expectedRootIdentity: sha256(identityBytes) });
  await adapter.verifyRoot();

  const shared = await adapter.readFile('pilot/shared.md');
  if (shared.bytes.toString('utf8') !== 'shared-read-fixture\n') throw new Error('read-shared fixture content mismatch');

  await expectBoundedFailure(adapter.readFile('pilot/locked.md'), 2_000, 'locked file read');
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
    junctionRejection: 'passed',
    ntfsWriteDenial: 'passed',
  };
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
  constructor(private readonly inner: KinemaOutboundTransport) {}
  async post(request: KinemaOutboundRequest): Promise<KinemaOutboundResponse> {
    const response = await this.inner.post(request);
    if (!this.#dropped) {
      this.#dropped = true;
      throw new Error('synthetic response loss after Hub acceptance');
    }
    return response;
  }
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
      for await (const chunk of request) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += bytes.byteLength;
        if (total > KINEMA_HOST_MAX_REQUEST_BYTES) throw new Error('request exceeds rehearsal byte limit');
        chunks.push(bytes);
      }
      const result = await receiver.receive({
        authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : null,
        body: Buffer.concat(chunks),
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

async function expectBoundedFailure(operation: Promise<unknown>, timeoutMs: number, label: string): Promise<void> {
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
