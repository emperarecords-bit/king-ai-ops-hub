import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import { KINEMA_BRIDGE_ID, KINEMA_WORKSPACE_KEY } from './bridge-contract';
import {
  parseKinemaInventoryChangeReport,
  type KinemaInventoryChangeReport,
} from './inventory-reporting';

export const KINEMA_HOST_PROTOCOL_VERSION = 1 as const;
export const KINEMA_HOST_MAX_REQUEST_BYTES = 64 * 1024;
export const KINEMA_HOST_MAX_RESPONSE_BYTES = 32 * 1024;
export const KINEMA_HOST_MAX_AUDIT_EVENTS = 32;
export const KINEMA_HOST_MIN_POLL_MS = 5_000;
export const KINEMA_HOST_MAX_POLL_MS = 5 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_SALT_BYTES = 16;

export const KINEMA_HOST_CAPABILITIES_OFF = {
  indexSources: false,
  observeCompletedJobs: false,
  ingestRenderEvidence: false,
  stageHandoffs: false,
  launchProcesses: false,
  launchBlender: false,
} as const;

export type KinemaHostRequestKind = 'poll' | 'audit_batch' | 'inventory_report';
export type KinemaHostDisposition = 'idle' | 'pause' | 'stop' | 'upgrade_required';
export type KinemaHostAuditEventType =
  | 'host.started'
  | 'host.stopped'
  | 'host.paused'
  | 'transport.poll'
  | 'transport.report'
  | 'transport.error'
  | 'update.checked'
  | 'update.applied'
  | 'rollback.started'
  | 'rollback.completed';

export interface KinemaHostCapabilitiesOff {
  readonly indexSources: false;
  readonly observeCompletedJobs: false;
  readonly ingestRenderEvidence: false;
  readonly stageHandoffs: false;
  readonly launchProcesses: false;
  readonly launchBlender: false;
}

export interface KinemaHostPollPayload {
  readonly hostVersion: string;
  readonly supportedProtocolVersions: readonly [typeof KINEMA_HOST_PROTOCOL_VERSION];
  readonly installedContractSha256: string;
  readonly lastHubReceiptId: string | null;
  readonly capabilities: KinemaHostCapabilitiesOff;
}

export interface KinemaHostAuditEvent {
  readonly auditSequence: number;
  readonly eventId: string;
  readonly occurredAt: string;
  readonly eventType: KinemaHostAuditEventType;
  readonly subjectSha256: string;
  readonly previousEntrySha256: string | null;
  readonly entrySha256: string;
}

export interface KinemaHostAuditBatchPayload {
  readonly hostVersion: string;
  readonly supportedProtocolVersions: readonly [typeof KINEMA_HOST_PROTOCOL_VERSION];
  readonly events: readonly KinemaHostAuditEvent[];
}

export interface KinemaHostInventoryReportPayload {
  readonly hostVersion: string;
  readonly supportedProtocolVersions: readonly [typeof KINEMA_HOST_PROTOCOL_VERSION];
  readonly report: KinemaInventoryChangeReport;
}

export interface KinemaHostEnvelopeBase {
  readonly protocolVersion: typeof KINEMA_HOST_PROTOCOL_VERSION;
  readonly bridgeId: typeof KINEMA_BRIDGE_ID;
  readonly workspaceKey: typeof KINEMA_WORKSPACE_KEY;
  readonly credentialId: string;
  readonly hostInstanceId: string;
  readonly sequence: number;
  readonly requestId: string;
  readonly sentAt: string;
}

export type KinemaHostEnvelope =
  | (KinemaHostEnvelopeBase & { readonly kind: 'poll'; readonly payload: KinemaHostPollPayload })
  | (KinemaHostEnvelopeBase & { readonly kind: 'audit_batch'; readonly payload: KinemaHostAuditBatchPayload })
  | (KinemaHostEnvelopeBase & { readonly kind: 'inventory_report'; readonly payload: KinemaHostInventoryReportPayload });

