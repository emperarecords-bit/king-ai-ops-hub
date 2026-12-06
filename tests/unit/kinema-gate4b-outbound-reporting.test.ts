import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { DisposableKinemaHostStateStore } from '@/domain/kinema/disposable-host-state';
import {
  EnvironmentKinemaCredentialSource,
  KinemaHttpsOutboundTransport,
} from '@/domain/kinema/https-outbound-transport';
import {
  KINEMA_HOST_PROTOCOL_VERSION,
  hashKinemaCredentialSecret,
  serializeKinemaMessage,
  type KinemaHostEnvelope,
} from '@/domain/kinema/host-transport-contract';
import {
  InMemoryKinemaHostCredentialStore,
  KinemaHostReceiver,
  type KinemaHostCredentialRecord,
} from '@/domain/kinema/host-receiver';
import { buildKinemaInventoryChangeReport, createKinemaInventorySnapshot } from '@/domain/kinema/inventory-reporting';
import { runKinemaInventoryOutboundOnce } from '@/domain/kinema/inventory-outbound-runner';
import {
  InMemoryKinemaHostStateStore,
  KinemaOutboundHostClient,
  type KinemaHostCredentialSource,
  type KinemaOutboundRequest,
  type KinemaOutboundResponse,
  type KinemaOutboundTransport,
} from '@/domain/kinema/outbound-host-client';
import { canonicalizeKinemaInventory, type KinemaDiscoveryEvidence } from '@/domain/kinema/read-only-adapter';
import { parseGate4BOutboundArguments } from '../../scripts/kinema/gate4b-outbound-report';

const CREDENTIAL_ID = '11111111-1111-4111-8111-111111111111';
const HOST_ID = '22222222-2222-4222-8222-222222222222';
const SECRET = 'A'.repeat(43);
const NOW = new Date('2026-12-06T12:00:00.000Z');
const IDENTITY = 'a'.repeat(64);
const CONTRACT_SHA = 'b'.repeat(64);
const disposableRoots: string[] = [];

function evidence(contentSha256 = 'c'.repeat(64)): readonly KinemaDiscoveryEvidence[] {
  return evidenceFromEntries([{ relativePath: 'pilot/source.md', sizeBytes: 6, sha256: contentSha256 }]);
}

function evidenceFromEntries(entries: readonly { readonly relativePath: string; readonly sizeBytes: number; readonly sha256: string }[]): readonly KinemaDiscoveryEvidence[] {
  const canonical = canonicalizeKinemaInventory(entries, ['pilot']);
  return [{
    rootIdentity: IDENTITY,
    prefix: 'pilot',
    entries: canonical.entries,
    entriesVisited: entries.length,
    totalBytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    inventorySha256: canonical.inventorySha256,
  }];
}

function credential(overrides: Partial<KinemaHostCredentialRecord> = {}): KinemaHostCredentialRecord {
  const hashed = hashKinemaCredentialSecret(SECRET, 'ab'.repeat(16));
  return {
    credentialId: CREDENTIAL_ID,
    bridgeId: 'kinema-local-v1',
    workspaceKey: 'cosmic-core',
    hostInstanceId: HOST_ID,
    tokenHashHex: hashed.hashHex,
    tokenSaltHex: hashed.saltHex,
    enabled: true,
    paused: false,
    killSwitchTripped: false,
    revokedAt: null,
    expiresAt: '2027-12-06T00:00:00.000Z',
    controlVersion: 1,
    ...overrides,
  };
}

function receiver(record = credential()) {
  const store = new InMemoryKinemaHostCredentialStore();
  store.addCredential(record);
  return {
    store,
    receiver: new KinemaHostReceiver({
      store,
      minimumHostVersion: '1.0.0',
      maximumHostVersion: '1.0.0',
      now: () => NOW,
      receiptId: randomUUID,
    }),
  };
}

class StaticCredentialSource implements KinemaHostCredentialSource {
  async getCredential() {
    return { credentialId: CREDENTIAL_ID, secret: SECRET };
  }
}

class MockTransport implements KinemaOutboundTransport {
  readonly requests: KinemaOutboundRequest[] = [];
  constructor(private readonly handler: (request: KinemaOutboundRequest) => Promise<KinemaOutboundResponse>) {}
  async post(request: KinemaOutboundRequest): Promise<KinemaOutboundResponse> {
    this.requests.push(request);
    return this.handler(request);
  }
}

