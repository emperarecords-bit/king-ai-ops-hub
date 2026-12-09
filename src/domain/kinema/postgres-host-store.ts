import { KINEMA_HOST_CAPABILITIES_OFF } from './host-transport-contract';
import { sql } from 'drizzle-orm';

import { getDb } from '@/db/client';
import type {
  KinemaHostCredentialRecord,
  KinemaHostCredentialStore,
  KinemaHubAuditEntry,
  KinemaRequestClaim,
} from './host-receiver';
import type { KinemaHostEnvelope, KinemaHubResponse } from './host-transport-contract';

function rowsOf<T>(result: unknown): T[] {
  const wrapped = (result as { rows?: T[] }).rows;
  if (Array.isArray(wrapped)) return wrapped;
  return Array.isArray(result) ? result as T[] : [];
}

function canonicalTimestamp(value: string | Date): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function reportEvidence(envelope: KinemaHostEnvelope): Record<string, unknown> {
  if (envelope.kind !== 'inventory_report') return {};
  const report = envelope.payload.report;
  return {
    reportSha256: report.reportSha256,
    rootIdentitySha256: report.rootIdentitySha256,
    previousInventorySha256: report.previousInventorySha256,
    currentInventorySha256: report.currentInventorySha256,
    added: report.added,
    modified: report.modified,
    removed: report.removed,
    unchanged: report.unchanged,
  };
}

/** Runtime adapter. Every query calls a fixed SECURITY DEFINER function; app_server has no table grants. */
export class PostgresKinemaHostCredentialStore implements KinemaHostCredentialStore {
  async findCredential(credentialId: string): Promise<KinemaHostCredentialRecord | null> {
    const result = await getDb().execute(sql`
      select credential_id, bridge_id, workspace_key, host_instance_id, token_hash_hex,
             token_salt_hex, enabled, paused, kill_switch_tripped, revoked_at, expires_at,
             control_version
        from app.lookup_kinema_bridge_credential(${credentialId}::uuid)
    `);
    const row = rowsOf<{
      credential_id: string;
      bridge_id: 'kinema-local-v1';
      workspace_key: 'cosmic-core';
      host_instance_id: string;
      token_hash_hex: string;
      token_salt_hex: string;
      enabled: boolean;
      paused: boolean;
      kill_switch_tripped: boolean;
      revoked_at: string | Date | null;
      expires_at: string | Date;
      control_version: number;
    }>(result)[0];
    if (!row) return null;
    return {
      credentialId: row.credential_id,
      bridgeId: row.bridge_id,
      workspaceKey: row.workspace_key,
      hostInstanceId: row.host_instance_id,
      tokenHashHex: row.token_hash_hex,
      tokenSaltHex: row.token_salt_hex,
      enabled: row.enabled,
      paused: row.paused,
      killSwitchTripped: row.kill_switch_tripped,
      revokedAt: row.revoked_at === null ? null : canonicalTimestamp(row.revoked_at),
      expiresAt: canonicalTimestamp(row.expires_at),
      controlVersion: Number(row.control_version),
    };
  }

  async acceptRequest(input: {
    readonly credentialId: string;
    readonly envelope: KinemaHostEnvelope;
    readonly requestSha256: string;
    readonly expectedControlVersion: number;
    readonly response: KinemaHubResponse;
  }): Promise<KinemaRequestClaim> {
    const events = input.envelope.kind === 'audit_batch' ? input.envelope.payload.events : [];
    const first = events[0];
    const last = events.at(-1);
    const result = await getDb().execute(sql`
      select outcome, reason_code, stored_response
        from app.accept_kinema_bridge_request(
          ${input.credentialId}::uuid,
          ${input.envelope.requestId}::uuid,
          ${input.envelope.sequence}::bigint,
          ${input.requestSha256},
          ${input.envelope.kind},
          ${input.expectedControlVersion},
          ${first?.auditSequence ?? null}::bigint,
          ${first?.previousEntrySha256 ?? null},
          ${last?.auditSequence ?? null}::bigint,
          ${last?.entrySha256 ?? null},
          ${JSON.stringify(reportEvidence(input.envelope))}::text::jsonb,
          ${JSON.stringify(input.response)}::text::jsonb
        )
    `);
    const row = rowsOf<{
      outcome: 'accepted' | 'replayed' | 'rejected';
      reason_code: string | null;
      stored_response: KinemaHubResponse | string | null;
    }>(result)[0];
    if (!row) return { outcome: 'rejected', reasonCode: 'request_conflict' };
    if (row.outcome === 'rejected') {
      const allowed = ['request_conflict', 'sequence_replay', 'sequence_gap', 'audit_chain_conflict', 'control_changed'] as const;
      const reasonCode = allowed.find((value) => value === row.reason_code) ?? 'request_conflict';
      return { outcome: 'rejected', reasonCode };
    }
    const response = typeof row.stored_response === 'string'
      ? JSON.parse(row.stored_response) as KinemaHubResponse
      : row.stored_response;
    if (!response) return { outcome: 'rejected', reasonCode: 'request_conflict' };
    return {
      outcome: row.outcome,
      response: {
        protocolVersion: response.protocolVersion,
        bridgeId: response.bridgeId,
        workspaceKey: response.workspaceKey,
        requestId: response.requestId,
        receiptId: response.receiptId,
        acceptedSequence: response.acceptedSequence,
        receivedAt: response.receivedAt,
        disposition: response.disposition,
        reasonCode: response.reasonCode,
        controlVersion: response.controlVersion,
        minimumHostVersion: response.minimumHostVersion,
        maximumHostVersion: response.maximumHostVersion,
        pollAfterMs: response.pollAfterMs,
        capabilities: KINEMA_HOST_CAPABILITIES_OFF,
        jobs: [],
        receiptSha256: response.receiptSha256,
      },
    };
  }

  async appendHubAudit(entry: KinemaHubAuditEntry): Promise<void> {
    await getDb().execute(sql`
      select app.append_kinema_bridge_audit(
        ${entry.occurredAt}::timestamptz,
        ${entry.credentialId}::uuid,
        ${entry.hostInstanceId}::uuid,
        ${entry.requestId}::uuid,
        ${entry.sequence}::bigint,
        ${entry.requestSha256},
        ${entry.authOutcome},
        ${entry.sequenceOutcome},
        ${entry.disposition},
        ${entry.reasonCode}
      )
    `);
  }
}
