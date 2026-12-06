import { randomUUID } from 'node:crypto';

import { KINEMA_BRIDGE_ID, KINEMA_WORKSPACE_KEY } from './bridge-contract';
import {
  KINEMA_HOST_CAPABILITIES_OFF,
  KINEMA_HOST_MAX_REQUEST_BYTES,
  KINEMA_HOST_PROTOCOL_VERSION,
  compareKinemaVersions,
  isKinemaCredentialAttempt,
  kinemaHostEnvelopeDigest,
  kinemaHubReceiptHash,
  parseKinemaCredentialHeader,
  parseKinemaHostRequest,
  serializeKinemaMessage,
  verifyKinemaCredentialSecret,
  type KinemaHostEnvelope,
  type KinemaHubResponse,
} from './host-transport-contract';

export interface KinemaHostCredentialRecord {
  readonly credentialId: string;
  readonly bridgeId: typeof KINEMA_BRIDGE_ID;
  readonly workspaceKey: typeof KINEMA_WORKSPACE_KEY;
  readonly hostInstanceId: string;
  readonly tokenHashHex: string;
  readonly tokenSaltHex: string;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly killSwitchTripped: boolean;
  readonly revokedAt: string | null;
  readonly expiresAt: string;
  readonly controlVersion: number;
}

export interface KinemaHubAuditEntry {
  readonly occurredAt: string;
  readonly credentialId: string | null;
  readonly hostInstanceId: string | null;
  readonly requestId: string | null;
  readonly sequence: number | null;
  readonly requestSha256: string | null;
  readonly authOutcome: 'not_attempted' | 'accepted' | 'rejected';
  readonly sequenceOutcome: 'not_attempted' | 'accepted' | 'replayed' | 'rejected';
  readonly disposition: KinemaHubResponse['disposition'] | 'rejected';
  readonly reasonCode: string;
}

export type KinemaRequestClaim =
  | { readonly outcome: 'accepted'; readonly response: KinemaHubResponse }
  | { readonly outcome: 'replayed'; readonly response: KinemaHubResponse }
  | { readonly outcome: 'rejected'; readonly reasonCode: 'request_conflict' | 'sequence_replay' | 'sequence_gap' | 'audit_chain_conflict' | 'control_changed' };

/**
 * The production implementation must make `acceptRequest` one transaction:
 * credential row lock, sequence/audit-head comparison, receipt insert, and head update.
 * No database implementation or migration is registered by this repository-only increment.
 */
export interface KinemaHostCredentialStore {
  findCredential(credentialId: string): Promise<KinemaHostCredentialRecord | null>;
  acceptRequest(input: {
    readonly credentialId: string;
    readonly envelope: KinemaHostEnvelope;
    readonly requestSha256: string;
    readonly expectedControlVersion: number;
    readonly response: KinemaHubResponse;
  }): Promise<KinemaRequestClaim>;
  appendHubAudit(entry: KinemaHubAuditEntry): Promise<void>;
}

export interface KinemaReceiverResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface KinemaHostReceiverOptions {
  readonly store: KinemaHostCredentialStore;
  readonly minimumHostVersion: string;
  readonly maximumHostVersion: string;
  readonly pollAfterMs?: number;
  readonly maximumClockSkewMs?: number;
  readonly now?: () => Date;
  readonly receiptId?: () => string;
}

export class KinemaHostReceiver {
  readonly #options: Required<Omit<KinemaHostReceiverOptions, 'store'>> & Pick<KinemaHostReceiverOptions, 'store'>;

