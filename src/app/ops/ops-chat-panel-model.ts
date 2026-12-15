import { cardLabelOf } from '@/domain/opschat/card-state';
import { type LinkedRunState } from '@/domain/opschat/linked-run-view';
import { type TranscriptCard } from './ops-chat-transcript';

/**
 * Ops Chat right panel, "This conversation" (owner request 2026-10-25). Derived ONLY from the cards already in the
 * transcript — whose linked-run views the client keeps live by polling — so the panel updates as jobs move, with no
 * extra reads. Pure; no IO.
 */

/** Kinds that start a Hub task/run. */
const JOB_KINDS = new Set(['dispatch_task', 'rerun_task']);
/** Kinds whose confirmation records an owner decision. */
const DECISION_KINDS = new Set(['answer_question', 'record_decision', 'record_batch', 'decide_approval', 'accept_decisions']);

export interface PanelJob {
  key: string;
  label: string;
  /**
   * `starting`: confirmed in THIS session, its run not linked yet (the linked-run refresh fills it in seconds).
   * `untracked`: loaded from history with no linked run — dispatched before run tracking existed (P4, 2026-10-20),
   * so its status is only on the task page. Hub prod 2026-10-25: those showed "Starting" for jobs finished days ago.
   */
  state: LinkedRunState | 'starting' | 'untracked';
  stateLabel: string;
  /** Task page, when the task and its workspace are known. */
  href: string | null;
  /** Deliverables the finished result does not mention (same check the chat uses). */
  notFound: string[];
}

export interface PanelItem {
  key: string;
  label: string;
  /** In-page anchor of the card (`#card-<proposalId>`), when it has one. */
  anchor: string | null;
}

export interface ConversationPanel {
  jobs: PanelJob[];
  /** Jobs whose answer is ready to read (reviewed or an unreviewed draft). */
  results: PanelJob[];
  needsYou: PanelItem[];
  decisions: PanelItem[];
}

export const STATE_LABEL: Record<PanelJob['state'], string> = {
  starting: 'Starting',
  untracked: 'Status not tracked — open the task',
  queued: 'Queued',
  running: 'Working',
  ready: 'Done',
  draft: 'Unreviewed draft',
  rejected: 'Rejected by reviewer',
  needs_approval: 'Needs your approval',
  failed: 'Failed',
  no_run: 'Not started',
};

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

const TRAILING_UPDATE_LINEAGE = /(?:\s*—\s*updated with your answers(?:\s*\(\d+\))?)+\s*$/i;

function jobLineageKey(projectKey: string | null, label: string, fallbackKey: string): string {
  const base = label.replace(TRAILING_UPDATE_LINEAGE, '').trim().toLowerCase();
  if (!base) return fallbackKey;
  return `${(projectKey ?? '').toLowerCase()}::${base}`;
}

function labelOf(card: TranscriptCard): string {
  const kind = str(card.proposal.kind) ?? 'action';
  return cardLabelOf(kind, card.proposal);
}

export function conversationPanel(messages: ReadonlyArray<{ id: string; cards?: readonly TranscriptCard[] }>): ConversationPanel {
  const rawJobs: Array<PanelJob & { lineageKey: string }> = [];
  const rawNeedsYou: Array<PanelItem & { dedupeKey: string }> = [];
  const decisions: PanelItem[] = [];

  for (const m of messages) {
    (m.cards ?? []).forEach((card, i) => {
      const kind = str(card.proposal.kind) ?? '';
      const key = card.proposalId ?? `${m.id}:${i}`;
      const anchor = card.proposalId ? `#card-${card.proposalId}` : null;

      if (card.state === 'pending' && card.proposalId) {
        const lbl = labelOf(card);
        const pKey = str(card.proposal.projectKey) ?? '';
        rawNeedsYou.push({ key, label: lbl, anchor, dedupeKey: `pending:${kind}:${pKey}:${lbl}` });
      }

      if (JOB_KINDS.has(kind) && (card.state === 'done' || card.linkedRun)) {
        const run = card.linkedRun;
        const state: PanelJob['state'] = run ? run.state : card.fromHistory ? 'untracked' : 'starting';
        const projectKey = str(card.proposal.projectKey);
        const executed = (card.executed ?? {}) as Record<string, unknown>;
        const taskId = run?.taskId ?? str(executed.taskId) ?? str(card.proposal.taskId);
        const jobLabel = str(card.proposal.title) ?? str(card.proposal.taskTitle) ?? labelOf(card);
        rawJobs.push({
          key,
          label: jobLabel,
          state,
          stateLabel: STATE_LABEL[state],
          href: projectKey && taskId ? `/p/${encodeURIComponent(projectKey)}/tasks/${encodeURIComponent(taskId)}` : null,
          notFound: run?.notFound ?? [],
          lineageKey: jobLineageKey(projectKey, jobLabel, key),
        });
        if (state === 'needs_approval') {
          const appLabel = `Approve: ${str(card.proposal.title) ?? labelOf(card)}`;
          rawNeedsYou.push({ key: `${key}:approval`, label: appLabel, anchor, dedupeKey: `approval:${projectKey ?? ''}:${taskId ?? key}` });
        }
      }

      if (DECISION_KINDS.has(kind) && card.state === 'done') decisions.push({ key, label: labelOf(card), anchor });
    });
  }

  // Deduplicate pending cards by keeping the newest matching proposal card in original order.
  const latestNeedsIdx = new Map<string, number>();
  rawNeedsYou.forEach((item, idx) => latestNeedsIdx.set(item.dedupeKey, idx));
  const needsYou: PanelItem[] = rawNeedsYou
    .filter((item, idx) => latestNeedsIdx.get(item.dedupeKey) === idx)
    .map(({ key, label, anchor }) => ({ key, label, anchor }));

  // Newest first, collapsing superseded "— updated with your answers" lineages to the latest revision.
  rawJobs.reverse();
  const seenLineages = new Set<string>();
  const jobs: PanelJob[] = [];
  for (const { lineageKey, ...job } of rawJobs) {
    if (seenLineages.has(lineageKey)) continue;
    seenLineages.add(lineageKey);
    jobs.push(job);
  }

  decisions.reverse();
  return { jobs, results: jobs.filter((j) => j.state === 'ready' || j.state === 'draft' || j.state === 'rejected'), needsYou, decisions };
}