function client(transport: KinemaOutboundTransport, state: InMemoryKinemaHostStateStore | DisposableKinemaHostStateStore) {
  let requestNumber = 0;
  return new KinemaOutboundHostClient({
    endpoint: 'https://hub.example.test/api/kinema/v1/host',
    hostInstanceId: HOST_ID,
    hostVersion: '1.0.0',
    installedContractSha256: CONTRACT_SHA,
    credentials: new StaticCredentialSource(),
    state,
    transport,
    now: () => NOW,
    requestId: () => `00000000-0000-4000-8000-${String(++requestNumber).padStart(12, '0')}`,
    random: () => 0,
  });
}

afterEach(() => {
  for (const root of disposableRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('KINEMA Gate 4B outbound inventory reporting', () => {
  it('requires an explicit foreground confirmation and keeps credentials out of CLI arguments', () => {
    const argv = [
      '--confirm-gate-4b-outbound-report',
      '--root', resolve(tmpdir(), 'kinema-gate4b-fixture'),
      '--expected-root-path-sha256', 'a'.repeat(64),
      '--expected-root-identity', 'b'.repeat(64),
      '--endpoint', 'https://hub.example.test/api/kinema/v1/host',
      '--host-instance-id', HOST_ID,
      '--installed-contract-sha256', CONTRACT_SHA,
    ];
    expect(parseGate4BOutboundArguments(argv)).toMatchObject({ hostInstanceId: HOST_ID });
    expect(() => parseGate4BOutboundArguments(argv.slice(1))).toThrow('confirm-gate-4b');
    expect(() => parseGate4BOutboundArguments([...argv, '--credential', `${CREDENTIAL_ID}.${SECRET}`])).toThrow('unknown');
  });

  it('reports the bounded deterministic inventory through the strict receiver contract', async () => {
    const hub = receiver();
    const transport = new MockTransport((request) => hub.receiver.receive({
      authorization: request.headers.authorization ?? null,
      body: request.body,
    }));
    const state = new InMemoryKinemaHostStateStore();
    const times = [1_000, 1_250];
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => evidence(),
      client: client(transport, state),
      state,
      nowMs: () => times.shift()!,
    });

    expect(summary).toMatchObject({
      result: 'reported',
      durationMs: 250,
      controlSequence: 1,
      reportingSequence: 2,
      added: 1,
      modified: 0,
      removed: 0,
      unchanged: 0,
      receiptValidated: true,
      receiptStatus: 'validated',
      requestsAttempted: 2,
      writesAttempted: 0,
      rawContentLogged: false,
      secretsLogged: false,
    });
    expect(summary.reportSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    const reportEnvelope = JSON.parse(Buffer.from(transport.requests[1]!.body).toString('utf8')) as KinemaHostEnvelope;
    expect(reportEnvelope.kind).toBe('inventory_report');
    expect(transport.requests[1]!.body.byteLength).toBeLessThan(64 * 1024);
    expect(hub.store.audit.at(-1)).toMatchObject({ sequenceOutcome: 'accepted', disposition: 'idle' });
  });

  it('copies deterministic added, modified, removed, and unchanged counts into the bounded summary', async () => {
    const previousEvidence = evidenceFromEntries([
      { relativePath: 'pilot/unchanged.md', sizeBytes: 4, sha256: '1'.repeat(64) },
      { relativePath: 'pilot/modified.md', sizeBytes: 5, sha256: '2'.repeat(64) },
      { relativePath: 'pilot/removed.md', sizeBytes: 6, sha256: '3'.repeat(64) },
    ]);
    const currentEvidence = evidenceFromEntries([
      { relativePath: 'pilot/unchanged.md', sizeBytes: 4, sha256: '1'.repeat(64) },
      { relativePath: 'pilot/modified.md', sizeBytes: 7, sha256: '4'.repeat(64) },
      { relativePath: 'pilot/added.md', sizeBytes: 8, sha256: '5'.repeat(64) },
    ]);
    const hub = receiver();
    const transport = new MockTransport((request) => hub.receiver.receive({
      authorization: request.headers.authorization ?? null,
      body: request.body,
    }));
    const state = new InMemoryKinemaHostStateStore();
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: createKinemaInventorySnapshot(previousEvidence),
      collectEvidence: async () => currentEvidence,
      client: client(transport, state),
      state,
    });

    expect(summary).toMatchObject({ added: 1, modified: 1, removed: 1, unchanged: 1, receiptValidated: true });
  });

  it.each([
    [credential({ paused: true, controlVersion: 2 }), 'paused', 'owner_pause'],
    [credential({ killSwitchTripped: true, controlVersion: 3 }), 'stopped', 'kill_switch'],
  ] as const)('honors pause/kill control before inventory work without a retry or report sequence', async (record, result, reason) => {
    const hub = receiver(record);
    const transport = new MockTransport((request) => hub.receiver.receive({
      authorization: request.headers.authorization ?? null,
      body: request.body,
    }));
    const state = new InMemoryKinemaHostStateStore();
    let collections = 0;
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => { collections += 1; return evidence(); },
      client: client(transport, state),
      state,
      recoverPendingOnce: true,
    });
    expect(summary).toMatchObject({
      result,
      reason,
      reportingSequence: null,
      added: 0,
      modified: 0,
      removed: 0,
      unchanged: 0,
      receiptValidated: true,
      receiptStatus: 'validated',
      requestsAttempted: 1,
      writesAttempted: 0,
      backgroundLoopsStarted: 0,
    });
    expect(collections).toBe(0);
    expect(transport.requests).toHaveLength(1);
  });

  it('stops after an ambiguous report with zero automatic replay by default', async () => {
    const hub = receiver();
    let appliedReport = false;
    const transport = new MockTransport(async (request) => {
      const response = await hub.receiver.receive({ authorization: request.headers.authorization ?? null, body: request.body });
      const envelope = JSON.parse(Buffer.from(request.body).toString('utf8')) as KinemaHostEnvelope;
      if (envelope.kind === 'inventory_report' && !appliedReport) {
        appliedReport = true;
        throw new Error('synthetic lost response after acceptance');
      }
      return response;
    });
    const state = new InMemoryKinemaHostStateStore();
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => evidence(),
      client: client(transport, state),
      state,
    });

    expect(summary).toMatchObject({
      result: 'blocked',
      reason: 'network_error',
      reportingSequence: 1,
      receiptValidated: false,
      receiptStatus: 'not_received',
      replayedPendingEnvelope: false,
      requestsAttempted: 2,
      writesAttempted: 0,
    });
    expect(transport.requests).toHaveLength(2);
    expect(await state.load()).toMatchObject({ lastAcceptedSequence: 1, pending: { sequence: 2 } });
  });

  it('marks a malformed report receipt rejected without retrying or leaking response content', async () => {
    const hub = receiver();
    let requests = 0;
    const transport = new MockTransport(async (request) => {
      requests += 1;
      if (requests === 1) {
        return hub.receiver.receive({ authorization: request.headers.authorization ?? null, body: request.body });
      }
      return { status: 200, body: Buffer.from('{"unexpected":true}\n', 'utf8') };
    });
    const state = new InMemoryKinemaHostStateStore();
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => evidence(),
      client: client(transport, state),
      state,
    });

    expect(summary).toMatchObject({
      result: 'blocked',
      reason: 'invalid_hub_response_malformed',
      receiptValidated: false,
      receiptStatus: 'rejected',
      requestsAttempted: 2,
      writesAttempted: 0,
    });
    expect(JSON.stringify(summary)).not.toContain('unexpected');
    expect(transport.requests).toHaveLength(2);
  });

  it('replays one ambiguous pending report byte-for-byte without double-advancing sequence', async () => {
    const hub = receiver();
    let appliedReport = false;
    const transport = new MockTransport(async (request) => {
      const response = await hub.receiver.receive({ authorization: request.headers.authorization ?? null, body: request.body });
      const envelope = JSON.parse(Buffer.from(request.body).toString('utf8')) as KinemaHostEnvelope;
      if (envelope.kind === 'inventory_report' && !appliedReport) {
        appliedReport = true;
        throw new Error('synthetic lost response after acceptance');
      }
      return response;
    });
    const state = new InMemoryKinemaHostStateStore();
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => evidence(),
      client: client(transport, state),
      state,
      recoverPendingOnce: true,
    });

    expect(summary).toMatchObject({ result: 'reported', reportingSequence: 2, replayedPendingEnvelope: true, requestsAttempted: 3 });
    expect(Buffer.from(transport.requests[1]!.body).equals(Buffer.from(transport.requests[2]!.body))).toBe(true);
    expect(hub.store.audit.at(-1)?.sequenceOutcome).toBe('replayed');
    expect(await state.load()).toMatchObject({ lastAcceptedSequence: 2, pending: null });
  });

  it('refuses a conflicting local replay before sending another request', async () => {
    const hub = receiver();
    let failReport = true;
    const transport = new MockTransport(async (request) => {
      const envelope = JSON.parse(Buffer.from(request.body).toString('utf8')) as KinemaHostEnvelope;
      if (envelope.kind === 'inventory_report' && failReport) {
        failReport = false;
        throw new Error('synthetic ambiguous report');
      }
      return hub.receiver.receive({ authorization: request.headers.authorization ?? null, body: request.body });
    });
    const state = new InMemoryKinemaHostStateStore();
    const host = client(transport, state);
    await expect(host.poll()).resolves.toMatchObject({ outcome: 'accepted' });
    const first = buildKinemaInventoryChangeReport(null, createKinemaInventorySnapshot(evidence()));
    const conflicting = buildKinemaInventoryChangeReport(null, createKinemaInventorySnapshot(evidence('d'.repeat(64))));
    await expect(host.reportInventory(first)).resolves.toMatchObject({ outcome: 'retry', reason: 'network_error' });
    await expect(host.reportInventory(conflicting)).resolves.toMatchObject({ outcome: 'failed_closed', reason: 'pending_request_payload_mismatch' });
    expect(transport.requests).toHaveLength(2);
    expect(await state.load()).toMatchObject({ lastAcceptedSequence: 1, pending: { sequence: 2 } });
  });

  it('fails closed without advancing or retrying if pause activates between control check and report', async () => {
    const hub = receiver();
    let requests = 0;
    const transport = new MockTransport(async (request) => {
      requests += 1;
      const response = await hub.receiver.receive({ authorization: request.headers.authorization ?? null, body: request.body });
      if (requests === 1) hub.store.replaceCredential(credential({ paused: true, controlVersion: 2 }));
      return response;
    });
    const state = new InMemoryKinemaHostStateStore();
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => evidence(),
      client: client(transport, state),
      state,
      recoverPendingOnce: true,
    });

    expect(summary).toMatchObject({ result: 'blocked', reason: 'hub_rejected_423', controlSequence: 1, reportingSequence: 1, requestsAttempted: 2 });
    expect(transport.requests).toHaveLength(2);
    expect(await state.load()).toMatchObject({ lastAcceptedSequence: 1, pending: { sequence: 2 } });
    expect(hub.store.audit.at(-1)).toMatchObject({ sequenceOutcome: 'not_attempted', disposition: 'pause', reasonCode: 'owner_pause' });
  });

  it('rejects conflicting replay, sequence gaps, out-of-order reports, and stale timestamps', async () => {
    const hub = receiver();
    const report = buildKinemaInventoryChangeReport(null, createKinemaInventorySnapshot(evidence()));
    const base: KinemaHostEnvelope = {
      protocolVersion: KINEMA_HOST_PROTOCOL_VERSION,
      bridgeId: 'kinema-local-v1',
      workspaceKey: 'cosmic-core',
      credentialId: CREDENTIAL_ID,
      hostInstanceId: HOST_ID,
      sequence: 1,
      requestId: '33333333-3333-4333-8333-333333333333',
      sentAt: NOW.toISOString(),
      kind: 'inventory_report',
      payload: { hostVersion: '1.0.0', supportedProtocolVersions: [1], report },
    };
    const send = (envelope: KinemaHostEnvelope) => hub.receiver.receive({
      authorization: `Kinema ${CREDENTIAL_ID}.${SECRET}`,
      body: serializeKinemaMessage(envelope),
    });
    expect((await send(base)).status).toBe(200);
    const conflictingReport = buildKinemaInventoryChangeReport(null, createKinemaInventorySnapshot(evidence('d'.repeat(64))));
    expect((await send({ ...base, payload: { ...base.payload, report: conflictingReport } } as KinemaHostEnvelope)).status).toBe(409);
    expect((await send({ ...base, sequence: 3, requestId: '44444444-4444-4444-8444-444444444444' })).status).toBe(409);
    expect((await send({ ...base, requestId: '55555555-5555-4555-8555-555555555555' })).status).toBe(409);
    expect((await send({ ...base, sequence: 2, requestId: '66666666-6666-4666-8666-666666666666', sentAt: '2026-12-06T11:00:00.000Z' })).status).toBe(409);
  });

  it('uses environment-only dedicated credentials without fallback, persistence, or returned secrets', async () => {
    const missing = new EnvironmentKinemaCredentialSource({ NODE_ENV: 'test' } as NodeJS.ProcessEnv);
    await expect(missing.getCredential()).resolves.toBeNull();
    const malformed = new EnvironmentKinemaCredentialSource({ NODE_ENV: 'test', KINEMA_BRIDGE_CREDENTIAL: 'shared-token' } as NodeJS.ProcessEnv);
    await expect(malformed.getCredential()).rejects.toThrow('malformed');
    const source = new EnvironmentKinemaCredentialSource({ NODE_ENV: 'test', KINEMA_BRIDGE_CREDENTIAL: `${CREDENTIAL_ID}.${SECRET}` } as NodeJS.ProcessEnv);
    const loaded = await source.getCredential();
    expect(loaded).toEqual({ credentialId: CREDENTIAL_ID, secret: SECRET });
    expect(JSON.stringify({ loaded: Boolean(loaded), secretsLogged: false })).not.toContain(SECRET);
  });

  it('keeps journal state beneath a validated disposable temporary root and stores no credential', async () => {
    const root = join(resolve(tmpdir()), `kinema-rehearsal-${randomUUID()}`);
    disposableRoots.push(root);
    mkdirSync(root, { recursive: false });
    if (process.platform === 'win32') expect(root.toLocaleLowerCase('en-US').startsWith('c:\\')).toBe(true);
    const state = await DisposableKinemaHostStateStore.open({ rehearsalRoot: root, expectedTempRoot: resolve(tmpdir()) });
    const hub = receiver();
    const transport = new MockTransport((request) => hub.receiver.receive({
      authorization: request.headers.authorization ?? null,
      body: request.body,
    }));
    await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => evidence(),
      client: client(transport, state),
      state,
    });
    const journal = readFileSync(join(root, 'state', 'state-00000004.json'), 'utf8');
    expect(journal).not.toContain(SECRET);
    expect(journal).not.toContain('authorization');
  });

  it('allows HTTP only for an explicit test-only literal-loopback harness and enforces response caps', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('12345');
    });
    await listen(server);
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('loopback server unavailable');
    const url = `http://127.0.0.1:${address.port}/api/kinema/v1/host`;
    try {
      const strict = new KinemaHttpsOutboundTransport();
      await expect(strict.post(outboundRequest(url, 32))).rejects.toThrow('requires HTTPS');
      const loopback = new KinemaHttpsOutboundTransport({ allowInsecureLoopbackHttpForTests: true });
      await expect(loopback.post(outboundRequest(url, 4))).rejects.toThrow('byte limit');
      await expect(loopback.post(outboundRequest(url, 5))).resolves.toMatchObject({ status: 200, body: Buffer.from('12345') });
      await expect(loopback.post(outboundRequest('http://192.0.2.1/api/kinema/v1/host', 32))).rejects.toThrow('requires HTTPS');
    } finally {
      await close(server);
    }
  });

  it('aborts a hung loopback request at the configured strict timeout', async () => {
    const server = createServer(() => {
      // Deliberately leave the synthetic response open until client timeout.
    });
    await listen(server);
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('loopback server unavailable');
    const url = `http://127.0.0.1:${address.port}/api/kinema/v1/host`;
    try {
      const loopback = new KinemaHttpsOutboundTransport({ allowInsecureLoopbackHttpForTests: true });
      await expect(loopback.post({ ...outboundRequest(url, 32), timeoutMs: 25 })).rejects.toThrow('timed out');
    } finally {
      await close(server);
    }
  });

  it('contains no manifest enablement, secret logging, service, task, or background-loop path', () => {
    const sources = [
      'src/domain/kinema/https-outbound-transport.ts',
      'src/domain/kinema/inventory-outbound-runner.ts',
      'scripts/kinema/gate4b-outbound-report.ts',
      'scripts/kinema/run-gate4b-outbound-report.ps1',
    ].map((path) => readFileSync(join(process.cwd(), path), 'utf8')).join('\n');
    expect(sources).not.toMatch(/New-Service|Register-ScheduledTask|Start-Job|Start-Process|Set-Acl|icacls/i);
    expect(sources).not.toMatch(/console\.(?:log|error)|authorization[^\r\n]*(?:stdout|stderr)/i);
    expect(sources).not.toMatch(/"enabled"\s*:\s*true|pollingEnabled.*true|reportingEnabled.*true/);
    const foregroundRunner = readFileSync(join(process.cwd(), 'scripts/kinema/gate4b-outbound-report.ts'), 'utf8');
    expect(foregroundRunner).not.toContain('recoverPendingOnce: true');
  });
});

function outboundRequest(url: string, maximumResponseBytes: number): KinemaOutboundRequest {
  return {
    url,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('{}'),
    timeoutMs: 15_000,
    maximumResponseBytes,
  };
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolvePromise);
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    server.close((error) => error ? reject(error) : resolvePromise());
  });
}
