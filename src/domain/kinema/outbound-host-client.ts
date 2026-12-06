import { randomUUID } from 'node:crypto';

import { KINEMA_BRIDGE_ID, KINEMA_WORKSPACE_KEY } from './bridge-contract';
import type { KinemaInventoryChangeReport } from './inventory-reporting';
import {
  KINEMA_HOST_CAPABILITIES_OFF,
  KINEMA_HOST_MAX_RESPONSE_BYTES,
  KINEMA_HOST_PROTOCOL_VERSION,
  kinemaHostEnvelopeDigest,
  parseKinemaHubResponse,
  parseKinemaHostRequest,
  serializeKinemaMessage,
  type KinemaHostAuditEvent,
  type KinemaHostEnvelope,
  type KinemaHubResponse,
} from './host-transport-contract';

export const KINEMA_HOST_ENDPOINT_PATH = '/api/kinema/v1/host' as const;
export const KINEMA_HOST_REQUEST_TIMEOUT_MS = 15_000;
export const KINEMA_HOST_BACKOFF_BASE_MS = 1_000;
export const KINEMA_HOST_BACKOFF_MAX_MS = 5 * 60_000;

export interface KinemaHostCredentialSource {
  /** Future implementation: Windows Credential Manager under the non-interactive service identity. */
  getCredential(): Promise<{ readonly credentialId: string; readonly secret: string } | null>;
}

export interface KinemaOutboundRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly timeoutMs: number;
  readonly maximumResponseBytes: number;
}

export interface KinemaOutboundResponse {
  readonly status: number;
  readonly body: Uint8Array;
}

/** No implementation is provided here: tests inject an in-memory endpoint. */
export interface KinemaOutboundTransport {
  post(request: KinemaOutboundRequest): Promise<KinemaOutboundResponse>;
}

export interface KinemaHostDurableState {
  readonly lastAcceptedSequence: number;
  readonly lastHubReceiptId: string | null;
  readonly pending: KinemaHostEnvelope | null;
  readonly consecutiveFailures: number;
}

export interface KinemaHostStateStore {
  load(): Promise<KinemaHostDurableState>;
  save(state: KinemaHostDurableState): Promise<void>;
}

export type KinemaHostExchangeResult =
  | { readonly outcome: 'disabled'; readonly reason: 'credential_missing'; readonly nextDelayMs: null }
  | { readonly outcome: 'accepted'; readonly reason: string; readonly nextDelayMs: number; readonly response: KinemaHubResponse }
  | { readonly outcome: 'paused' | 'stopped' | 'upgrade_required'; readonly reason: string; readonly nextDelayMs: number; readonly response: KinemaHubResponse }
  | { readonly outcome: 'retry'; readonly reason: 'network_error' | 'hub_unavailable' | 'rate_limited'; readonly nextDelayMs: number }
  | { readonly outcome: 'failed_closed'; readonly reason: string; readonly nextDelayMs: null };

export interface KinemaOutboundHostClientOptions {
  readonly endpoint: string;
  readonly hostInstanceId: string;
  readonly hostVersion: string;
  readonly installedContractSha256: string;
  readonly credentials: KinemaHostCredentialSource;
  readonly state: KinemaHostStateStore;
  readonly transport: KinemaOutboundTransport;
  readonly now?: () => Date;
  readonly requestId?: () => string;
  readonly random?: () => number;
}

/**
 * One-call outbound client. It never listens, schedules itself, touches the filesystem,
 * launches a process, or supplies a default network transport. A caller must explicitly
 * invoke one exchange and inject every side-effecting port.
 */
export class KinemaOutboundHostClient {
  readonly #options: Required<Omit<KinemaOutboundHostClientOptions, 'credentials' | 'state' | 'transport'>> &
    Pick<KinemaOutboundHostClientOptions, 'credentials' | 'state' | 'transport'>;