export interface KinemaHubResponse {
  readonly protocolVersion: typeof KINEMA_HOST_PROTOCOL_VERSION;
  readonly bridgeId: typeof KINEMA_BRIDGE_ID;
  readonly workspaceKey: typeof KINEMA_WORKSPACE_KEY;
  readonly requestId: string;
  readonly receiptId: string;
  readonly acceptedSequence: number;
  readonly receivedAt: string;
  readonly disposition: KinemaHostDisposition;
  readonly reasonCode: string;
  readonly controlVersion: number;
  readonly minimumHostVersion: string;
  readonly maximumHostVersion: string;
  readonly pollAfterMs: number;
  readonly capabilities: KinemaHostCapabilitiesOff;
  readonly jobs: readonly [];
  readonly receiptSha256: string;
}

export type KinemaParseDecision<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: 'malformed' | 'oversized'; readonly message: string };

export interface ParsedKinemaCredential {
  readonly credentialId: string;
  readonly secret: string;
}

export function parseKinemaCredentialHeader(header: string | null | undefined): ParsedKinemaCredential | null {
  if (typeof header !== 'string') return null;
  const match = /^Kinema[ \t]+([^\s]+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1]!;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.') || dot === token.length - 1) return null;
  const credentialId = token.slice(0, dot);
  const secret = token.slice(dot + 1);
  if (!UUID.test(credentialId) || !BASE64URL_32_BYTES.test(secret)) return null;
  return { credentialId, secret };
}

export function isKinemaCredentialAttempt(header: string | null | undefined): boolean {
  return typeof header === 'string' && /^Kinema(?=$|[ \t])/i.test(header.trim());
}

export function hashKinemaCredentialSecret(secret: string, saltHex?: string): { readonly hashHex: string; readonly saltHex: string } {
  if (!BASE64URL_32_BYTES.test(secret)) throw new Error('KINEMA credential secret must encode exactly 32 bytes');
  const salt = saltHex ?? randomBytes(SCRYPT_SALT_BYTES).toString('hex');
  if (!/^[0-9a-f]{32}$/.test(salt)) throw new Error('KINEMA credential salt must be 16 lowercase-hex bytes');
  return {
    hashHex: scryptSync(secret, Buffer.from(salt, 'hex'), SCRYPT_KEY_LENGTH).toString('hex'),
    saltHex: salt,
  };
}

