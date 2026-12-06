import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/**
 * Dedicated KINEMA machine credentials. These rows are deliberately not tenant-session tables:
 * the host authenticates before a human/tenant session exists. app_server has no direct grants;
 * the only runtime access is through the narrow SECURITY DEFINER functions in src/db/rls.sql.
 */
export const kinemaBridgeCredentials = pgTable(
  'kinema_bridge_credentials',
  {
    id: uuid('id').primaryKey(),
    bridgeId: text('bridge_id').notNull(),
    workspaceKey: text('workspace_key').notNull(),
    hostInstanceId: uuid('host_instance_id').notNull(),
    secretHash: text('secret_hash').notNull(),
    secretSalt: text('secret_salt').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastSequence: bigint('last_sequence', { mode: 'number' }).notNull().default(0),
    lastAuditSequence: bigint('last_audit_sequence', { mode: 'number' }).notNull().default(0),
    lastAuditHash: text('last_audit_hash'),
    createdAt,
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('kinema_bridge_credentials_identity_uq').on(t.bridgeId, t.workspaceKey, t.hostInstanceId),
    index('kinema_bridge_credentials_scope_idx').on(t.bridgeId, t.workspaceKey),
    check('kinema_bridge_credentials_bridge_ck', sql`${t.bridgeId} = 'kinema-local-v1'`),
    check('kinema_bridge_credentials_workspace_ck', sql`${t.workspaceKey} = 'cosmic-core'`),
    check('kinema_bridge_credentials_hash_ck', sql`${t.secretHash} ~ '^[0-9a-f]{128}$'`),
    check('kinema_bridge_credentials_salt_ck', sql`${t.secretSalt} ~ '^[0-9a-f]{32}$'`),
    check('kinema_bridge_credentials_sequence_ck', sql`${t.lastSequence} >= 0 and ${t.lastAuditSequence} >= 0`),
    check('kinema_bridge_credentials_audit_hash_ck', sql`${t.lastAuditHash} is null or ${t.lastAuditHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/** One authoritative control row. Default is killed so a provisioned credential is inert. */
export const kinemaBridgeControls = pgTable(
  'kinema_bridge_controls',
  {
    bridgeId: text('bridge_id').notNull(),
    workspaceKey: text('workspace_key').notNull(),
    state: text('state').notNull().default('killed'),
    controlVersion: integer('control_version').notNull().default(1),
    reasonCode: text('reason_code').notNull().default('not_authorized'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('kinema_bridge_controls_scope_uq').on(t.bridgeId, t.workspaceKey),
    check('kinema_bridge_controls_bridge_ck', sql`${t.bridgeId} = 'kinema-local-v1'`),
    check('kinema_bridge_controls_workspace_ck', sql`${t.workspaceKey} = 'cosmic-core'`),
    check('kinema_bridge_controls_state_ck', sql`${t.state} in ('active','paused','killed')`),
    check('kinema_bridge_controls_version_ck', sql`${t.controlVersion} > 0`),
    check('kinema_bridge_controls_reason_ck', sql`length(${t.reasonCode}) between 1 and 80`),
  ],
);

/** Exact accepted request binding and its deterministic response. No raw host content is stored. */
export const kinemaBridgeReceipts = pgTable(
  'kinema_bridge_receipts',
  {
    id: uuid('id').primaryKey(),
    credentialId: uuid('credential_id').notNull().references(() => kinemaBridgeCredentials.id, { onDelete: 'restrict' }),
    requestId: uuid('request_id').notNull(),
    sequence: bigint('sequence', { mode: 'number' }).notNull(),
    requestSha256: text('request_sha256').notNull(),
    requestKind: text('request_kind').notNull(),
    reportEvidence: jsonb('report_evidence').$type<Record<string, unknown>>().notNull().default({}),
    response: jsonb('response').$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    createdAt,
  },
  (t) => [
    uniqueIndex('kinema_bridge_receipts_request_uq').on(t.credentialId, t.requestId),
    uniqueIndex('kinema_bridge_receipts_sequence_uq').on(t.credentialId, t.sequence),
    check('kinema_bridge_receipts_sequence_ck', sql`${t.sequence} > 0`),
    check('kinema_bridge_receipts_digest_ck', sql`${t.requestSha256} ~ '^[0-9a-f]{64}$'`),
    check('kinema_bridge_receipts_kind_ck', sql`${t.requestKind} in ('poll','audit_batch','inventory_report')`),
    check('kinema_bridge_receipts_evidence_size_ck', sql`octet_length(${t.reportEvidence}::text) <= 2048`),
    check('kinema_bridge_receipts_response_size_ck', sql`octet_length(${t.response}::text) <= 4096`),
  ],
);

/** Bounded Hub-side decision evidence. Exact replay is deduplicated by the partial identity below. */
export const kinemaBridgeAuditLogs = pgTable(
  'kinema_bridge_audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    credentialId: uuid('credential_id'),
    hostInstanceId: uuid('host_instance_id'),
    requestId: uuid('request_id'),
    sequence: bigint('sequence', { mode: 'number' }),
    requestSha256: text('request_sha256'),
    authOutcome: text('auth_outcome').notNull(),
    sequenceOutcome: text('sequence_outcome').notNull(),
    disposition: text('disposition').notNull(),
    reasonCode: text('reason_code').notNull(),
    createdAt,
  },
  (t) => [
    uniqueIndex('kinema_bridge_audit_logs_decision_uq').on(
      t.credentialId,
      t.requestId,
      t.requestSha256,
      t.authOutcome,
      t.sequenceOutcome,
      t.disposition,
      t.reasonCode,
    ),
    index('kinema_bridge_audit_logs_created_idx').on(t.createdAt),
    check('kinema_bridge_audit_logs_auth_ck', sql`${t.authOutcome} in ('not_attempted','accepted','rejected')`),
    check('kinema_bridge_audit_logs_sequence_ck', sql`${t.sequenceOutcome} in ('not_attempted','accepted','replayed','rejected')`),
    check('kinema_bridge_audit_logs_disposition_ck', sql`${t.disposition} in ('idle','pause','stop','upgrade_required','rejected')`),
    check('kinema_bridge_audit_logs_reason_ck', sql`length(${t.reasonCode}) between 1 and 80`),
    check('kinema_bridge_audit_logs_digest_ck', sql`${t.requestSha256} is null or ${t.requestSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);
