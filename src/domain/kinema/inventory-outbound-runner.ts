import {
  buildKinemaInventoryChangeReport,
  createKinemaInventorySnapshot,
  type KinemaInventoryChangeReport,
  type KinemaInventorySnapshot,
} from './inventory-reporting';
import type { KinemaDiscoveryEvidence } from './read-only-adapter';
import type {
  KinemaHostExchangeResult,
  KinemaHostStateStore,
  KinemaOutboundHostClient,
} from './outbound-host-client';

export type KinemaGate4BResult = 'reported' | 'paused' | 'stopped' | 'blocked';
export type KinemaGate4BReceiptStatus = 'validated' | 'not_received' | 'rejected';

export const KINEMA_GATE4B_MAX_SUMMARY_DURATION_MS = 10 * 60_000;

export interface KinemaGate4BSummary {
  readonly schemaVersion: 1;
  readonly gate: 'kinema-gate-4b-outbound-report-v1';
  readonly result: KinemaGate4BResult;
  readonly reason: string;
  readonly durationMs: number;
  readonly controlSequence: number;
  readonly reportingSequence: number | null;
  readonly previousInventorySha256: string | null;
  readonly currentInventorySha256: string | null;
  readonly reportSha256: string | null;
  readonly added: number;
  readonly modified: number;
  readonly removed: number;
  readonly unchanged: number;
  readonly receiptValidated: boolean;
  readonly receiptStatus: KinemaGate4BReceiptStatus;
  readonly replayedPendingEnvelope: boolean;
  readonly requestsAttempted: number;
  readonly writesAttempted: 0;
  readonly backgroundLoopsStarted: 0;
  readonly rawContentLogged: false;
  readonly secretsLogged: false;
}

export async function runKinemaInventoryOutboundOnce(input: {
  readonly confirmed: boolean;
  readonly previous: KinemaInventorySnapshot | null;
  readonly collectEvidence: () => Promise<readonly KinemaDiscoveryEvidence[]>;
  readonly client: KinemaOutboundHostClient;
  readonly state: KinemaHostStateStore;
  readonly recoverPendingOnce?: boolean;
  readonly nowMs?: () => number;
}): Promise<KinemaGate4BSummary> {
  if (!input.confirmed) throw new Error('explicit Gate 4B outbound-report confirmation is required');
  const nowMs = input.nowMs ?? Date.now;
  const startedAt = nowMs();

  let requestsAttempted = 1;
  const control = await input.client.poll();
  const controlState = await input.state.load();
  if (control.outcome !== 'accepted') {
    return controlOnlySummary(control, controlState.lastAcceptedSequence, requestsAttempted, boundedDuration(startedAt, nowMs()));
  }

  const evidence = await input.collectEvidence();
  const snapshot = createKinemaInventorySnapshot(evidence);
  const report = buildKinemaInventoryChangeReport(input.previous, snapshot);
  let reporting = await input.client.reportInventory(report);
  requestsAttempted += 1;
  let replayedPendingEnvelope = false;

  if (reporting.outcome === 'retry' && input.recoverPendingOnce === true) {
    replayedPendingEnvelope = true;
    reporting = await input.client.reportInventory(report);
    requestsAttempted += 1;
  }

  return reportingSummary({
    exchange: reporting,
    report,
    stateSequence: (await input.state.load()).lastAcceptedSequence,
    controlSequence: controlState.lastAcceptedSequence,
    replayedPendingEnvelope,
    requestsAttempted,
    durationMs: boundedDuration(startedAt, nowMs()),
  });
}

function controlOnlySummary(
  exchange: KinemaHostExchangeResult,
  sequence: number,
  requestsAttempted: number,
  durationMs: number,
): KinemaGate4BSummary {
  const result: KinemaGate4BResult = exchange.outcome === 'paused'
    ? 'paused'
    : exchange.outcome === 'stopped'
      ? 'stopped'
      : 'blocked';
  return baseSummary({
    result,
    reason: exchange.reason,
    durationMs,
    controlSequence: sequence,
    reportingSequence: null,
    previousInventorySha256: null,
    currentInventorySha256: null,
    reportSha256: null,
    added: 0,
    modified: 0,
    removed: 0,
    unchanged: 0,
    receiptValidated: hasValidatedReceipt(exchange),
    receiptStatus: receiptStatus(exchange),
    replayedPendingEnvelope: false,
    requestsAttempted,
  });
}

function reportingSummary(input: {
  readonly exchange: KinemaHostExchangeResult;
  readonly report: KinemaInventoryChangeReport;
  readonly stateSequence: number;
  readonly controlSequence: number;
  readonly replayedPendingEnvelope: boolean;
  readonly requestsAttempted: number;
  readonly durationMs: number;
}): KinemaGate4BSummary {
  const result: KinemaGate4BResult = input.exchange.outcome === 'accepted'
    ? 'reported'
    : input.exchange.outcome === 'paused'
      ? 'paused'
      : input.exchange.outcome === 'stopped'
        ? 'stopped'
        : 'blocked';
  return baseSummary({
    result,
    reason: input.exchange.reason,
    durationMs: input.durationMs,
    controlSequence: input.controlSequence,
    reportingSequence: input.stateSequence,
    previousInventorySha256: input.report.previousInventorySha256,
    currentInventorySha256: input.report.currentInventorySha256,
    reportSha256: input.report.reportSha256,
    added: input.report.added.count,
    modified: input.report.modified.count,
    removed: input.report.removed.count,
    unchanged: input.report.unchanged.count,
    receiptValidated: hasValidatedReceipt(input.exchange),
    receiptStatus: receiptStatus(input.exchange),
    replayedPendingEnvelope: input.replayedPendingEnvelope,
    requestsAttempted: input.requestsAttempted,
  });
}

function baseSummary(input: Omit<KinemaGate4BSummary,
  'schemaVersion' | 'gate' | 'writesAttempted' | 'backgroundLoopsStarted' | 'rawContentLogged' | 'secretsLogged'
>): KinemaGate4BSummary {
  return {
    schemaVersion: 1,
    gate: 'kinema-gate-4b-outbound-report-v1',
    ...input,
    writesAttempted: 0,
    backgroundLoopsStarted: 0,
    rawContentLogged: false,
    secretsLogged: false,
  };
}

function hasValidatedReceipt(exchange: KinemaHostExchangeResult): boolean {
  return exchange.outcome === 'accepted' || exchange.outcome === 'paused' || exchange.outcome === 'stopped' || exchange.outcome === 'upgrade_required';
}

function receiptStatus(exchange: KinemaHostExchangeResult): KinemaGate4BReceiptStatus {
  if (hasValidatedReceipt(exchange)) return 'validated';
  if (exchange.outcome === 'retry' || exchange.outcome === 'disabled') return 'not_received';
  return 'rejected';
}

function boundedDuration(startedAt: number, finishedAt: number): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt)) return 0;
  return Math.max(0, Math.min(Math.floor(finishedAt - startedAt), KINEMA_GATE4B_MAX_SUMMARY_DURATION_MS));
}
