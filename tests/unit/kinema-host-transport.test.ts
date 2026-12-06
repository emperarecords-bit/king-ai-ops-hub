import { describe, expect, it } from 'vitest';

import {
  KINEMA_HOST_CAPABILITIES_OFF,
  KINEMA_HOST_MAX_REQUEST_BYTES,
  KINEMA_HOST_PROTOCOL_VERSION,
  hashKinemaCredentialSecret,
  isKinemaCredentialAttempt,
  kinemaHostAuditEntryHash,
  parseKinemaCredentialHeader,
  parseKinemaHostRequest,
  serializeKinemaMessage,
  verifyKinemaCredentialSecret,
  type KinemaHostAuditEvent,
  type KinemaHostEnvelope,
} from '@/domain/kinema/host-transport-contract';
import {
  InMemoryKinemaHostCredentialStore,
  KinemaHostReceiver,
  type KinemaHostCredentialRecord,
} from '@/domain/kinema/host-receiver';
import {
  InMemoryKinemaHostStateStore,
  KinemaOutboundHostClient,
  kinemaBackoffDelay,
  type KinemaHostCredentialSource,
  type KinemaOutboundRequest,
  type KinemaOutboundResponse,
  type KinemaOutboundTransport,
} from '@/domain/kinema/outbound-host-client';

const CREDENTIAL_ID = '11111111-1111-4111-8111-111111111111';
const HOST_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const RECEIPT_ID = '44444444-4444-4444-8444-444444444444';
const EVENT_ID = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-06T12:00:00.000Z');
const SECRET = 'A'.repeat(43);
const SALT = 'ab'.repeat(16);
const CONTRACT_SHA = 'c'.repeat(64);

function pollEnvelope(overrides: Record<string, unknown> = {}): KinemaHostEnvelope {
  return {
    protocolVersion: KINEMA_HOST_PROTOCOL_VERSION,
    bridgeId: 'kinema-local-v1',
    workspaceKey: 'cosmic-core',
    credentialId: CREDENTIAL_ID,
    hostInstanceId: HOST_ID,
    sequence: 1,
    requestId: REQUEST_ID,
    sentAt: NOW.toISOString(),
    kind: 'poll',
    payload: {
      hostVersion: '1.0.0',
      supportedProtocolVersions: [1],
      installedContractSha256: CONTRACT_SHA,
      lastHubReceiptId: null,
      capabilities: KINEMA_HOST_CAPABILITIES_OFF,
    },
    ...overrides,
  } as unknown as KinemaHostEnvelope;
}