export function verifyKinemaCredentialSecret(secret: string, saltHex: string, expectedHashHex: string): boolean {
  if (!BASE64URL_32_BYTES.test(secret) || !/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{128}$/.test(expectedHashHex)) {
    return false;
  }
  const expected = Buffer.from(expectedHashHex, 'hex');
  const actual = scryptSync(secret, Buffer.from(saltHex, 'hex'), SCRYPT_KEY_LENGTH);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function parseKinemaHostRequest(raw: Uint8Array): KinemaParseDecision<KinemaHostEnvelope> {
  if (raw.byteLength > KINEMA_HOST_MAX_REQUEST_BYTES) {
    return { ok: false, code: 'oversized', message: `request exceeds ${KINEMA_HOST_MAX_REQUEST_BYTES} bytes` };
  }
  const decoded = decodeJson(raw);
  if (!decoded.ok) return decoded;
  const parsed = parseEnvelope(decoded.value.value);
  if (!parsed.ok) return parsed;
  if (decoded.value.source !== canonicalJson(parsed.value)) return malformed('request must use canonical JSON');
  return parsed;
}

export function parseKinemaHubResponse(raw: Uint8Array): KinemaParseDecision<KinemaHubResponse> {
  if (raw.byteLength > KINEMA_HOST_MAX_RESPONSE_BYTES) {
    return { ok: false, code: 'oversized', message: `response exceeds ${KINEMA_HOST_MAX_RESPONSE_BYTES} bytes` };
  }
  const decoded = decodeJson(raw);
  if (!decoded.ok) return decoded;
  const value = decoded.value.value;
  if (!isPlainObject(value) || !hasExactKeys(value, [
    'protocolVersion', 'bridgeId', 'workspaceKey', 'requestId', 'receiptId', 'acceptedSequence',
    'receivedAt', 'disposition', 'reasonCode', 'controlVersion', 'minimumHostVersion',
    'maximumHostVersion', 'pollAfterMs', 'capabilities', 'jobs', 'receiptSha256',
  ])) return malformed('response contains missing or unknown fields');
  if (
    value.protocolVersion !== KINEMA_HOST_PROTOCOL_VERSION ||
    value.bridgeId !== KINEMA_BRIDGE_ID ||
    value.workspaceKey !== KINEMA_WORKSPACE_KEY ||
    !isUuid(value.requestId) ||
    !isUuid(value.receiptId) ||
    !isPositiveSafeInteger(value.acceptedSequence) ||
    !isCanonicalTimestamp(value.receivedAt) ||
    !isDisposition(value.disposition) ||
    typeof value.reasonCode !== 'string' || value.reasonCode.length < 1 || value.reasonCode.length > 80 ||
    !isPositiveSafeInteger(value.controlVersion) ||
    !isSemver(value.minimumHostVersion) ||
    !isSemver(value.maximumHostVersion) ||
    !isPollDelay(value.pollAfterMs) ||
    !isCapabilitiesOff(value.capabilities) ||
    !Array.isArray(value.jobs) || value.jobs.length !== 0 ||
    !isSha256(value.receiptSha256)
  ) return malformed('response field is invalid');
  const response: KinemaHubResponse = {
    protocolVersion: KINEMA_HOST_PROTOCOL_VERSION,
    bridgeId: KINEMA_BRIDGE_ID,
    workspaceKey: KINEMA_WORKSPACE_KEY,
    requestId: value.requestId,
    receiptId: value.receiptId,
    acceptedSequence: value.acceptedSequence,
    receivedAt: value.receivedAt,
    disposition: value.disposition,
    reasonCode: value.reasonCode,
    controlVersion: value.controlVersion,
    minimumHostVersion: value.minimumHostVersion,
    maximumHostVersion: value.maximumHostVersion,
    pollAfterMs: value.pollAfterMs,
    capabilities: KINEMA_HOST_CAPABILITIES_OFF,
    jobs: [],
    receiptSha256: value.receiptSha256,
  };
  if (decoded.value.source !== canonicalJson(response)) return malformed('response must use canonical JSON');
  if (kinemaHubReceiptHash(response) !== response.receiptSha256) return malformed('response receipt hash is invalid');
  return { ok: true, value: response };
}

export function kinemaHostEnvelopeDigest(envelope: KinemaHostEnvelope): string {
  return sha256(canonicalJson(envelope));
}

export function kinemaHostAuditEntryHash(event: Omit<KinemaHostAuditEvent, 'entrySha256'> | KinemaHostAuditEvent): string {
  const { entrySha256: _ignored, ...unsigned } = event as KinemaHostAuditEvent;
  return sha256(canonicalJson(unsigned));
}

export function kinemaHubReceiptHash(response: Omit<KinemaHubResponse, 'receiptSha256'> | KinemaHubResponse): string {
  const { receiptSha256: _ignored, ...receipt } = response as KinemaHubResponse;
  return sha256(canonicalJson(receipt));
}

export function serializeKinemaMessage(value: KinemaHostEnvelope | KinemaHubResponse): Uint8Array {
  return Buffer.from(canonicalJson(value), 'utf8');
}

export function compareKinemaVersions(left: string, right: string): number {
  const a = SEMVER.exec(left);
  const b = SEMVER.exec(right);
  if (!a || !b) throw new Error('KINEMA versions must be semantic versions');
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  if (a[4] === b[4]) return 0;
  if (a[4] === undefined) return 1;
  if (b[4] === undefined) return -1;
  return a[4].localeCompare(b[4], 'en-US');
}

function parseEnvelope(value: unknown): KinemaParseDecision<KinemaHostEnvelope> {
  if (!isPlainObject(value) || !hasExactKeys(value, [
    'protocolVersion', 'bridgeId', 'workspaceKey', 'credentialId', 'hostInstanceId', 'sequence',
    'requestId', 'sentAt', 'kind', 'payload',
  ])) return malformed('request contains missing or unknown fields');
  if (
    value.protocolVersion !== KINEMA_HOST_PROTOCOL_VERSION ||
    value.bridgeId !== KINEMA_BRIDGE_ID ||
    value.workspaceKey !== KINEMA_WORKSPACE_KEY ||
    !isUuid(value.credentialId) ||
    !isUuid(value.hostInstanceId) ||
    !isPositiveSafeInteger(value.sequence) ||
    !isUuid(value.requestId) ||
    !isCanonicalTimestamp(value.sentAt)
  ) return malformed('request envelope field is invalid');
  if (value.kind === 'poll') {
    const payload = parsePollPayload(value.payload);
    if (!payload.ok) return payload;
    return { ok: true, value: { ...canonicalEnvelopeBase(value), kind: 'poll', payload: payload.value } };
  }
  if (value.kind === 'audit_batch') {
    const payload = parseAuditPayload(value.payload);
    if (!payload.ok) return payload;
    return { ok: true, value: { ...canonicalEnvelopeBase(value), kind: 'audit_batch', payload: payload.value } };
  }
  if (value.kind === 'inventory_report') {
    const payload = parseInventoryReportPayload(value.payload);
    if (!payload.ok) return payload;
    return { ok: true, value: { ...canonicalEnvelopeBase(value), kind: 'inventory_report', payload: payload.value } };
  }
  return malformed('request kind is invalid');
}

function parsePollPayload(value: unknown): KinemaParseDecision<KinemaHostPollPayload> {
  if (!isPlainObject(value) || !hasExactKeys(value, [
    'hostVersion', 'supportedProtocolVersions', 'installedContractSha256', 'lastHubReceiptId', 'capabilities',
  ])) return malformed('poll payload contains missing or unknown fields');
  if (
    !isSemver(value.hostVersion) ||
    !isOnlyProtocolV1(value.supportedProtocolVersions) ||
    !isSha256(value.installedContractSha256) ||
    !(value.lastHubReceiptId === null || isUuid(value.lastHubReceiptId)) ||
    !isCapabilitiesOff(value.capabilities)
  ) return malformed('poll payload field is invalid');
  return {
    ok: true,
    value: {
      hostVersion: value.hostVersion,
      supportedProtocolVersions: [KINEMA_HOST_PROTOCOL_VERSION],
      installedContractSha256: value.installedContractSha256,
      lastHubReceiptId: value.lastHubReceiptId,
      capabilities: KINEMA_HOST_CAPABILITIES_OFF,
    },
  };
}

function parseAuditPayload(value: unknown): KinemaParseDecision<KinemaHostAuditBatchPayload> {
  if (!isPlainObject(value) || !hasExactKeys(value, ['hostVersion', 'supportedProtocolVersions', 'events'])) {
    return malformed('audit payload contains missing or unknown fields');
  }
  if (!isSemver(value.hostVersion) || !isOnlyProtocolV1(value.supportedProtocolVersions) || !Array.isArray(value.events)) {
    return malformed('audit payload field is invalid');
  }
  if (value.events.length < 1 || value.events.length > KINEMA_HOST_MAX_AUDIT_EVENTS) {
    return malformed(`audit payload must contain 1-${KINEMA_HOST_MAX_AUDIT_EVENTS} events`);
  }
  const events: KinemaHostAuditEvent[] = [];
  for (const candidate of value.events) {
    const event = parseAuditEvent(candidate);
    if (!event.ok) return event;
    const previous = events.at(-1);
    if (previous && (event.value.auditSequence !== previous.auditSequence + 1 || event.value.previousEntrySha256 !== previous.entrySha256)) {
      return malformed('audit events must be contiguous and hash chained');
    }
    events.push(event.value);
  }
  return { ok: true, value: { hostVersion: value.hostVersion, supportedProtocolVersions: [1], events } };
}

function parseInventoryReportPayload(value: unknown): KinemaParseDecision<KinemaHostInventoryReportPayload> {
  if (!isPlainObject(value) || !hasExactKeys(value, ['hostVersion', 'supportedProtocolVersions', 'report'])) {
    return malformed('inventory report payload contains missing or unknown fields');
  }
  if (!isSemver(value.hostVersion) || !isOnlyProtocolV1(value.supportedProtocolVersions)) {
    return malformed('inventory report payload field is invalid');
  }
  const report = parseKinemaInventoryChangeReport(Buffer.from(canonicalJson(value.report), 'utf8'));
  if (!report.ok) return malformed(`inventory report is ${report.code}`);
  return {
    ok: true,
    value: {
      hostVersion: value.hostVersion,
      supportedProtocolVersions: [KINEMA_HOST_PROTOCOL_VERSION],
      report: report.value,
    },
  };
}

function parseAuditEvent(value: unknown): KinemaParseDecision<KinemaHostAuditEvent> {
  if (!isPlainObject(value) || !hasExactKeys(value, [
    'auditSequence', 'eventId', 'occurredAt', 'eventType', 'subjectSha256', 'previousEntrySha256', 'entrySha256',
  ])) return malformed('audit event contains missing or unknown fields');
  if (
    !isPositiveSafeInteger(value.auditSequence) ||
    !isUuid(value.eventId) ||
    !isCanonicalTimestamp(value.occurredAt) ||
    !isAuditEventType(value.eventType) ||
    !isSha256(value.subjectSha256) ||
    !(value.previousEntrySha256 === null || isSha256(value.previousEntrySha256)) ||
    !isSha256(value.entrySha256)
  ) return malformed('audit event field is invalid');
  const event: KinemaHostAuditEvent = {
    auditSequence: value.auditSequence,
    eventId: value.eventId,
    occurredAt: value.occurredAt,
    eventType: value.eventType,
    subjectSha256: value.subjectSha256,
    previousEntrySha256: value.previousEntrySha256,
    entrySha256: value.entrySha256,
  };
  if (kinemaHostAuditEntryHash(event) !== event.entrySha256) return malformed('audit event hash is invalid');
  return { ok: true, value: event };
}

function decodeJson(raw: Uint8Array): KinemaParseDecision<{ readonly value: unknown; readonly source: string }> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return malformed('body must be valid UTF-8');
  }
  try {
    return { ok: true, value: { value: JSON.parse(text) as unknown, source: text } };
  } catch {
    return malformed('body must be valid JSON');
  }
}

