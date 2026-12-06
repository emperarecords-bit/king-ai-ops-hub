import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { createKinemaHostPostHandler, KINEMA_HOST_ROUTE_MAX_BODY_BYTES } from '@/domain/kinema/host-route';
import {
  InMemoryKinemaHostCredentialStore,
  KinemaHostReceiver,
  type KinemaHostCredentialRecord,
} from '@/domain/kinema/host-receiver';
import { hashKinemaCredentialSecret } from '@/domain/kinema/host-transport-contract';
import { runKinemaInventoryOutboundOnce } from '@/domain/kinema/inventory-outbound-runner';
import {
  InMemoryKinemaHostStateStore,
  KinemaOutboundHostClient,
  type KinemaHostCredentialSource,
  type KinemaOutboundRequest,
  type KinemaOutboundTransport,
} from '@/domain/kinema/outbound-host-client';
import { canonicalizeKinemaInventory, type KinemaDiscoveryEvidence } from '@/domain/kinema/read-only-adapter';

const CREDENTIAL_ID = '11111111-1111-4111-8111-111111111111';
const HOST_ID = '22222222-2222-4222-8222-222222222222';
const SECRET = 'A'.repeat(43);
const NOW = new Date('2026-12-06T12:00:00.000Z');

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

function route(record = credential()) {
  const store = new InMemoryKinemaHostCredentialStore();
  store.addCredential(record);
  const receiver = new KinemaHostReceiver({
    store,
    minimumHostVersion: '1.0.0',
    maximumHostVersion: '1.0.0',
    now: () => NOW,
    receiptId: randomUUID,
  });
  return { store, post: createKinemaHostPostHandler(receiver) };
}

class Credentials implements KinemaHostCredentialSource {
  async getCredential() {
    return { credentialId: CREDENTIAL_ID, secret: SECRET };
  }
}

class RouteTransport implements KinemaOutboundTransport {
  readonly requests: KinemaOutboundRequest[] = [];
  constructor(private readonly handler: (request: Request) => Promise<Response>) {}
  async post(request: KinemaOutboundRequest) {
    this.requests.push(request);
    const response = await this.handler(new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: Buffer.from(request.body).toString('utf8'),
    }));
    return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
  }
}

function evidence(): readonly KinemaDiscoveryEvidence[] {
  const entries = [{ relativePath: 'pilot/source.md', sizeBytes: 6, sha256: 'c'.repeat(64) }];
  const canonical = canonicalizeKinemaInventory(entries, ['pilot']);
  return [{
    rootIdentity: 'a'.repeat(64),
    prefix: 'pilot',
    entries: canonical.entries,
    entriesVisited: 1,
    totalBytes: 6,
    inventorySha256: canonical.inventorySha256,
  }];
}

function client(transport: KinemaOutboundTransport, state: InMemoryKinemaHostStateStore) {
  let request = 0;
  return new KinemaOutboundHostClient({
    endpoint: 'https://hub.example.test/api/kinema/v1/host',
    hostInstanceId: HOST_ID,
    hostVersion: '1.0.0',
    installedContractSha256: 'b'.repeat(64),
    credentials: new Credentials(),
    state,
    transport,
    now: () => NOW,
    requestId: () => `00000000-0000-4000-8000-${String(++request).padStart(12, '0')}`,
  });
}

describe('KINEMA Hub route boundary', () => {
  it('rejects content-type and declared or streamed bodies above 4 KiB before parsing', async () => {
    const hub = route();
    expect((await hub.post(new Request('https://hub.test/api/kinema/v1/host', {
      method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' },
    }))).status).toBe(415);
    expect((await hub.post(new Request('https://hub.test/api/kinema/v1/host', {
      method: 'POST', body: 'x'.repeat(KINEMA_HOST_ROUTE_MAX_BODY_BYTES + 1),
      headers: { 'content-type': 'application/json' },
    }))).status).toBe(413);
  });

  it('runs the actual Gate 4B client and inventory runner through the route handler 1:1', async () => {
    const hub = route();
    const transport = new RouteTransport(hub.post);
    const state = new InMemoryKinemaHostStateStore();
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => evidence(),
      client: client(transport, state),
      state,
      nowMs: (() => { const values = [100, 150]; return () => values.shift()!; })(),
    });
    expect(summary).toMatchObject({
      result: 'reported',
      receiptValidated: true,
      requestsAttempted: 2,
      writesAttempted: 0,
      secretsLogged: false,
      rawContentLogged: false,
    });
    expect(transport.requests).toHaveLength(2);
    expect(hub.store.audit.filter((entry) => entry.sequenceOutcome === 'accepted')).toHaveLength(2);
    expect(JSON.stringify(hub.store.audit)).not.toContain(SECRET);
  });

  it.each([
    [credential({ paused: true, controlVersion: 2 }), 'paused', 'owner_pause'],
    [credential({ killSwitchTripped: true, controlVersion: 3 }), 'stopped', 'kill_switch'],
  ] as const)('returns bounded control state without inventory ingestion', async (record, outcome, reason) => {
    const hub = route(record);
    const transport = new RouteTransport(hub.post);
    const state = new InMemoryKinemaHostStateStore();
    const summary = await runKinemaInventoryOutboundOnce({
      confirmed: true,
      previous: null,
      collectEvidence: async () => { throw new Error('must not scan'); },
      client: client(transport, state),
      state,
    });
    expect(summary).toMatchObject({ result: outcome, reason, reportingSequence: null, requestsAttempted: 1 });
    expect(transport.requests).toHaveLength(1);
    expect((await state.load()).lastAcceptedSequence).toBe(0);
    expect(hub.store.audit.at(-1)).toMatchObject({ sequenceOutcome: 'not_attempted', reasonCode: reason });
  });

  it('returns the exact receipt on replay and rejects a shared-token fallback', async () => {
    const hub = route();
    const transport = new RouteTransport(hub.post);
    const state = new InMemoryKinemaHostStateStore();
    const host = client(transport, state);
    await expect(host.poll()).resolves.toMatchObject({ outcome: 'accepted' });
    const first = transport.requests[0]!;
    const replay = await hub.post(new Request(first.url, { method: 'POST', headers: first.headers, body: Buffer.from(first.body).toString('utf8') }));
    expect(replay.status).toBe(200);
    const shared = await hub.post(new Request(first.url, {
      method: 'POST',
      headers: { ...first.headers, authorization: `Bearer ${CREDENTIAL_ID}.${SECRET}` },
      body: Buffer.from(first.body).toString('utf8'),
    }));
    expect(shared.status).toBe(401);
    expect(hub.store.audit.filter((entry) => entry.sequenceOutcome === 'replayed')).toHaveLength(1);
  });
});
