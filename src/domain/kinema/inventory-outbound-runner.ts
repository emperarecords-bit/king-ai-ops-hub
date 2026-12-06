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

export interface KinemaGate4BSummary {
  readonly schemaVersion: 1;
  readonly gate: 'kinema-gate-4b-outbound-report-v1';
  readonly result: KinemaGate4BResult;
  readonly reason: string;
  readonly controlSequence: number;
  readonly reportingSequence: number | null;
  readonly previousInventorySha256: string | null;
  readonly currentInventorySha256: string | null;
  readonly reportSha256: string | null;
  readonly replayedPendingEnvelope: boolean;
  readonly requestsAttempted: number;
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
}): Promise<KinemaGate4BSummary> {
  if (!input.confirmed) throw new Error('explicit Gate 4B outbound-report confirmation is required');

  let requestsAttempted = 1;
  const control = await input.client.poll();
  const controlState = await input.state.load();
  if (control.outcome !== 'accepted') {
    return controlOnlySummary(control, controlState.lastAcceptedSequence, requestsAttempted);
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
  });
}

function controlOnlySummary(
  exchange: KinemaHostExchangeResult,
  sequence: number,
  requestsAttempted: number,
): KinemaGate4BSummary {
  const result: KinemaGate4BResult = exchange.outcome === 'paused'
    ? 'paused'
    : exchange.outcome === 'stopped'
      ? 'stopped'
      : 'blocked';
  return baseSummary({
    result,
    reason: exchange.reason,
    controlSequence: sequence,
    reportingSequence: null,
    previousInventorySha256: null,
    currentInventorySha256: null,
    reportSha256: null,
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
    controlSequence: input.controlSequence,
    reportingSequence: input.stateSequence,
    previousInventorySha256: input.report.previousInventorySha256,
    currentInventorySha256: input.report.currentInventorySha256,
    reportSha256: input.report.reportSha256,
    replayedPendingEnvelope: input.replayedPendingEnvelope,
    requestsAttempted: input.requestsAttempted,
  });
}

function baseSummary(input: Omit<KinemaGate4BSummary,
  'schemaVersion' | 'gate' | 'backgroundLoopsStarted' | 'rawContentLogged' | 'secretsLogged'
>): KinemaGate4BSummary {
  return {
    schemaVersion: 1,
    gate: 'kinema-gate-4b-outbound-report-v1',
    ...input,
    backgroundLoopsStarted: 0,
    rawContentLogged: false,
    secretsLogged: false,
  };
}