  constructor(options: KinemaHostReceiverOptions) {
    compareKinemaVersions(options.minimumHostVersion, options.maximumHostVersion);
    if (compareKinemaVersions(options.minimumHostVersion, options.maximumHostVersion) > 0) {
      throw new Error('minimum KINEMA host version cannot exceed maximum host version');
    }
    const pollAfterMs = options.pollAfterMs ?? 30_000;
    if (!Number.isSafeInteger(pollAfterMs) || pollAfterMs < 5_000 || pollAfterMs > 300_000) {
      throw new Error('KINEMA poll interval must be between 5 seconds and 5 minutes');
    }
    this.#options = {
      store: options.store,
      minimumHostVersion: options.minimumHostVersion,
      maximumHostVersion: options.maximumHostVersion,
      pollAfterMs,
      maximumClockSkewMs: options.maximumClockSkewMs ?? 10 * 60_000,
      now: options.now ?? (() => new Date()),
      receiptId: options.receiptId ?? randomUUID,
    };
  }

  async receive(input: { readonly authorization: string | null; readonly body: Uint8Array }): Promise<KinemaReceiverResult> {
    const now = this.#options.now();
    if (input.body.byteLength > KINEMA_HOST_MAX_REQUEST_BYTES) {
      await this.#audit(rejectedAudit(now, 'payload_oversized'));
      return errorResult(413, 'payload_oversized');
    }
    const parsed = parseKinemaHostRequest(input.body);
    if (!parsed.ok) {
      await this.#audit(rejectedAudit(now, parsed.code === 'oversized' ? 'payload_oversized' : 'malformed_payload'));
      return errorResult(parsed.code === 'oversized' ? 413 : 400, parsed.code === 'oversized' ? 'payload_oversized' : 'malformed_payload');
    }
    const envelope = parsed.value;
    const requestSha256 = kinemaHostEnvelopeDigest(envelope);
    const auditBase = {
      occurredAt: now.toISOString(),
      credentialId: envelope.credentialId,
      hostInstanceId: envelope.hostInstanceId,
      requestId: envelope.requestId,
      sequence: envelope.sequence,
      requestSha256,
    } as const;

    if (!isKinemaCredentialAttempt(input.authorization)) {
      await this.#audit({ ...auditBase, authOutcome: 'rejected', sequenceOutcome: 'not_attempted', disposition: 'rejected', reasonCode: 'dedicated_credential_required' });
      return errorResult(401, 'dedicated_credential_required');
    }
    const presented = parseKinemaCredentialHeader(input.authorization);
    if (!presented || presented.credentialId !== envelope.credentialId) {
      await this.#audit({ ...auditBase, authOutcome: 'rejected', sequenceOutcome: 'not_attempted', disposition: 'rejected', reasonCode: 'unauthenticated' });
      return errorResult(401, 'unauthenticated');
    }
    const credential = await this.#options.store.findCredential(presented.credentialId);
    if (!credential || !credentialRecordIsValid(credential) || !credentialMatchesEnvelope(credential, envelope) ||
      !verifyKinemaCredentialSecret(presented.secret, credential.tokenSaltHex, credential.tokenHashHex)) {
      await this.#audit({ ...auditBase, authOutcome: 'rejected', sequenceOutcome: 'not_attempted', disposition: 'rejected', reasonCode: 'unauthenticated' });
      return errorResult(401, 'unauthenticated');
    }
    if (credential.revokedAt !== null || Date.parse(credential.expiresAt) <= now.getTime()) {
      await this.#audit({ ...auditBase, authOutcome: 'rejected', sequenceOutcome: 'not_attempted', disposition: 'rejected', reasonCode: 'credential_inactive' });
      return errorResult(401, 'credential_inactive');
    }
    const sentAt = Date.parse(envelope.sentAt);
    if (Math.abs(now.getTime() - sentAt) > this.#options.maximumClockSkewMs) {
      await this.#audit({ ...auditBase, authOutcome: 'accepted', sequenceOutcome: 'not_attempted', disposition: 'rejected', reasonCode: 'stale_request' });
      return errorResult(409, 'stale_request');
    }

    const hostVersion = envelope.payload.hostVersion;
    const control = decideControl(credential, hostVersion, this.#options.minimumHostVersion, this.#options.maximumHostVersion);
    const partialResponse = {
      protocolVersion: KINEMA_HOST_PROTOCOL_VERSION,
      bridgeId: KINEMA_BRIDGE_ID,
      workspaceKey: KINEMA_WORKSPACE_KEY,
      requestId: envelope.requestId,
      receiptId: this.#options.receiptId(),
      acceptedSequence: envelope.sequence,
      receivedAt: now.toISOString(),
      disposition: control.disposition,
      reasonCode: control.reasonCode,
      controlVersion: credential.controlVersion,
      minimumHostVersion: this.#options.minimumHostVersion,
      maximumHostVersion: this.#options.maximumHostVersion,
      pollAfterMs: this.#options.pollAfterMs,
      capabilities: KINEMA_HOST_CAPABILITIES_OFF,
      jobs: [],
    } as const;
    const response: KinemaHubResponse = {
      ...partialResponse,
      receiptSha256: kinemaHubReceiptHash(partialResponse),
    };
    if (control.disposition !== 'idle') {
      await this.#audit({
        ...auditBase,
        authOutcome: 'accepted',
        sequenceOutcome: 'not_attempted',
        disposition: control.disposition,
        reasonCode: control.reasonCode,
      });
      if (envelope.kind !== 'poll') return errorResult(423, control.reasonCode);
      return { status: 200, headers: responseHeaders(), body: serializeKinemaMessage(response) };
    }
    const claim = await this.#options.store.acceptRequest({
      credentialId: credential.credentialId,
      envelope,
      requestSha256,
      expectedControlVersion: credential.controlVersion,
      response,
    });
    if (claim.outcome === 'rejected') {
      await this.#audit({ ...auditBase, authOutcome: 'accepted', sequenceOutcome: 'rejected', disposition: 'rejected', reasonCode: claim.reasonCode });
      return errorResult(409, claim.reasonCode);
    }
    await this.#audit({
      ...auditBase,
      authOutcome: 'accepted',
      sequenceOutcome: claim.outcome,
      disposition: claim.response.disposition,
      reasonCode: claim.response.reasonCode,
    });
    return {
      status: 200,
      headers: responseHeaders(),
      body: serializeKinemaMessage(claim.response),
    };
  }

  async #audit(entry: KinemaHubAuditEntry): Promise<void> {
    await this.#options.store.appendHubAudit(entry);
  }
}