  constructor(options: KinemaOutboundHostClientOptions) {
    this.#options = {
      ...options,
      endpoint: validateEndpoint(options.endpoint),
      now: options.now ?? (() => new Date()),
      requestId: options.requestId ?? randomUUID,
      random: options.random ?? Math.random,
    };
  }

  async poll(): Promise<KinemaHostExchangeResult> {
    return this.#exchange('poll', {
      hostVersion: this.#options.hostVersion,
      supportedProtocolVersions: [KINEMA_HOST_PROTOCOL_VERSION],
      installedContractSha256: this.#options.installedContractSha256,
      lastHubReceiptId: (await this.#options.state.load()).lastHubReceiptId,
      capabilities: KINEMA_HOST_CAPABILITIES_OFF,
    });
  }

  async reportAudit(events: readonly KinemaHostAuditEvent[]): Promise<KinemaHostExchangeResult> {
    return this.#exchange('audit_batch', {
      hostVersion: this.#options.hostVersion,
      supportedProtocolVersions: [KINEMA_HOST_PROTOCOL_VERSION],
      events,
    });
  }

  async reportInventory(report: KinemaInventoryChangeReport): Promise<KinemaHostExchangeResult> {
    return this.#exchange('inventory_report', {
      hostVersion: this.#options.hostVersion,
      supportedProtocolVersions: [KINEMA_HOST_PROTOCOL_VERSION],
      report,
    });
  }

  async #exchange(kind: KinemaHostEnvelope['kind'], payload: KinemaHostEnvelope['payload']): Promise<KinemaHostExchangeResult> {
    const credential = await this.#options.credentials.getCredential();
    if (!credential) return { outcome: 'disabled', reason: 'credential_missing', nextDelayMs: null };
    let state = await this.#options.state.load();
    let envelope = state.pending;
    if (envelope !== null && envelope.kind !== kind) {
      return { outcome: 'failed_closed', reason: 'different_request_already_pending', nextDelayMs: null };
    }
    if (envelope !== null && JSON.stringify(envelope.payload) !== JSON.stringify(payload)) {
      return { outcome: 'failed_closed', reason: 'pending_request_payload_mismatch', nextDelayMs: null };
    }
    if (envelope === null) {
      envelope = {
        protocolVersion: KINEMA_HOST_PROTOCOL_VERSION,
        bridgeId: KINEMA_BRIDGE_ID,
        workspaceKey: KINEMA_WORKSPACE_KEY,
        credentialId: credential.credentialId,
        hostInstanceId: this.#options.hostInstanceId,
        sequence: state.lastAcceptedSequence + 1,
        requestId: this.#options.requestId(),
        sentAt: this.#options.now().toISOString(),
        kind,
        payload,
      } as KinemaHostEnvelope;
      state = { ...state, pending: envelope };
      await this.#options.state.save(state);
    }
    if (envelope.credentialId !== credential.credentialId || envelope.hostInstanceId !== this.#options.hostInstanceId) {
      return { outcome: 'failed_closed', reason: 'pending_request_identity_mismatch', nextDelayMs: null };
    }

    const body = serializeKinemaMessage(envelope);
    const outboundValidation = parseKinemaHostRequest(body);
    if (!outboundValidation.ok) {
      return { outcome: 'failed_closed', reason: `invalid_outbound_request_${outboundValidation.code}`, nextDelayMs: null };
    }
    let rawResponse: KinemaOutboundResponse;
    try {
      rawResponse = await this.#options.transport.post({
        url: this.#options.endpoint,
        method: 'POST',
        headers: {
          authorization: `Kinema ${credential.credentialId}.${credential.secret}`,
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-kinema-request-sha256': kinemaHostEnvelopeDigest(envelope),
        },
        body,
        timeoutMs: KINEMA_HOST_REQUEST_TIMEOUT_MS,
        maximumResponseBytes: KINEMA_HOST_MAX_RESPONSE_BYTES,
      });
    } catch {
      return this.#retry(state, 'network_error');
    }

    if (rawResponse.status === 429) return this.#retry(state, 'rate_limited');
    if (rawResponse.status >= 500 && rawResponse.status <= 599) return this.#retry(state, 'hub_unavailable');
    if (rawResponse.status !== 200) {
      const reason = rawResponse.status === 401 || rawResponse.status === 403
        ? 'authentication_or_control_rejected'
        : `hub_rejected_${rawResponse.status}`;
      return { outcome: 'failed_closed', reason, nextDelayMs: null };
    }
    const parsed = parseKinemaHubResponse(rawResponse.body);
    if (!parsed.ok) return { outcome: 'failed_closed', reason: `invalid_hub_response_${parsed.code}`, nextDelayMs: null };
    const response = parsed.value;
    if (response.requestId !== envelope.requestId || response.acceptedSequence !== envelope.sequence) {
      return { outcome: 'failed_closed', reason: 'hub_response_binding_mismatch', nextDelayMs: null };
    }
    if (response.disposition === 'pause') {
      await this.#options.state.save({ ...state, pending: null, consecutiveFailures: 0 });
      return { outcome: 'paused', reason: response.reasonCode, nextDelayMs: response.pollAfterMs, response };
    }
    if (response.disposition === 'stop') {
      await this.#options.state.save({ ...state, pending: null, consecutiveFailures: 0 });
      return { outcome: 'stopped', reason: response.reasonCode, nextDelayMs: response.pollAfterMs, response };
    }
    if (response.disposition === 'upgrade_required') {
      await this.#options.state.save({ ...state, pending: null, consecutiveFailures: 0 });
      return { outcome: 'upgrade_required', reason: response.reasonCode, nextDelayMs: response.pollAfterMs, response };
    }
    const nextState: KinemaHostDurableState = {
      lastAcceptedSequence: envelope.sequence,
      lastHubReceiptId: response.receiptId,
      pending: null,
      consecutiveFailures: 0,
    };
    await this.#options.state.save(nextState);
    return { outcome: 'accepted', reason: response.reasonCode, nextDelayMs: response.pollAfterMs, response };
  }

  async #retry(
    state: KinemaHostDurableState,
    reason: 'network_error' | 'hub_unavailable' | 'rate_limited',
  ): Promise<KinemaHostExchangeResult> {
    const consecutiveFailures = Math.min(state.consecutiveFailures + 1, 32);
    await this.#options.state.save({ ...state, consecutiveFailures });
    return {
      outcome: 'retry',
      reason,
      nextDelayMs: kinemaBackoffDelay(consecutiveFailures, this.#options.random()),
    };
  }
}