function credential(overrides: Partial<KinemaHostCredentialRecord> = {}): KinemaHostCredentialRecord {
  const hashed = hashKinemaCredentialSecret(SECRET, SALT);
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

function receiver(record = credential()): { receiver: KinemaHostReceiver; store: InMemoryKinemaHostCredentialStore } {
  const store = new InMemoryKinemaHostCredentialStore();
  store.addCredential(record);
  return {
    store,
    receiver: new KinemaHostReceiver({
      store,
      minimumHostVersion: '1.0.0',
      maximumHostVersion: '1.4.0',
      now: () => NOW,
      receiptId: () => RECEIPT_ID,
    }),
  };
}

function authorization(): string {
  return `Kinema ${CREDENTIAL_ID}.${SECRET}`;
}

function requestBody(envelope = pollEnvelope()): Uint8Array {
  return serializeKinemaMessage(envelope);
}

describe('KINEMA dedicated host credential', () => {
  it('accepts only the dedicated Kinema scheme and never treats Bearer as a fallback', () => {
    expect(parseKinemaCredentialHeader(authorization())).toEqual({ credentialId: CREDENTIAL_ID, secret: SECRET });
    expect(isKinemaCredentialAttempt(authorization())).toBe(true);
    expect(parseKinemaCredentialHeader(`Bearer ${CREDENTIAL_ID}.${SECRET}`)).toBeNull();
    expect(isKinemaCredentialAttempt(`Bearer ${CREDENTIAL_ID}.${SECRET}`)).toBe(false);
    expect(parseKinemaCredentialHeader(`Kinema ${CREDENTIAL_ID}.${SECRET}.extra`)).toBeNull();
  });

  it('stores a salted scrypt hash and verifies in constant-time-compatible form', () => {
    const hashed = hashKinemaCredentialSecret(SECRET, SALT);
    expect(hashed.saltHex).toBe(SALT);
    expect(hashed.hashHex).toMatch(/^[0-9a-f]{128}$/);
    expect(hashed.hashHex).not.toContain(SECRET);
    expect(verifyKinemaCredentialSecret(SECRET, hashed.saltHex, hashed.hashHex)).toBe(true);
    expect(verifyKinemaCredentialSecret('B'.repeat(43), hashed.saltHex, hashed.hashHex)).toBe(false);
  });
});

describe('KINEMA strict request schema', () => {
  it('accepts the exact OFF-capability polling schema', () => {
    const parsed = parseKinemaHostRequest(requestBody());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual(pollEnvelope());
  });

  it('rejects unknown fields, enabled capabilities, malformed UTF-8, and oversized input', () => {
    const unknown = { ...pollEnvelope(), unexpected: true };
    expect(parseKinemaHostRequest(Buffer.from(JSON.stringify(unknown))).ok).toBe(false);

    const unsafe = pollEnvelope({
      payload: {
        ...(pollEnvelope().payload as Extract<KinemaHostEnvelope, { kind: 'poll' }>['payload']),
        capabilities: { ...KINEMA_HOST_CAPABILITIES_OFF, launchBlender: true },
      },
    });
    expect(parseKinemaHostRequest(requestBody(unsafe)).ok).toBe(false);
    expect(parseKinemaHostRequest(Uint8Array.from([0xc3, 0x28]))).toMatchObject({ ok: false, code: 'malformed' });
    expect(parseKinemaHostRequest(new Uint8Array(KINEMA_HOST_MAX_REQUEST_BYTES + 1))).toMatchObject({ ok: false, code: 'oversized' });
  });

  it('rejects non-canonical JSON, including duplicate keys and reordered envelopes', () => {
    const canonical = Buffer.from(requestBody()).toString('utf8');
    expect(parseKinemaHostRequest(Buffer.from(canonical.replace('"sequence":1', '"sequence":1,"sequence":1')))).toMatchObject({
      ok: false, code: 'malformed', message: 'request must use canonical JSON',
    });
    const value = JSON.parse(canonical) as Record<string, unknown>;
    const { kind, ...withoutKind } = value;
    const reordered = { kind, ...withoutKind };
    expect(parseKinemaHostRequest(Buffer.from(`${JSON.stringify(reordered)}\n`))).toMatchObject({
      ok: false, code: 'malformed', message: 'request must use canonical JSON',
    });
  });

  it('requires a valid contiguous hash chain for host audit events', () => {
    const unsigned = {
      auditSequence: 1,
      eventId: EVENT_ID,
      occurredAt: NOW.toISOString(),
      eventType: 'transport.poll' as const,
      subjectSha256: 'd'.repeat(64),
      previousEntrySha256: null,
    };
    const event: KinemaHostAuditEvent = { ...unsigned, entrySha256: kinemaHostAuditEntryHash(unsigned) };
    const envelope: KinemaHostEnvelope = {
      ...pollEnvelope(),
      kind: 'audit_batch',
      payload: { hostVersion: '1.0.0', supportedProtocolVersions: [1], events: [event] },
    };
    expect(parseKinemaHostRequest(requestBody(envelope)).ok).toBe(true);
    expect(parseKinemaHostRequest(requestBody({
      ...envelope,
      payload: { ...envelope.payload, events: [{ ...event, entrySha256: 'e'.repeat(64) }] },
    })).ok).toBe(false);
  });
});

describe('KINEMA Hub receiver', () => {
  it('authenticates, binds identity, advances sequence, and returns no work or capability', async () => {
    const h = receiver();
    const result = await h.receiver.receive({ authorization: authorization(), body: requestBody() });
    expect(result.status).toBe(200);
    const response = JSON.parse(Buffer.from(result.body).toString('utf8')) as Record<string, unknown>;
    expect(response).toMatchObject({ disposition: 'idle', reasonCode: 'capabilities_off', acceptedSequence: 1, jobs: [] });
    expect(response.capabilities).toEqual(KINEMA_HOST_CAPABILITIES_OFF);
    expect(h.store.audit.at(-1)).toMatchObject({
      credentialId: CREDENTIAL_ID,
      authOutcome: 'accepted',
      sequenceOutcome: 'accepted',
      disposition: 'idle',
    });
    expect(JSON.stringify(h.store.audit)).not.toContain(SECRET);
  });

  it('rejects shared auth, wrong secrets, stale requests, and oversized bodies without fallback', async () => {
    const h = receiver();
    expect((await h.receiver.receive({ authorization: `Bearer ${CREDENTIAL_ID}.${SECRET}`, body: requestBody() })).status).toBe(401);
    expect((await h.receiver.receive({ authorization: `Kinema ${CREDENTIAL_ID}.${'B'.repeat(43)}`, body: requestBody() })).status).toBe(401);
    expect((await h.receiver.receive({
      authorization: authorization(),
      body: requestBody(pollEnvelope({ sentAt: '2026-12-06T11:30:00.000Z' })),
    })).status).toBe(409);
    expect((await h.receiver.receive({
      authorization: authorization(),
      body: new Uint8Array(KINEMA_HOST_MAX_REQUEST_BYTES + 1),
    })).status).toBe(413);
  });

  it('fails closed on a malformed credential lifecycle record', async () => {
    const h = receiver(credential({ expiresAt: 'not-a-timestamp' }));
    expect((await h.receiver.receive({ authorization: authorization(), body: requestBody() })).status).toBe(401);
  });

  it.each([
    [{ paused: true, controlVersion: 2 }, 'pause', 'owner_pause'],
    [{ killSwitchTripped: true, controlVersion: 3 }, 'stop', 'kill_switch'],
    [{ enabled: false, controlVersion: 4 }, 'stop', 'credential_disabled'],
  ] as const)('honors control state %o', async (control, disposition, reasonCode) => {
    const h = receiver(credential(control));
    const result = await h.receiver.receive({ authorization: authorization(), body: requestBody() });
    expect(result.status).toBe(200);
    expect(JSON.parse(Buffer.from(result.body).toString('utf8'))).toMatchObject({ disposition, reasonCode });
  });

  it('returns the original receipt for an exact retry but rejects conflicts, replay, and sequence gaps', async () => {
    const h = receiver();
    const first = await h.receiver.receive({ authorization: authorization(), body: requestBody() });
    const retry = await h.receiver.receive({ authorization: authorization(), body: requestBody() });
    expect(retry.status).toBe(200);
    expect(Buffer.from(retry.body).equals(Buffer.from(first.body))).toBe(true);
    expect(h.store.audit.at(-1)?.sequenceOutcome).toBe('replayed');

    const changed = pollEnvelope({ payload: { ...(pollEnvelope().payload as object), installedContractSha256: 'f'.repeat(64) } });
    expect((await h.receiver.receive({ authorization: authorization(), body: requestBody(changed) })).status).toBe(409);
    expect((await h.receiver.receive({
      authorization: authorization(),
      body: requestBody(pollEnvelope({ sequence: 3, requestId: '66666666-6666-4666-8666-666666666666' })),
    })).status).toBe(409);
    expect((await h.receiver.receive({
      authorization: authorization(),
      body: requestBody(pollEnvelope({ sequence: 1, requestId: '77777777-7777-4777-8777-777777777777' })),
    })).status).toBe(409);
  });

  it('pins the cross-batch host audit head as part of sequence acceptance', async () => {
    const h = receiver();
    const unsigned = {
      auditSequence: 1,
      eventId: EVENT_ID,
      occurredAt: NOW.toISOString(),
      eventType: 'transport.report' as const,
      subjectSha256: 'd'.repeat(64),
      previousEntrySha256: null,
    };
    const first: KinemaHostAuditEvent = { ...unsigned, entrySha256: kinemaHostAuditEntryHash(unsigned) };
    const firstEnvelope: KinemaHostEnvelope = {
      ...pollEnvelope(),
      kind: 'audit_batch',
      payload: { hostVersion: '1.0.0', supportedProtocolVersions: [1], events: [first] },
    };
    expect((await h.receiver.receive({ authorization: authorization(), body: requestBody(firstEnvelope) })).status).toBe(200);

    const badNextUnsigned = {
      ...unsigned,
      auditSequence: 2,
      eventId: '88888888-8888-4888-8888-888888888888',
      previousEntrySha256: 'e'.repeat(64),
    };
    const badNext: KinemaHostAuditEvent = { ...badNextUnsigned, entrySha256: kinemaHostAuditEntryHash(badNextUnsigned) };
    const secondEnvelope: KinemaHostEnvelope = {
      ...pollEnvelope({ sequence: 2, requestId: '99999999-9999-4999-8999-999999999999' }),
      kind: 'audit_batch',
      payload: { hostVersion: '1.0.0', supportedProtocolVersions: [1], events: [badNext] },
    };
    expect((await h.receiver.receive({ authorization: authorization(), body: requestBody(secondEnvelope) })).status).toBe(409);
    expect(h.store.audit.at(-1)?.reasonCode).toBe('audit_chain_conflict');
  });
});

class StaticCredentialSource implements KinemaHostCredentialSource {
  constructor(private readonly value: { readonly credentialId: string; readonly secret: string } | null) {}
  async getCredential(): Promise<{ readonly credentialId: string; readonly secret: string } | null> {
    return this.value;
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

function client(options: {
  readonly transport: KinemaOutboundTransport;
  readonly credentials?: KinemaHostCredentialSource;
  readonly state?: InMemoryKinemaHostStateStore;
  readonly random?: () => number;
}): KinemaOutboundHostClient {
  return new KinemaOutboundHostClient({
    endpoint: 'https://hub.example.test/api/kinema/v1/host',
    hostInstanceId: HOST_ID,
    hostVersion: '1.0.0',
    installedContractSha256: CONTRACT_SHA,
    credentials: options.credentials ?? new StaticCredentialSource({ credentialId: CREDENTIAL_ID, secret: SECRET }),
    state: options.state ?? new InMemoryKinemaHostStateStore(),
    transport: options.transport,
    now: () => NOW,
    requestId: () => REQUEST_ID,
    random: options.random ?? (() => 0),
  });
}

describe('KINEMA outbound-only host client', () => {
  it('requires credential-free HTTPS at the exact path and has no implicit transport', () => {
    const transport = new MockTransport(async () => { throw new Error('not used'); });
    const base = {
      hostInstanceId: HOST_ID,
      hostVersion: '1.0.0',
      installedContractSha256: CONTRACT_SHA,
      credentials: new StaticCredentialSource(null),
      state: new InMemoryKinemaHostStateStore(),
      transport,
    };
    expect(() => new KinemaOutboundHostClient({ ...base, endpoint: 'http://hub.example.test/api/kinema/v1/host' })).toThrow(/credential-free HTTPS/);
    expect(() => new KinemaOutboundHostClient({ ...base, endpoint: 'https://user:pass@hub.example.test/api/kinema/v1/host' })).toThrow(/credential-free HTTPS/);
    expect(() => new KinemaOutboundHostClient({ ...base, endpoint: 'https://hub.example.test/other' })).toThrow(/credential-free HTTPS/);
  });

  it('does nothing when the dedicated credential is absent', async () => {
    const transport = new MockTransport(async () => { throw new Error('must not run'); });
    await expect(client({ transport, credentials: new StaticCredentialSource(null) }).poll()).resolves.toEqual({
      outcome: 'disabled', reason: 'credential_missing', nextDelayMs: null,
    });
    expect(transport.requests).toHaveLength(0);
  });

  it('uses only an injected in-memory endpoint and obeys pause and kill-switch responses', async () => {
    const paused = receiver(credential({ paused: true }));
    const transport = new MockTransport(async (request) => paused.receiver.receive({
      authorization: request.headers.authorization ?? null,
      body: request.body,
    }));
    const result = await client({ transport }).poll();
    expect(result).toMatchObject({ outcome: 'paused', reason: 'owner_pause' });
    expect(transport.requests[0]).toMatchObject({ method: 'POST', timeoutMs: 15_000, maximumResponseBytes: 32_768 });

    const killed = receiver(credential({ killSwitchTripped: true }));
    const killedTransport = new MockTransport(async (request) => killed.receiver.receive({
      authorization: request.headers.authorization ?? null,
      body: request.body,
    }));
    await expect(client({ transport: killedTransport }).poll()).resolves.toMatchObject({ outcome: 'stopped', reason: 'kill_switch' });
  });

  it('retries the exact persisted envelope with bounded exponential backoff', async () => {
    const state = new InMemoryKinemaHostStateStore();
    const transport = new MockTransport(async () => { throw new Error('offline'); });
    const host = client({ transport, state, random: () => 0 });
    await expect(host.poll()).resolves.toMatchObject({ outcome: 'retry', reason: 'network_error', nextDelayMs: 500 });
    await expect(host.poll()).resolves.toMatchObject({ outcome: 'retry', reason: 'network_error', nextDelayMs: 1_000 });
    expect(transport.requests).toHaveLength(2);
    expect(Buffer.from(transport.requests[0]!.body).equals(Buffer.from(transport.requests[1]!.body))).toBe(true);
    expect(kinemaBackoffDelay(32, 1)).toBe(300_000);
  });

  it.each([
    [429, 'rate_limited'],
    [503, 'hub_unavailable'],
  ] as const)('retries only bounded transient HTTP %s', async (status, reason) => {
    const transport = new MockTransport(async () => ({ status, body: new Uint8Array() }));
    await expect(client({ transport }).poll()).resolves.toMatchObject({ outcome: 'retry', reason });
  });

  it('fails closed without an automatic retry on auth, schema, and oversized response failures', async () => {
    const auth = new MockTransport(async () => ({ status: 401, body: Buffer.from('{}') }));
    await expect(client({ transport: auth }).poll()).resolves.toMatchObject({ outcome: 'failed_closed', reason: 'authentication_or_control_rejected' });
    expect(auth.requests).toHaveLength(1);

    const malformed = new MockTransport(async () => ({ status: 200, body: Buffer.from('{"bad":true}') }));
    await expect(client({ transport: malformed }).poll()).resolves.toMatchObject({ outcome: 'failed_closed', reason: 'invalid_hub_response_malformed' });
    expect(malformed.requests).toHaveLength(1);

    const oversized = new MockTransport(async () => ({ status: 200, body: new Uint8Array(32_769) }));
    await expect(client({ transport: oversized }).poll()).resolves.toMatchObject({ outcome: 'failed_closed', reason: 'invalid_hub_response_oversized' });
    expect(oversized.requests).toHaveLength(1);
  });

  it('refuses an invalid outbound audit batch before calling the injected transport', async () => {
    const transport = new MockTransport(async () => { throw new Error('must not run'); });
    const invalidEvents = Array.from({ length: 33 }, () => ({} as KinemaHostAuditEvent));
    await expect(client({ transport }).reportAudit(invalidEvents)).resolves.toMatchObject({
      outcome: 'failed_closed', reason: 'invalid_outbound_request_malformed', nextDelayMs: null,
    });
    expect(transport.requests).toHaveLength(0);
  });

  it('never logs or returns the credential from protocol outcomes', async () => {
    const h = receiver();
    const transport = new MockTransport(async (request) => h.receiver.receive({
      authorization: request.headers.authorization ?? null,
      body: request.body,
    }));
    const result = await client({ transport }).poll();
    expect(result.outcome).toBe('accepted');
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(h.store.audit)).not.toContain(SECRET);
  });
});