interface StoredReceipt {
  readonly sequence: number;
  readonly requestSha256: string;
  readonly response: KinemaHubResponse;
}

interface CredentialState {
  record: KinemaHostCredentialRecord;
  lastSequence: number;
  lastAuditSequence: number;
  lastAuditHash: string | null;
  readonly receipts: Map<string, StoredReceipt>;
}

/** Test/rehearsal store only. It never reaches a database. */
export class InMemoryKinemaHostCredentialStore implements KinemaHostCredentialStore {
  readonly #credentials = new Map<string, CredentialState>();
  readonly audit: KinemaHubAuditEntry[] = [];

  addCredential(record: KinemaHostCredentialRecord): void {
    this.#credentials.set(record.credentialId, {
      record,
      lastSequence: 0,
      lastAuditSequence: 0,
      lastAuditHash: null,
      receipts: new Map(),
    });
  }

  replaceCredential(record: KinemaHostCredentialRecord): void {
    const existing = this.#credentials.get(record.credentialId);
    if (!existing) throw new Error('cannot replace an unknown KINEMA credential');
    existing.record = record;
  }

  async findCredential(credentialId: string): Promise<KinemaHostCredentialRecord | null> {
    return this.#credentials.get(credentialId)?.record ?? null;
  }

  async acceptRequest(input: {
    readonly credentialId: string;
    readonly envelope: KinemaHostEnvelope;
    readonly requestSha256: string;
    readonly expectedControlVersion: number;
    readonly response: KinemaHubResponse;
  }): Promise<KinemaRequestClaim> {
    const state = this.#credentials.get(input.credentialId);
    if (!state) return { outcome: 'rejected', reasonCode: 'request_conflict' };
    if (state.record.controlVersion !== input.expectedControlVersion) {
      return { outcome: 'rejected', reasonCode: 'control_changed' };
    }
    const prior = state.receipts.get(input.envelope.requestId);
    if (prior) {
      if (prior.sequence === input.envelope.sequence && prior.requestSha256 === input.requestSha256) {
        return { outcome: 'replayed', response: prior.response };
      }
      return { outcome: 'rejected', reasonCode: 'request_conflict' };
    }
    if (input.envelope.sequence <= state.lastSequence) return { outcome: 'rejected', reasonCode: 'sequence_replay' };
    if (input.envelope.sequence !== state.lastSequence + 1) return { outcome: 'rejected', reasonCode: 'sequence_gap' };
    if (input.envelope.kind === 'audit_batch') {
      const first = input.envelope.payload.events[0]!;
      if (first.auditSequence !== state.lastAuditSequence + 1 || first.previousEntrySha256 !== state.lastAuditHash) {
        return { outcome: 'rejected', reasonCode: 'audit_chain_conflict' };
      }
      const last = input.envelope.payload.events.at(-1)!;
      state.lastAuditSequence = last.auditSequence;
      state.lastAuditHash = last.entrySha256;
    }
    state.lastSequence = input.envelope.sequence;
    state.receipts.set(input.envelope.requestId, {
      sequence: input.envelope.sequence,
      requestSha256: input.requestSha256,
      response: input.response,
    });
    return { outcome: 'accepted', response: input.response };
  }

  async appendHubAudit(entry: KinemaHubAuditEntry): Promise<void> {
    this.audit.push(entry);
  }
}