export class InMemoryKinemaHostStateStore implements KinemaHostStateStore {
  #state: KinemaHostDurableState = {
    lastAcceptedSequence: 0,
    lastHubReceiptId: null,
    pending: null,
    consecutiveFailures: 0,
  };

  async load(): Promise<KinemaHostDurableState> {
    return structuredClone(this.#state);
  }

  async save(state: KinemaHostDurableState): Promise<void> {
    this.#state = structuredClone(state);
  }
}

export function kinemaBackoffDelay(consecutiveFailures: number, randomUnit: number): number {
  if (!Number.isSafeInteger(consecutiveFailures) || consecutiveFailures < 1) throw new Error('failure count must be a positive safe integer');
  if (!Number.isFinite(randomUnit) || randomUnit < 0 || randomUnit > 1) throw new Error('backoff random value must be between 0 and 1');
  const exponential = Math.min(KINEMA_HOST_BACKOFF_MAX_MS, KINEMA_HOST_BACKOFF_BASE_MS * (2 ** (consecutiveFailures - 1)));
  return Math.floor(exponential * (0.5 + randomUnit * 0.5));
}

function validateEndpoint(value: string): string {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error('KINEMA Hub endpoint must be a valid URL');
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    endpoint.pathname !== KINEMA_HOST_ENDPOINT_PATH) {
    throw new Error(`KINEMA Hub endpoint must be credential-free HTTPS at ${KINEMA_HOST_ENDPOINT_PATH}`);
  }
  return endpoint.toString();
}