function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function canonicalEnvelopeBase(value: Record<string, unknown>): KinemaHostEnvelopeBase {
  return {
    protocolVersion: KINEMA_HOST_PROTOCOL_VERSION,
    bridgeId: KINEMA_BRIDGE_ID,
    workspaceKey: KINEMA_WORKSPACE_KEY,
    credentialId: value.credentialId as string,
    hostInstanceId: value.hostInstanceId as string,
    sequence: value.sequence as number,
    requestId: value.requestId as string,
    sentAt: value.sentAt as string,
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function malformed<T>(message: string): KinemaParseDecision<T> {
  return { ok: false, code: 'malformed', message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}

function isSemver(value: unknown): value is string {
  return typeof value === 'string' && SEMVER.test(value);
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString() === value;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isOnlyProtocolV1(value: unknown): value is readonly [1] {
  return Array.isArray(value) && value.length === 1 && value[0] === KINEMA_HOST_PROTOCOL_VERSION;
}

function isPollDelay(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= KINEMA_HOST_MIN_POLL_MS && value <= KINEMA_HOST_MAX_POLL_MS;
}

function isCapabilitiesOff(value: unknown): value is KinemaHostCapabilitiesOff {
  return isPlainObject(value) && hasExactKeys(value, Object.keys(KINEMA_HOST_CAPABILITIES_OFF)) &&
    Object.entries(KINEMA_HOST_CAPABILITIES_OFF).every(([key, expected]) => value[key] === expected);
}

function isDisposition(value: unknown): value is KinemaHostDisposition {
  return value === 'idle' || value === 'pause' || value === 'stop' || value === 'upgrade_required';
}

function isAuditEventType(value: unknown): value is KinemaHostAuditEventType {
  return value === 'host.started' || value === 'host.stopped' || value === 'host.paused' ||
    value === 'transport.poll' || value === 'transport.report' || value === 'transport.error' ||
    value === 'update.checked' || value === 'update.applied' || value === 'rollback.started' ||
    value === 'rollback.completed';
}