function credentialMatchesEnvelope(credential: KinemaHostCredentialRecord, envelope: KinemaHostEnvelope): boolean {
  return credential.bridgeId === envelope.bridgeId &&
    credential.workspaceKey === envelope.workspaceKey &&
    credential.hostInstanceId === envelope.hostInstanceId;
}

function credentialRecordIsValid(credential: KinemaHostCredentialRecord): boolean {
  const expiresAt = Date.parse(credential.expiresAt);
  const revokedAt = credential.revokedAt === null ? null : Date.parse(credential.revokedAt);
  return Number.isFinite(expiresAt) && new Date(expiresAt).toISOString() === credential.expiresAt &&
    (revokedAt === null || (Number.isFinite(revokedAt) && new Date(revokedAt).toISOString() === credential.revokedAt)) &&
    Number.isSafeInteger(credential.controlVersion) && credential.controlVersion > 0;
}

function decideControl(
  credential: KinemaHostCredentialRecord,
  hostVersion: string,
  minimumHostVersion: string,
  maximumHostVersion: string,
): { readonly disposition: KinemaHubResponse['disposition']; readonly reasonCode: string } {
  if (!credential.enabled) return { disposition: 'stop', reasonCode: 'credential_disabled' };
  if (credential.killSwitchTripped) return { disposition: 'stop', reasonCode: 'kill_switch' };
  if (credential.paused) return { disposition: 'pause', reasonCode: 'owner_pause' };
  if (compareKinemaVersions(hostVersion, minimumHostVersion) < 0 || compareKinemaVersions(hostVersion, maximumHostVersion) > 0) {
    return { disposition: 'upgrade_required', reasonCode: 'host_version_incompatible' };
  }
  return { disposition: 'idle', reasonCode: 'capabilities_off' };
}

function rejectedAudit(now: Date, reasonCode: string): KinemaHubAuditEntry {
  return {
    occurredAt: now.toISOString(),
    credentialId: null,
    hostInstanceId: null,
    requestId: null,
    sequence: null,
    requestSha256: null,
    authOutcome: 'not_attempted',
    sequenceOutcome: 'not_attempted',
    disposition: 'rejected',
    reasonCode,
  };
}

function responseHeaders(): Readonly<Record<string, string>> {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
}

function errorResult(status: number, code: string): KinemaReceiverResult {
  return {
    status,
    headers: responseHeaders(),
    body: Buffer.from(`${JSON.stringify({ error: code })}\n`, 'utf8'),
  };
}
