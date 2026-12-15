'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { consumeOpsChatStream } from './ops-chat-stream';
import { primeSpeech, speak, stopSpeaking, useSpeechInput } from '@/lib/use-speech';
import { useWakeLock } from '@/lib/use-wake-lock';
import { appendDictation, keepListeningAfterReply, spokenReply, TALK_SILENCE_MS } from './ops-chat-voice';
import {
  OPS_CHAT_CLIENT_TIMEOUT_MS,
  OPS_CHAT_EARLIER_TURN_PENDING_MESSAGE,
  OPS_CHAT_TIMEOUT_MESSAGE,
  OPS_CHAT_MAX_MESSAGE_CHARS,
  OPS_CHAT_MESSAGE_COUNTER_FROM,
} from '@/domain/opschat/limits';
import type { ApprovalContentView } from '@/domain/opschat/approval-content';
import type { LinkedRunView } from '@/domain/opschat/linked-run-view';
import type { CompletionEntry, CompletionLabel } from '@/domain/opschat/conversation-continuity';
import { completionReplyLead, isReportedAsCompletion } from '@/domain/opschat/conversation-continuity';
import { ExcerptMarkdown } from './excerpt-markdown';
import { suggestedCount, type PricedLine } from '@/domain/opschat/price-sources';
import { createDeadlineWatchdog } from './ops-chat-watchdog';
import { OpsChatSidebar } from './ops-chat-sidebar';
import { startsCollapsed, stepsLine, type ReplyStep } from './ops-chat-fold';
import { type SidebarConversation } from './ops-chat-sidebar-model';
import { OpsChatContextPanel, type PanelUsage } from './ops-chat-context-panel';
import { conversationPanel } from './ops-chat-panel-model';
import { ATTACHMENT_ACCEPT, ATTACHMENT_LIMITS } from '@/domain/opschat/attachment-limits';
import {
  ComposerAttachmentChips,
  precheckFile,
  SentAttachmentChips,
  uploadAttachment,
  type ComposerFile,
} from './ops-chat-attachments';
import {
  applyLiveRunUpdate,
  applySavedMapping,
  attachmentOnlyContent,
  buildTranscript,
  cardIdFromHash,
  confirmOutcome,
  isActionable,
  isBuildSkewed,
  needsRunPolling,
  pendingOutsideWindow,
  pendingTurnOf,
  RELOAD_TO_SEE_STATE,
  type PendingTurn,
  type PersistedMessage,
  type TranscriptCard,
  type TranscriptMsg,
} from './ops-chat-transcript';

/** How often a visible tab checks whether the server now runs a newer build. */
const BUILD_CHECK_MS = 5 * 60_000;

/** P5c-3: how often an open conversation re-reads the runs it started (only while visible + something can change). */
const RUN_POLL_MS = 15_000;
const RUN_POLL_MAX_MS = 120_000;

const COMPLETION_TONE: Record<CompletionLabel, string> = {
  FINAL: 'text-[var(--success,#6bbf73)]',
  'UNREVIEWED DRAFT': 'text-[var(--warning,#d9a441)]',
  REJECTED: 'text-[var(--danger,#c37474)]',
  'APPROVAL NEEDED': 'text-[var(--warning,#d9a441)]',
  FAILED: 'text-[var(--danger,#c37474)]',
};

/** P5c-3: a finished run reported back into the conversation that started it (server record — not a model reply). */
function CompletionRow({ e }: { e: CompletionEntry }) {
  return (
    <div data-testid="completion-entry" className="flex justify-start">
      <div className="max-w-[85%] rounded-2xl rounded-bl-sm border border-[var(--accent)] bg-[var(--surface)] px-3.5 py-2.5 text-sm leading-relaxed shadow-sm">
        <div className="mb-1 text-xs opacity-50">
          Ops Chat · work finished · <span className={COMPLETION_TONE[e.resultLabel]}>{e.resultLabel}</span>
        </div>
        <p>{completionReplyLead(e)}</p>
        {e.excerpt ? (
          // Untrusted AI output, bounded server-side: rendered by a minimal escaping renderer (no HTML, no links).
          <div data-testid="completion-excerpt" className="mt-2 rounded-md border border-[var(--border)] px-3 py-2">
            <p className="mb-1 text-[11px] uppercase tracking-wide text-[var(--muted)]">From the run · {e.resultLabel}</p>
            <ExcerptMarkdown text={e.excerpt} />
            {e.excerptTruncated ? <p className="mt-1 text-[11px] text-[var(--muted)]">… continues — open the full result, or ask “what did it come back with?”</p> : null}
          </div>
        ) : null}
        {e.taskPath ? (
          <a href={e.taskPath} className="mt-1 inline-block text-xs text-[var(--accent)] underline underline-offset-2">
            Open the full result
          </a>
        ) : null}
      </div>
    </div>
  );
}

/** Suggested quote prices (owner-approved 2026-10-23): every line Ops Chat priced is marked before Confirm. */
function PriceSourcesBlock({ pricing }: { pricing: PricedLine[] }) {
  const n = suggestedCount(pricing);
  return (
    <div data-testid="price-sources" className="mt-1 rounded border border-[var(--warning,#d9a441)] px-2 py-1.5 text-xs">
      <p className="font-semibold text-[var(--warning,#d9a441)]">
        {n} suggested price{n === 1 ? '' : 's'} — check before confirming
      </p>
      <ul className="mt-1 space-y-0.5">
        {pricing.map((l, i) => (
          <li key={i}>
            <span className={l.source === 'owner' ? 'text-[var(--muted)]' : 'font-semibold'}>
              {l.source === 'owner' ? 'Yours' : l.source === 'estimate' ? 'Estimate' : 'Researched'}
            </span>
            {' · '}
            {l.description}
            {l.note ? <span className="text-[var(--muted)]"> ({l.note})</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** P5a: tone for a linked run's outcome line. */
function linkedRunTone(v: LinkedRunView): string {
  if (v.state === 'ready') return 'text-[var(--success,#6bbf73)]';
  if (v.state === 'failed') return 'text-[var(--danger,#c37474)]';
  if (v.state === 'draft' || v.state === 'needs_approval') return 'text-[var(--warning,#d9a441)]';
  return 'text-[var(--muted)]';
}

/** What the run a confirmed dispatch / re-run card started actually did — server-derived, never inferred. */
function LinkedRunLine({ view, projectKey }: { view: LinkedRunView; projectKey: string | null }) {
  if (isReportedAsCompletion(view)) {
    // The completion reply in the conversation says what happened (with the label + excerpt); say it once.
    return (
      <p data-testid="linked-run" className={`mt-1 text-xs ${linkedRunTone(view)}`}>
        Finished — see the Ops Chat reply below for what came back.
      </p>
    );
  }
  return (
    <div data-testid="linked-run" className="mt-1 flex flex-col gap-0.5 text-xs">
      <p className={linkedRunTone(view)}>{view.text}</p>
      {projectKey ? (
        <a href={`/p/${encodeURIComponent(projectKey)}/tasks/${encodeURIComponent(view.taskId)}`} className="self-start text-[var(--accent)] underline underline-offset-2">
          Open the task{view.runId ? ' and its result' : ''}
        </a>
      ) : null}
    </div>
  );
}

type Proposal =
  | { kind: 'answer_question'; questionId: string; projectKey: string; workspaceName: string; question: string; answer: string }
  | {
      kind: 'decide_approval';
      approvalId: string;
      projectKey: string;
      workspaceName: string;
      summary: string;
      decision: 'approved' | 'rejected';
      note: string;
      /** Server-rendered from the stored approval payload; absent on cards saved before it existed. */
      content?: ApprovalContentView;
    }
  | {
      kind: 'dispatch_task';
      projectKey: string;
      workspaceName: string;
      title: string;
      instructions: string;
      agentId: string;
      agentName: string;
      reviewerAgentId?: string | null;
      reviewerName?: string | null;
      /** P5c-2: an "update this job" card — the task it updates and how many owner decisions it applies. */
      updateOf?: { taskId: string; taskTitle: string; runId: string; decisions: number };
    }
  | {
      /** Item #3 — work recorded but NOT started: same fields as a dispatch card, minus the update basis. */
      kind: 'park_task';
      projectKey: string;
      workspaceName: string;
      title: string;
      instructions: string;
      agentId: string;
      agentName: string;
      reviewerAgentId?: string | null;
      reviewerName?: string | null;
    }
  | { kind: 'rerun_task'; projectKey: string; workspaceName: string; taskId: string; taskTitle: string }
  | { kind: 'record_decision'; projectKey: string; workspaceName: string; taskId: string | null; taskTitle: string | null; title: string; statement: string }
  | {
      kind: 'accept_decisions';
      projectKey: string;
      workspaceName: string;
      decisions: Array<{ decisionId: string; title: string; summary: string; taskId: string; taskTitle: string }>;
    }
  | { kind: 'share_repo_files'; projectKey: string; workspaceName: string; repoFullName: string; ref: string; paths: string[]; reason: string | null }
  | {
      kind: 'record_batch';
      projectKey: string;
      workspaceName: string;
      taskId: string | null;
      taskTitle: string | null;
      answers: Array<{ questionId: string; question: string; answer: string }>;
      decisions: Array<{ title: string; statement: string }>;
    }
  | {
      kind: 'github_pr';
      projectKey: string;
      workspaceName: string;
      repo: string;
      branch: string;
      baseBranch: string;
      title: string;
      body: string;
      riskClass: string;
      files: Array<{ path: string; content: string }>;
    }
  | {
      kind: 'github_merge';
      projectKey: string;
      workspaceName: string;
      repo: string;
      prNumber: number;
      expectedHeadSha: string;
      expectedBaseBranch: string;
      mergeMethod: 'squash' | 'merge' | 'rebase';
      riskClass: string;
    }
  | {
      kind: 'github_rerun';
      projectKey: string;
      workspaceName: string;
      repo: string;
      runId: number;
      expectedHeadSha: string;
      expectedRunAttempt: number;
      riskClass: string;
    }
  | {
      kind: 'github_revert';
      projectKey: string;
      workspaceName: string;
      repo: string;
      targetSha: string;
      expectedBaseBranch: string;
      expectedBaseHeadSha: string;
      revertBranch: string;
      riskClass: string;
    }
  | {
      kind: 'supabase_deploy';
      projectKey: string;
      workspaceName: string;
      projectRef: string;
      functionSlug: string;
      sourceRepo: string;
      sourceSha: string;
      sourcePath: string;
      entrypointPath: string;
      importMapPath: string | null;
      verifyJwt: boolean;
      riskClass: string;
    }
  | {
      kind: 'accuratebids_quote' | 'accuratebids_invoice' | 'accuratebids_send' | 'accuratebids_contact_patch';
      projectKey: string;
      workspaceName: string;
      summary: string;
      payload: Record<string, unknown>;
      content?: ApprovalContentView;
      pricing?: PricedLine[];
    }
  | {
      kind: 'vercel_mutation';
      projectKey: string;
      workspaceName: string;
      vercelProjectId: string;
      operation: 'redeploy' | 'promote' | 'rollback';
      sourceDeploymentId?: string;
      expectedSourceSha?: string;
      targetDeploymentId?: string;
      expectedTargetSha?: string;
      expectedCurrentProductionDeploymentId?: string;
      riskClass: string;
    };

/** The executed result of a confirmed card, as displayed (from the confirm response or the stored row). */
interface CardResult {
  outcome?: string | null;
  message?: string | null;
  prUrl?: string | null;
  mergeCommitSha?: string | null;
  revertCommitSha?: string | null;
  runId?: number | null;
  attempt?: number | null;
  runState?: string | null;
  runUrl?: string | null;
  version?: number | null;
  contentDigest?: string | null;
  newDeploymentId?: string | null;
  productionDeploymentId?: string | null;
  productionChanged?: boolean | null;
  /** Update cards: decisions recorded AFTER the card was prepared that were folded into the run. */
  addedDecisions?: number | null;
}

function resultOf(executed: Record<string, unknown> | null | undefined): CardResult | undefined {
  if (!executed) return undefined;
  const str = (k: string): string | null => (typeof executed[k] === 'string' ? (executed[k] as string) : null);
  const num = (k: string): number | null => (typeof executed[k] === 'number' ? (executed[k] as number) : null);
  return {
    outcome: str('outcome'),
    message: str('message'),
    prUrl: str('prUrl'),
    mergeCommitSha: str('mergeCommitSha'),
    revertCommitSha: str('revertCommitSha'),
    runId: num('runId'),
    attempt: num('attempt'),
    runState: str('state'),
    runUrl: str('runUrl'),
    version: num('version'),
    contentDigest: str('contentDigest'),
    newDeploymentId: str('newDeploymentId'),
    productionDeploymentId: str('productionDeploymentId'),
    productionChanged: typeof executed.productionChanged === 'boolean' ? executed.productionChanged : null,
    addedDecisions: num('addedDecisions'),
  };
}

const GOVERNED_MUTATION_KINDS: ReadonlySet<string> = new Set([
  'github_pr',
  'github_merge',
  'github_rerun',
  'github_revert',
  'supabase_deploy',
  'vercel_mutation',
]);

type Confidence = 'low' | 'medium' | 'high';

interface CouncilReviewer {
  role: string;
  label: string;
  provider: string;
  ok: boolean;
  conclusion: string;
}

interface CouncilSynthesis {
  agreement: string[];
  disagreements: string[];
  recommendation: string;
  risks: string[];
  confidence: Confidence;
  ownerDecisionNeeded: string[];
}

interface CouncilResult {
  synthesis: CouncilSynthesis;
  reviewers: CouncilReviewer[];
  degraded: boolean;
}

interface CouncilState {
  status: 'running' | 'done' | 'error';
  result?: CouncilResult;
  error?: string;
  showReviewers?: boolean;
}

/** A transcript row (see ops-chat-transcript.ts) plus client-only Council state. Owner rows use the
 *  owner message id — which IS the client-minted turnId — as their id. */
interface Msg extends TranscriptMsg {
  council?: CouncilState;
  /** Assistant replies streamed in this session: the tools the reply used, in order (not persisted). */
  steps?: ReplyStep[];
}

const SUGGESTIONS = [
  'What needs me?',
  'What approvals are waiting on me?',
  "What are StressProbe's success criteria?",
  'Why did StressProbe stall?',
];

const TOOL_LABEL: Record<string, string> = {
  get_objective_criteria: 'checking the criteria & blockers',
  list_objectives: 'listing objectives',
  list_tasks: 'listing tasks',
  get_task_detail: 'reading the run detail',
  list_open_questions: 'finding open questions',
  list_pending_approvals: 'finding pending approvals',
  get_approval_detail: 'reading the approval',
  read_attachment: 'reading your attachment',
  list_accuratebids_records: 'checking AccurateBids',
  propose_accuratebids_quote: 'preparing the quote',
  propose_accuratebids_invoice: 'preparing the invoice',
  propose_accuratebids_send: 'preparing the email',
  propose_accuratebids_contact_patch: 'preparing the contact correction',
  list_agents: 'listing the agents',
  propose_answer_question: 'preparing the answer',
  propose_decide_approval: 'preparing the decision',
  propose_dispatch_task: 'preparing the task',
  propose_park_task: 'preparing the parked task',
  propose_rerun_task: 'preparing the re-run',
  propose_record_decision: 'preparing the decision record',
  list_decision_candidates: 'reading extracted decisions',
  propose_accept_decisions: 'preparing the decisions',
  propose_record_batch: 'preparing your answers and decisions',
  list_repo_files: 'browsing the repository',
  propose_share_repo_files: 'preparing the files to share',
  github_capabilities: 'checking GitHub capabilities',
  list_github_repos: 'listing linked repositories',
  list_pull_requests: 'reading pull requests',
  get_pull_request: 'reading the pull request & CI',
  get_workflow_run: 'reading the workflow run',
  get_commit: 'reading the commit',
  propose_github_pr: 'preparing the pull request',
  propose_github_merge: 'preparing the merge',
  propose_github_rerun: 'preparing the re-run',
  propose_github_revert: 'preparing the revert',
  supabase_capabilities: 'checking Supabase capabilities',
  list_supabase_projects: 'listing linked Supabase projects',
  inspect_supabase_project: 'reading the Supabase project',
  inspect_edge_functions: 'reading edge functions',
  inspect_migrations: 'reading Supabase migrations',
  propose_supabase_deploy: 'preparing the deploy',
  validate_supabase_sql: 'validating the SQL',
  vercel_capabilities: 'checking Vercel capabilities',
  list_vercel_projects: 'listing linked Vercel projects',
  web_search: 'searching the web',
  inspect_vercel_project: 'reading the Vercel project',
  inspect_vercel_deployments: 'reading Vercel deployments',
  propose_vercel_redeploy: 'preparing the redeploy',
  propose_vercel_promote: 'preparing the promote',
  propose_vercel_rollback: 'preparing the rollback',
};

let seq = 0;
const nextId = () => `m${Date.now()}-${seq++}`;

function Rich({ text }: { text: string }) {
  const parts = text.split(/\*\*/);
  return (
    <span className="whitespace-pre-wrap">
      {parts.map((p, i) => (i % 2 === 1 ? <strong key={i}>{p}</strong> : <span key={i}>{p}</span>))}
    </span>
  );
}

/** The tools a reply used, as one expandable line (like "Ran 3 commands ›"). */
export function StepsLine({ steps }: { steps: readonly ReplyStep[] }) {
  return (
    <details data-testid="reply-steps" className="mb-1.5 text-xs text-[var(--muted)]">
      <summary className="cursor-pointer select-none hover:text-[var(--foreground)]">{stepsLine(steps, TOOL_LABEL)}</summary>
      <ol className="mt-1 list-decimal space-y-0.5 pl-5">
        {steps.map((s, i) => (
          <li key={i}>{TOOL_LABEL[s.name] ?? 'looking that up'}</li>
        ))}
      </ol>
    </details>
  );
}

/**
 * A finished long reply starts collapsed to its first part with "Show full answer"; short replies and the reply that
 * is still streaming are shown in full. The owner's choice sticks for the rest of the session.
 */
export function FoldableReply({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  const collapsed = !open && startsCollapsed(text, streaming);
  return (
    <div>
      <div className={collapsed ? 'relative max-h-[24rem] overflow-hidden' : undefined} data-testid={collapsed ? 'reply-collapsed' : undefined}>
        <Rich text={text} />
        {collapsed ? <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-[var(--surface)] to-transparent" /> : null}
      </div>
      {startsCollapsed(text, streaming) ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="mt-1.5 text-xs text-[var(--accent)] underline-offset-2 hover:underline"
        >
          {open ? 'Show less' : `Show full answer (${Math.ceil(text.length / 1000)}k characters)`}
        </button>
      ) : null}
    </div>
  );
}

/** The proposed content of an approval (rendered + redacted server-side) — what the owner is deciding. */
function ApprovalContentBlock({ content }: { content: ApprovalContentView }) {
  return (
    <div className="mt-2 rounded-md border border-[var(--border)] p-2">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">{content.title}</p>
      {content.fields.length ? (
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">
          {content.fields.map((f, i) => (
            <div key={i} className="contents">
              <dt className="text-[var(--muted)]">{f.label}</dt>
              <dd className="break-all">{f.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {content.body ? (
        <pre
          className={`mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm ${content.format === 'json' || content.format === 'http' ? 'font-mono text-xs' : 'font-sans'}`}
        >
          {content.body}
        </pre>
      ) : null}
      {content.truncated || content.redacted ? (
        <p className="mt-1 text-[11px] text-[var(--muted)]">
          {[content.truncated ? 'Long content was shortened.' : null, content.redacted ? 'Credentials were hidden.' : null]
            .filter(Boolean)
            .join(' ')}
        </p>
      ) : null}
    </div>
  );
}

function doneLabel(p: Proposal, result?: CardResult): string {
  switch (p.kind) {
    case 'answer_question':
      return `✓ Recorded — saved and added to ${p.workspaceName}'s knowledge.`;
    case 'decide_approval':
      return `✓ ${p.decision === 'approved' ? 'Approved' : 'Rejected'} in ${p.workspaceName}.`;
    case 'dispatch_task':
      return `✓ Started — task queued in ${p.workspaceName}.`;
    case 'park_task':
      // Never "started"/"queued": the whole point is that nothing ran. Says what IS true and what happens next.
      return `✓ Parked — "${p.title}" saved in ${p.workspaceName} and NOT started. No run, no tokens. Ask to start it when you want it done.`;
    case 'rerun_task':
      // The server's real outcome (new attempt vs already queued) — never a fixed "queued" claim.
      if (result?.outcome === 'already_queued') return `ⓘ "${p.taskTitle}": ${result.message ?? 'already queued — nothing new was queued.'}`;
      if (result?.outcome === 'started') return `✓ "${p.taskTitle}": ${result.message ?? 're-run started as a new attempt.'}`;
      return `✓ Re-run requested for "${p.taskTitle}".`;
    case 'record_decision':
      return `✓ Recorded —${p.taskTitle ? ` later runs of "${p.taskTitle}" will be given it.` : ` every run in ${p.workspaceName} will be given it.`}`;
    case 'accept_decisions':
      return `✓ Accepted ${p.decisions.length} decision${p.decisions.length === 1 ? '' : 's'} in ${p.workspaceName}.`;
    case 'share_repo_files':
      return `✓ Shared ${p.paths.length} file${p.paths.length === 1 ? '' : 's'} — every run in ${p.workspaceName} can now read ${p.paths.length === 1 ? 'it' : 'them'}.`;
    case 'record_batch':
      return `✓ Recorded ${batchCount(p)} in ${p.workspaceName}${p.decisions.length > 0 && p.taskTitle ? ` — later runs of "${p.taskTitle}" will be given the decisions` : ''}.`;
    case 'github_pr':
      return `✓ Pull request requested in ${p.repo}.`;
    case 'github_merge':
      return `✓ Merge requested for PR #${p.prNumber} in ${p.repo}.`;
    case 'github_rerun':
      return `✓ Re-run requested for run ${p.runId} in ${p.repo}.`;
    case 'github_revert':
      return `✓ Revert pull request requested for ${p.targetSha.slice(0, 7)} in ${p.repo}.`;
    case 'supabase_deploy':
      return `✓ Deploy requested for "${p.functionSlug}" in project ${p.projectRef}.`;
    case 'vercel_mutation':
      return `✓ ${p.operation} requested for ${p.vercelProjectId}.`;
    case 'accuratebids_quote':
      return '✓ Draft quote created in AccurateBids.';
    case 'accuratebids_invoice':
      return '✓ Invoice created in AccurateBids.';
    case 'accuratebids_send':
      return `✓ ${abSendWhat(p)[0]!.toUpperCase()}${abSendWhat(p).slice(1)} emailed to the customer.`;
    case 'accuratebids_contact_patch':
      // Deliberately not "✓ Updated": AccurateBids reports whether anything actually differed, and
      // the executor's own message carries that. This line only confirms the call landed.
      return "✓ Contact details saved on the draft quote (nothing emailed).";
  }
}
/** "3 answers and 4 decisions" for a batch card. */
function batchCount(p: Extract<Proposal, { kind: 'record_batch' }>): string {
  const part = (n: number, one: string) => (n === 0 ? null : `${n} ${one}${n === 1 ? '' : 's'}`);
  return [part(p.answers.length, 'answer'), part(p.decisions.length, 'decision')].filter(Boolean).join(' and ');
}
function headerLabel(p: Proposal): string {
  switch (p.kind) {
    case 'answer_question':
      return `Confirm — record this answer in ${p.workspaceName}`;
    case 'decide_approval':
      return `Confirm — ${p.decision === 'approved' ? 'approve' : 'reject'} in ${p.workspaceName}`;
    case 'dispatch_task':
      return `Confirm — start a task in ${p.workspaceName} (uses tokens)`;
    case 'park_task':
      return `Confirm — park this in ${p.workspaceName} without starting it (no tokens)`;
    case 'rerun_task':
      return `Confirm — re-run in ${p.workspaceName} (uses tokens)`;
    case 'record_decision':
      return `Confirm — record this decision in ${p.workspaceName}`;
    case 'accept_decisions':
      return `Confirm — accept ${p.decisions.length} extracted decision${p.decisions.length === 1 ? '' : 's'} in ${p.workspaceName}`;
    case 'share_repo_files':
      return `Confirm — let the employees in ${p.workspaceName} read ${p.paths.length} repository file${p.paths.length === 1 ? '' : 's'}`;
    case 'record_batch':
      return `Confirm — record ${batchCount(p)} in ${p.workspaceName} (one tap)`;
    case 'github_pr':
      return `Confirm — open a pull request in ${p.repo}`;
    case 'github_merge':
      return `Confirm — merge PR #${p.prNumber} in ${p.repo}`;
    case 'github_rerun':
      return `Confirm — re-run failed jobs of run ${p.runId} in ${p.repo}`;
    case 'github_revert':
      return `Confirm — revert merged change ${p.targetSha.slice(0, 7)} in ${p.repo}`;
    case 'supabase_deploy':
      return `Confirm — deploy "${p.functionSlug}" to project ${p.projectRef}`;
    case 'vercel_mutation':
      return p.operation === 'redeploy'
        ? `Confirm — redeploy in ${p.vercelProjectId} (no traffic change)`
        : `Confirm — ${p.operation} PRODUCTION in ${p.vercelProjectId}`;
    case 'accuratebids_quote':
      return 'Confirm — draft a quote in AccurateBids (not sent to the customer)';
    case 'accuratebids_invoice':
      return 'Confirm — create a real unpaid invoice in AccurateBids (not sent yet)';
    case 'accuratebids_send':
      return `Confirm — EMAIL the ${abSendWhat(p)} to the customer`;
    case 'accuratebids_contact_patch':
      return "Confirm — overwrite the customer's contact details on a draft quote";
  }
}
function confirmLabel(p: Proposal): string {
  switch (p.kind) {
    case 'answer_question':
      return 'Confirm & record';
    case 'decide_approval':
      return p.decision === 'approved' ? 'Confirm & approve' : 'Confirm & reject';
    case 'dispatch_task':
      return 'Confirm & start';
    case 'park_task':
      return 'Confirm & park';
    case 'rerun_task':
      return 'Confirm & re-run';
    case 'record_decision':
      return 'Confirm & record';
    case 'accept_decisions':
      return 'Confirm & accept';
    case 'share_repo_files':
      return 'Confirm & share';
    case 'record_batch':
      return 'Confirm all & record';
    case 'github_pr':
      return 'Confirm & open PR';
    case 'github_merge':
      return 'Confirm & merge';
    case 'github_rerun':
      return 'Confirm & re-run';
    case 'github_revert':
      return 'Confirm & open revert PR';
    case 'supabase_deploy':
      return 'Confirm & deploy';
    case 'vercel_mutation':
      return p.operation === 'redeploy' ? 'Confirm & redeploy' : p.operation === 'promote' ? 'Confirm & promote' : 'Confirm & roll back';
    case 'accuratebids_quote':
      return 'Confirm & create draft';
    case 'accuratebids_invoice':
      return 'Confirm & create invoice';
    case 'accuratebids_send':
      return 'Confirm & email customer';
    case 'accuratebids_contact_patch':
      return 'Confirm & overwrite';
  }
}

/** What an AccurateBids send emails, in the owner's words. */
function abSendWhat(p: { payload: Record<string, unknown> }): string {
  const s = p.payload.send;
  return s === 'quote' ? 'quote' : s === 'invoice_reminder' ? 'payment reminder' : 'invoice';
}

const CONFIDENCE_STYLE: Record<Confidence, string> = {
  high: 'text-[var(--success,#6bbf73)] border-[var(--success,#6bbf73)]',
  medium: 'text-[var(--accent)] border-[var(--accent)]',
  low: 'text-[var(--danger,#c37474)] border-[var(--danger,#c37474)]',
};

function CouncilList({ title, items }: { title: string; items: string[] }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="mt-2">
      <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">{title}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-sm">
        {items.map((it, i) => (
          <li key={i} className="whitespace-pre-wrap">{it}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The owner-triggered Council review surface for one assistant answer. It shows
 * an "Ask Council" button (Council never runs on its own), a running state while
 * the independent reviewers work, and one compact synthesis card with optional
 * drill-down into each reviewer's concise conclusion. Stacks vertically for
 * mobile — no fixed widths.
 */
function CouncilBlock({
  state,
  disabled,
  onAsk,
  onToggleReviewers,
}: {
  state: CouncilState | undefined;
  disabled: boolean;
  onAsk: () => void;
  onToggleReviewers: () => void;
}) {
  if (!state) {
    return (
      <div className="mt-3">
        <button
          type="button"
          disabled={disabled}
          onClick={onAsk}
          className="rounded-full border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--muted)] hover:border-[var(--accent)] hover:text-[var(--foreground)] disabled:opacity-40"
        >
          ⚖️ Ask Council
        </button>
        <p className="mt-1 text-[11px] text-[var(--muted)]">
          Gets several independent model reviews (accuracy · risk · alternative) — uses extra model calls.
        </p>
      </div>
    );
  }

  if (state.status === 'running') {
    return (
      <div className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-raised,rgba(120,160,255,0.06))] p-3">
        <p className="text-sm">⚖️ Council is reviewing…</p>
        <p className="mt-1 text-xs text-[var(--muted)]">
          Accuracy · Risk · Alternative reviewers running independently. This uses several model calls.
        </p>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="mt-3 rounded-md border border-[var(--border)] p-3">
        <p className="text-sm text-[var(--danger,#c37474)]">⚖️ {state.error ?? 'Council is unavailable right now.'}</p>
        <button
          type="button"
          disabled={disabled}
          onClick={onAsk}
          className="mt-2 rounded-full border border-[var(--border)] px-3 py-1 text-xs text-[var(--muted)] hover:border-[var(--accent)] hover:text-[var(--foreground)] disabled:opacity-40"
        >
          Try again
        </button>
      </div>
    );
  }

  const r = state.result;
  if (!r) return null;
  const s = r.synthesis;
  return (
    <div className="mt-3 flex flex-col gap-1 rounded-md border border-[var(--accent)] bg-[var(--surface-raised,rgba(120,160,255,0.06))] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">⚖️ Council review</p>
        <span className={'rounded-full border px-2 py-0.5 text-[11px] font-semibold ' + CONFIDENCE_STYLE[s.confidence]}>
          {s.confidence} confidence
        </span>
        {r.degraded ? (
          <span className="text-[11px] text-[var(--muted)]">· some reviewers unavailable</span>
        ) : null}
      </div>

      {s.recommendation ? (
        <div className="mt-1">
          <p className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">Strongest recommendation</p>
          <p className="mt-0.5 whitespace-pre-wrap text-sm">{s.recommendation}</p>
        </div>
      ) : null}

      <CouncilList title="Agreement" items={s.agreement} />
      <CouncilList title="Disagreements" items={s.disagreements} />
      <CouncilList title="Risks & caveats" items={s.risks} />
      <CouncilList title="Still needs your judgement" items={s.ownerDecisionNeeded} />

      <div className="mt-2">
        <button
          type="button"
          onClick={onToggleReviewers}
          className="text-xs text-[var(--muted)] underline underline-offset-2 hover:text-[var(--foreground)]"
        >
          {state.showReviewers ? 'Hide reviewer notes' : `Show reviewer notes (${r.reviewers.length})`}
        </button>
        {state.showReviewers ? (
          <div className="mt-2 flex flex-col gap-2">
            {r.reviewers.map((rev, i) => (
              <div key={i} className="rounded border border-[var(--border)] p-2">
                <p className="text-xs font-semibold">{rev.label}</p>
                {rev.ok ? (
                  <p className="mt-1 whitespace-pre-wrap text-sm">{rev.conclusion}</p>
                ) : (
                  <p className="mt-1 text-xs text-[var(--muted)]">Unavailable for this review.</p>
                )}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <p className="mt-2 text-[11px] text-[var(--muted)]">
        Council is review-only and changes nothing. To act on this, ask Ops Chat to prepare it — actions still go through confirm.
      </p>
    </div>
  );
}

/** Display state for a card: a governed action can be RECORDED `done` while its executor reported a
 *  non-success outcome (blocked / precondition failed) — show that honestly, never as a false "done". */
function effectiveCard(card: TranscriptCard): TranscriptCard {
  const ex = card.executed;
  if (card.state === 'done' && ex && GOVERNED_MUTATION_KINDS.has(String(card.proposal.kind)) && ex.outcome !== 'succeeded') {
    const outcome = typeof ex.outcome === 'string' ? ex.outcome : 'did not run';
    return { ...card, state: 'error', error: typeof ex.message === 'string' && ex.message ? ex.message : `The action ${outcome}.` };
  }
  return card;
}

/**
 * Ops Chat surface (v2.2 + Council + persistence). Streams replies over SSE, shows what it's
 * looking up, and renders a confirm card per proposed action — answering a question,
 * approving/rejecting, or dispatching/re-running work. The write (or run) happens only on Confirm.
 * Each completed answer also offers an optional, owner-triggered Council review.
 *
 * PERSISTENCE: the transcript comes from the server store (see page.tsx), so it survives refresh and
 * resumes on any device. Every send carries a client-minted `conversationId` (minted once, on the
 * first send of a new conversation) and a fresh `turnId`; a card becomes actionable only when the
 * `saved` event supplies its persisted proposalId, and Confirm/Cancel send ONLY that id — the server
 * reloads the immutable stored proposal.
 *
 * RECOVERY: an owner turn with no saved reply (whatever the cause) is the conversation's pending turn.
 * It pauses new sends (the server runs turns in order) and is offered as an explicit "Resume message"
 * that re-sends the exact (conversationId, turnId, content) — never a new turnId, and never automatic,
 * because a resume can spend a model call.
 */
export function OpsChatClient({
  opening,
  conversationId: initialConversationId,
  persisted,
  pendingTurn: serverPending,
  conversations,
  workspaces = [],
  conversationUsage = null,
  leadingCompletions = [],
  buildId = null,
}: {
  opening: string;
  conversationId: string | null;
  persisted: PersistedMessage[];
  pendingTurn: PendingTurn | null;
  conversations: SidebarConversation[];
  /** Workspace shortcuts for the left panel (key + name only). */
  workspaces?: ReadonlyArray<{ key: string; name: string }>;
  /** This conversation's recorded Ops Chat usage, as of page load (right panel). */
  conversationUsage?: PanelUsage | null;
  /** P5c-3: completion entries older than every loaded message (shown first). */
  leadingCompletions?: CompletionEntry[];
  /** The build that rendered this page — compared with the server's current build to detect a stale tab. */
  buildId?: string | null;
}) {
  const [initialTranscript] = useState(() => buildTranscript(persisted, leadingCompletions));
  const [messages, setMessages] = useState<Msg[]>(() => [
    { id: 'opening', role: 'assistant', content: opening },
    ...initialTranscript,
  ]);
  // The server's earliest unanswered turn when it is NOT in the loaded window (a very long thread):
  // the page-supplied copy is then the only handle on it. Cleared once it gets a saved reply.
  const [outsidePending, setOutsidePending] = useState<PendingTurn | null>(() =>
    pendingOutsideWindow(initialTranscript, serverPending),
  );
  // Minted on the first send of a NEW conversation and then stable, so a first-turn retry can never
  // fork a second conversation.
  const [currentId, setCurrentId] = useState<string | null>(initialConversationId);
  const [input, setInput] = useState('');

  // Build skew: a tab left open across a deploy keeps running OLD client code (Hub prod 2026-10-22 — it never got live
  // refresh, so finished work never appeared). Check the server's build when the tab becomes visible again and every
  // BUILD_CHECK_MS while visible; on a mismatch show a reload banner. Never reloads by itself (an unsent draft would be lost).
  const [buildSkewed, setBuildSkewed] = useState(false);
  useEffect(() => {
    if (!buildId || buildId === 'dev') return;
    let stopped = false;
    const check = async (): Promise<void> => {
      if (stopped || document.visibilityState !== 'visible') return;
      try {
        const res = await fetch('/api/ops-chat/version', { cache: 'no-store' });
        if (!res.ok) return;
        const j = (await res.json()) as { buildId?: string };
        if (!stopped && isBuildSkewed(buildId, j.buildId)) setBuildSkewed(true);
      } catch {
        // offline / transient — try again on the next visibility change or tick
      }
    };
    const onVisible = (): void => void check();
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => void check(), BUILD_CHECK_MS);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [buildId]);

  // P5c-3 live refresh: while something this conversation started can still change (a dispatch / re-run card being
  // confirmed, or its run queued / running), re-read the linked runs every RUN_POLL_MS — only while the tab is
  // visible, backing off on errors, and stopping by itself once everything has finished. A run that finishes while
  // the owner is looking then shows its outcome on the card and a completion entry in the chat without anyone asking.
  // No model call, nothing written.
  const needsPoll = useMemo(() => Boolean(currentId) && needsRunPolling(messages), [currentId, messages]);
  useEffect(() => {
    if (!needsPoll || !currentId) return;
    let stopped = false;
    let delay = RUN_POLL_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      if (stopped) return;
      if (document.visibilityState === 'visible') {
        try {
          const res = await fetch(`/api/ops-chat/linked-runs?conversationId=${encodeURIComponent(currentId)}`, { cache: 'no-store' });
          if (res.ok) {
            const j = (await res.json()) as { views?: Record<string, LinkedRunView>; entries?: CompletionEntry[] };
            if (!stopped) setMessages((prev) => applyLiveRunUpdate(prev, j.views ?? {}, j.entries ?? []));
            delay = RUN_POLL_MS;
          } else {
            delay = Math.min(delay * 2, RUN_POLL_MAX_MS);
          }
        } catch {
          delay = Math.min(delay * 2, RUN_POLL_MAX_MS);
        }
      }
      if (!stopped) timer = setTimeout(() => void tick(), delay);
    };
    timer = setTimeout(() => void tick(), RUN_POLL_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [needsPoll, currentId]);
  // Files uploaded into this conversation for the NEXT send (uploaded immediately, sent with the message).
  const [composerFiles, setComposerFiles] = useState<ComposerFile[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Field use (owner request 2026-11-13): a SEPARATE camera input. `capture` must never go on the 📎
  // picker — on iOS/Android it narrows that picker to the camera and blocks choosing a PDF or an
  // existing photo. Two inputs keep one-tap snapping AND full library/document uploads.
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const [streaming, setStreaming] = useState(false);
  const [toolActivity, setToolActivity] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  /** The transcript scroller, so "am I at the bottom?" is measured rather than assumed. */
  const scrollerRef = useRef<HTMLDivElement>(null);
  /** true = follow new text to the bottom. Cleared the moment the owner scrolls up to read. */
  const followRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  /** Set while the owner stops an answer on purpose, so the abort is not reported as a failure. */
  const stoppedByOwnerRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const pending = useMemo(() => pendingTurnOf(messages, outsidePending), [messages, outsidePending]);

  // Voice (owner request 2026-10-22; rules in ./ops-chat-voice). 🎤 DICTATE puts speech into the message box — the
  // owner still presses Send. TALK is hands-free: a pause sends what was said, the reply is read aloud, then it
  // listens again. Voice NEVER confirms a card: a reply with a card is read with a pointer to it and Talk stops.
  const [handsFree, setHandsFree] = useState(false);
  // Keep the phone screen on during Talk (a sleeping screen suspends the page and stops the mic).
  useWakeLock(handsFree);
  const handsFreeRef = useRef(false);
  const inputRef = useRef('');
  const formRef = useRef<HTMLFormElement>(null);
  const talkStartRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    inputRef.current = input;
  }, [input]);
  const onDictated = useCallback((spoken: string) => setInput((prev) => appendDictation(prev, spoken)), []);
  // A pause in Talk mode presses the form's own Send (same path as a tap), or listens again if nothing was said.
  const onTalkPause = useCallback(() => {
    if (!handsFreeRef.current) return;
    if (inputRef.current.trim()) formRef.current?.requestSubmit();
    else talkStartRef.current?.();
  }, []);
  const dictation = useSpeechInput(onDictated, { continuous: true });
  // TALK_SILENCE_MS, not the browser's endpointing: see the constant for why (a breath mid-sentence
  // used to end the turn and send half a thought).
  const talk = useSpeechInput(onDictated, { onAutoEnd: onTalkPause, silenceMs: TALK_SILENCE_MS });
  useEffect(() => {
    talkStartRef.current = talk.start;
  }, [talk.start]);

  function startHandsFree() {
    primeSpeech(); // inside the tap: unlocks reading replies aloud on phones
    dictation.stop();
    handsFreeRef.current = true;
    setHandsFree(true);
    talk.start();
  }
  function stopHandsFree() {
    handsFreeRef.current = false;
    setHandsFree(false);
    talk.stop();
    stopSpeaking();
  }
  /** Called once a turn ends. Only Talk mode reads the reply aloud; a card or a failed turn ends the loop. */
  function afterReply(text: string, cardCount: number, ok: boolean) {
    if (!handsFreeRef.current) return;
    if (!ok) {
      stopHandsFree();
      return;
    }
    speak(spokenReply(text, cardCount), () => {
      if (keepListeningAfterReply({ handsFree: handsFreeRef.current, cardCount, replyOk: ok })) talkStartRef.current?.();
      else stopHandsFree();
    });
  }

  // P5b-1: a notification links to `/ops?c=<conversation>#card-<proposalId>`. On the FIRST scroll after load, go to
  // and highlight that card instead of jumping to the bottom; every later update scrolls to the bottom as before. The
  // hash is read in the effect (never during render), so server and client markup match.
  const initialScrollRef = useRef(true);
  useEffect(() => {
    if (initialScrollRef.current) {
      initialScrollRef.current = false;
      const id = cardIdFromHash(window.location.hash);
      const target = id ? document.getElementById(`card-${id}`) : null;
      if (target) {
        target.classList.add('ring-2', 'ring-[var(--accent)]');
        target.scrollIntoView({ block: 'center' });
        return;
      }
    }
    // Owner report 2026-12-01: "it just takes over and there's nothing I can do about it. I can't
    // scroll up and continue to read while it finished answering."
    //
    // This effect re-runs on every streamed chunk, and it used to scroll to the bottom every time —
    // so scrolling up during an answer was undone within milliseconds and reading back was
    // impossible until the reply finished. Now the transcript only FOLLOWS the stream while you are
    // already at the bottom. Scroll away and it leaves you alone; the "Jump to latest" button comes
    // back when you want it. `followRef` is a ref, not state, so arriving text never re-runs this
    // for a reason other than new content.
    if (followRef.current) bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messages, streaming, toolActivity]);

  /**
   * Are we pinned to the bottom? Recomputed from the scroll container on every scroll, so it tracks
   * the owner's thumb rather than guessing from what arrived. The 80 px slack means "close enough to
   * the bottom" still counts as following — a few pixels of inertia should not silently detach it.
   */
  const onTranscriptScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    followRef.current = atBottom;
    setShowJump(!atBottom);
  }, []);

  /** Re-attach to the bottom on purpose (the Jump button, and every message the owner sends). */
  const jumpToLatest = useCallback(() => {
    followRef.current = true;
    setShowJump(false);
    bottomRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, []);

  // Auto-grow the composer so a long message is fully visible at a glance,
  // up to a cap (then it scrolls). Shrinks back to one line after send.
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [input]);

  useEffect(() => () => abortRef.current?.abort(), []);

  /**
   * Stop an answer that is still arriving (owner report 2026-12-01: "once it starts answering, it
   * just takes over and there's nothing I can do about it").
   *
   * HONEST LIMIT, and the UI says so: this stops the BROWSER reading the stream. The turn may still
   * finish on the server and be saved, so the full answer can reappear on reload. It is not a
   * cancel, and it is deliberately not described as one — nothing is written by a turn either way
   * (the only write path is an explicit Confirm on a card), so the risk of stopping is just an
   * answer you only half read.
   *
   * Whatever had already streamed in is KEPT on screen — the point is to stop the firehose and read
   * what is there, not to throw it away.
   */
  function stopAnswer() {
    if (!abortRef.current) return;
    stoppedByOwnerRef.current = true;
    // Hands-free would otherwise read the half-answer aloud and start listening again.
    if (handsFreeRef.current) stopHandsFree();
    abortRef.current.abort();
  }

  function setCard(msgId: string, index: number, fields: Partial<TranscriptCard>) {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId && m.cards ? { ...m, cards: m.cards.map((c, i) => (i === index ? { ...c, ...fields } : c)) } : m,
      ),
    );
  }

  /** Confirm or cancel a persisted proposal by id. The server reloads the immutable stored payload. */
  async function act(msgId: string, index: number, intent: 'confirm' | 'cancel') {
    const card = messages.find((x) => x.id === msgId)?.cards?.[index];
    if (!card || !isActionable(card)) return;
    setCard(msgId, index, { state: 'confirming', error: undefined });
    let status: number;
    let json: unknown;
    try {
      const res = await fetch('/api/ops-chat/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proposalId: card.proposalId, intent }),
      });
      status = res.status;
      json = await res.json().catch(() => null);
    } catch {
      // The request may or may not have reached the server — never confirm again blind.
      setCard(msgId, index, { state: 'unrecorded', error: RELOAD_TO_SEE_STATE });
      return;
    }
    setCard(msgId, index, confirmOutcome(status, json));
  }

  function setCouncil(msgId: string, fields: Partial<CouncilState>) {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId ? { ...m, council: { ...(m.council ?? { status: 'running' }), ...fields } } : m,
      ),
    );
  }

  function toggleReviewers(msgId: string) {
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId && m.council ? { ...m, council: { ...m.council, showReviewers: !m.council.showReviewers } } : m)),
    );
  }

  async function askCouncil(msgId: string) {
    const m = messages.find((x) => x.id === msgId);
    if (!m || m.role !== 'assistant' || !m.question || m.content.trim().length === 0) return;
    if (m.council?.status === 'running') return;
    setCouncil(msgId, { status: 'running', result: undefined, error: undefined, showReviewers: false });
    const idx = messages.findIndex((x) => x.id === msgId);
    let attachmentIds: string[] = [];
    for (let i = idx - 1; i >= 0; i--) {
      const prev = messages[i];
      if (prev?.role === 'owner') {
        attachmentIds = (prev.attachments ?? []).map((a) => a.id).filter(Boolean);
        break;
      }
    }
    try {
      const res = await fetch('/api/ops-chat/council', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: m.question,
          answer: m.content,
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || 'Council is unavailable right now.');
      }
      // A Council run streams whitespace heartbeats, then ONE JSON body: the result, or { error } (safe message).
      const body = (await res.json()) as CouncilResult | { error?: string };
      if ('error' in body && body.error) throw new Error(body.error);
      setCouncil(msgId, { status: 'done', result: body as CouncilResult });
    } catch (e) {
      setCouncil(msgId, { status: 'error', error: e instanceof Error ? e.message : 'Council is unavailable right now.' });
    }
  }

  function openConversation(id: string | null) {
    if (streaming) return;
    window.location.assign(id ? `/ops?c=${encodeURIComponent(id)}` : '/ops?new=1');
  }

  /** The conversation id, minted once (on the first send OR the first upload) and then stable. */
  function ensureConversationId(): string {
    const conversationId = currentId ?? crypto.randomUUID();
    if (!currentId) setCurrentId(conversationId);
    // Keep the URL on this conversation so a refresh (or the same link on another device) resumes it.
    window.history.replaceState(null, '', `/ops?c=${conversationId}`);
    return conversationId;
  }

  const uploading = composerFiles.some((f) => f.state === 'uploading');
  const readyFiles = composerFiles.filter((f) => f.state === 'ready' && f.chip);

  /** Upload picked files into this conversation, one at a time. Nothing is sent until the owner sends. */
  async function addFiles(list: FileList | null) {
    if (!list || list.length === 0 || streaming || pending) return;
    setError(null);
    const room = ATTACHMENT_LIMITS.maxPerMessage - composerFiles.filter((f) => f.state !== 'error').length;
    const picked = Array.from(list).slice(0, Math.max(0, room));
    if (list.length > picked.length) setError(`A message can carry at most ${ATTACHMENT_LIMITS.maxPerMessage} attachments.`);
    if (picked.length === 0) return;
    const conversationId = ensureConversationId();
    for (const file of picked) {
      const localId = nextId();
      const refusal = precheckFile(file);
      if (refusal) {
        setComposerFiles((prev) => [...prev, { localId, filename: file.name, sizeBytes: file.size, state: 'error', error: refusal }]);
        continue;
      }
      setComposerFiles((prev) => [...prev, { localId, filename: file.name, sizeBytes: file.size, state: 'uploading' }]);
      const r = await uploadAttachment(file, conversationId);
      setComposerFiles((prev) =>
        prev.map((f) => (f.localId !== localId ? f : r.ok ? { ...f, state: 'ready', chip: r.chip } : { ...f, state: 'error', error: r.error })),
      );
    }
  }

  async function send(text: string) {
    const trimmed = text.trim();
    const files = readyFiles.map((f) => f.chip!);
    // A pending turn pauses new sends: the server answers owner turns strictly in order.
    if ((!trimmed && files.length === 0) || streaming || pending || uploading) return;
    setError(null);
    setInput('');
    setComposerFiles([]);
    const conversationId = ensureConversationId();
    const turnId = crypto.randomUUID();
    // Attachment-only: the same deterministic text the server derives (so a resume re-sends it exactly).
    const content = trimmed || attachmentOnlyContent(files.map((f) => f.filename));
    setMessages((prev) => [
      ...prev,
      { id: turnId, role: 'owner', content, awaitingReply: true, ...(files.length > 0 ? { attachments: files } : {}) },
    ]);
    await runTurn({ conversationId, turnId, content, fresh: true, attachmentIds: files.map((f) => f.id) });
  }

  /** Explicit, owner-clicked recovery: re-send the EXACT pending turn (same ids, same content). The
   *  idempotent route replays a reply that was saved meanwhile, or runs the turn now. */
  async function resume() {
    const turn = pending;
    const conversationId = currentId;
    if (!turn || !conversationId || streaming) return;
    setError(null);
    await runTurn({ conversationId, turnId: turn.turnId, content: turn.content, fresh: false });
  }

  async function runTurn(t: { conversationId: string; turnId: string; content: string; fresh: boolean; attachmentIds?: string[] }) {
    setToolActivity(null);
    stoppedByOwnerRef.current = false;
    // Sending is an explicit "show me the answer", so re-attach to the bottom even if the owner had
    // scrolled up to read. Only arriving text is prevented from stealing the view.
    followRef.current = true;
    setShowJump(false);
    const replyId = nextId();
    // The reply sits directly after its own owner turn (turn-aware), or at the end when that turn is
    // outside the loaded window.
    setMessages((prev) => {
      const reply: Msg = { id: replyId, role: 'assistant', content: '', question: t.content, replyTo: t.turnId };
      const at = prev.findIndex((m) => m.role === 'owner' && m.id === t.turnId);
      return at < 0 ? [...prev, reply] : [...prev.slice(0, at + 1), reply, ...prev.slice(at + 1)];
    });
    setStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;
    // Browser watchdog: no Send may leave the UI stuck on "Thinking…". At the deadline we abort the fetch; the
    // server enforces its own (slightly shorter) deadline, so normally a clean timeout error arrives first and
    // this is the backstop. A timed-out request wrote nothing — the only write path is an explicit Confirm.
    // A hidden tab THROTTLES the timer, so we also re-check the wall-clock deadline on `visibilitychange`: the
    // instant the tab is foregrounded again, an overrun fires immediately rather than hanging on "Thinking…".
    let timedOut = false;
    const watchdog = createDeadlineWatchdog(OPS_CHAT_CLIENT_TIMEOUT_MS, () => {
      timedOut = true;
      controller.abort();
    });
    watchdog.start();
    const onVisible = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') watchdog.checkNow();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);

    const patchReply = (fn: (m: Msg) => Msg) => setMessages((prev) => prev.map((m) => (m.id === replyId ? fn(m) : m)));
    // Voice: the reply text and how many cards it carries, for Talk mode's read-aloud.
    let replyText = '';
    let cardCount = 0;
    let replyOk = false;
    const append = (delta: string) => {
      replyText += delta;
      patchReply((m) => ({ ...m, content: m.content + delta }));
    };
    // No `saved` ⇒ no terminal reply was recorded. Drop the local bubble so the transcript matches the
    // store; the owner turn stays awaiting and becomes the recovery state (Resume message).
    let saved = false;
    const dropUnsavedReply = () => {
      if (!saved) setMessages((prev) => prev.filter((m) => m.id !== replyId));
    };
    const showError = (message: string) =>
      setError(message === OPS_CHAT_EARLIER_TURN_PENDING_MESSAGE ? `${message} Reload to see it.` : message);

    try {
      const res = await fetch('/api/ops-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A resume re-sends no attachment ids: the files were linked when the turn was first persisted.
        body: JSON.stringify({ message: t.content, conversationId: t.conversationId, turnId: t.turnId, attachmentIds: t.attachmentIds ?? [] }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        let msg = 'Something went wrong.';
        try {
          const j = await res.json();
          if (j?.error) msg = String(j.error);
        } catch {
          /* non-JSON */
        }
        // A 4xx is rejected BEFORE the owner turn is persisted (invalid / not found / id conflict), so a
        // fresh send leaves nothing to resume — remove it. A 5xx may or may not have persisted it: keep
        // it as pending; Resume is idempotent either way.
        if (t.fresh && res.status >= 400 && res.status < 500) {
          setMessages((prev) => prev.filter((m) => !(m.role === 'owner' && m.id === t.turnId)));
        }
        throw new Error(msg);
      }

      // Resolves the instant the server sends `done` (or `error`) — never waits
      // for the connection to close.
      const result = await consumeOpsChatStream(res.body, {
        onDelta: (text) => {
          append(text);
          setToolActivity(null);
        },
        onToolStart: (name) => {
          setToolActivity(TOOL_LABEL[name] ?? 'looking that up');
          patchReply((m) => ({ ...m, steps: [...(m.steps ?? []), { name }] }));
        },
        onToolEnd: () => setToolActivity(null),
        onProposal: (payload) => {
          // Shown as proposed, but NOT actionable until `saved` supplies its persisted proposalId.
          const proposal: Record<string, unknown> = { ...payload };
          const correlationKey = typeof proposal.correlationKey === 'string' ? proposal.correlationKey : undefined;
          delete proposal.correlationKey;
          cardCount += 1;
          patchReply((m) => ({ ...m, cards: [...(m.cards ?? []), { proposal, correlationKey, state: 'pending' as const }] }));
        },
        onSaved: (s) => {
          // The commit point that makes cards actionable — only accept it for THIS request's conversation.
          // (The server never emits another; if it did, ignore it: the turn stays pending, cards stay inert.)
          if (s.conversationId !== t.conversationId) return;
          saved = true;
          patchReply((m) => ({ ...m, status: s.status, cards: applySavedMapping(m.cards, s.proposals) }));
          // The owner turn now has a terminal reply (complete OR interrupted) — it no longer blocks sending.
          setMessages((prev) => prev.map((m) => (m.role === 'owner' && m.id === t.turnId ? { ...m, awaitingReply: false } : m)));
          setOutsidePending((p) => (p?.turnId === t.turnId ? null : p));
        },
      });

      if (result.status === 'error') {
        showError(result.message);
        dropUnsavedReply();
      } else {
        replyOk = saved;
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        // Watchdog fired → bounded timeout with a clear, retryable message.
        // Any other abort (component unmount / navigation) stays silent.
        if (timedOut) {
          setError(OPS_CHAT_TIMEOUT_MESSAGE);
          dropUnsavedReply();
        } else if (stoppedByOwnerRef.current) {
          // Deliberate stop: keep what arrived and label it, rather than dropping the text the
          // owner stopped in order to read. Not an error, so no error banner.
          patchReply((m) => ({ ...m, content: `${m.content}${m.content.trim() ? '\n\n' : ''}— stopped. The full answer may still finish saving; reload to see it.` }));
        }
        return;
      }
      showError(err instanceof Error ? err.message : 'Something went wrong.');
      dropUnsavedReply();
    } finally {
      // Always clear the pending state and the watchdog, on every exit path.
      watchdog.clear();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      setStreaming(false);
      setToolActivity(null);
      abortRef.current = null;
      afterReply(replyText, cardCount, replyOk);
    }
  }

  const panel = conversationPanel(messages);

  return (
    // Wide screens: conversations on the left, the chat in a readable centre column, and (extra-wide) what this
    // conversation set in motion on the right. Phones: the chat alone, with the conversation picker above it.
    <div className="flex flex-1 gap-6">
      <aside className="hidden w-64 shrink-0 lg:block">
        <div className="sticky top-4 h-[calc(100dvh-7rem)]">
          <OpsChatSidebar conversations={conversations} currentId={currentId} streaming={streaming} workspaces={workspaces} onOpen={openConversation} />
        </div>
      </aside>
    <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-1 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 lg:hidden">
        <label className="sr-only" htmlFor="ops-chat-conversation">Conversation</label>
        <select
          id="ops-chat-conversation"
          value={currentId ?? ''}
          disabled={streaming}
          onChange={(e) => openConversation(e.target.value || null)}
          className="min-w-0 flex-1 rounded border border-[var(--border)] bg-transparent px-2 py-1.5 text-xs text-[var(--muted)]"
        >
          {currentId && !conversations.some((c) => c.id === currentId) ? <option value={currentId}>This conversation</option> : null}
          {!currentId ? <option value="">New conversation</option> : null}
          {conversations.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title ?? 'Untitled conversation'}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={streaming}
          onClick={() => openConversation(null)}
          className="rounded border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--muted)] hover:text-[var(--foreground)] disabled:opacity-40"
        >
          New conversation
        </button>
      </div>

      {buildSkewed ? (
        <div data-testid="build-skew-banner" className="mb-3 flex items-center justify-between gap-3 rounded-md border border-[var(--warning,#d9a441)] px-3 py-2 text-sm">
          <span>Ops Chat was updated. Reload to get the latest version (an unsent message would be lost).</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="shrink-0 rounded-md border border-[var(--border)] px-3 py-1 text-xs hover:text-[var(--foreground)]"
          >
            Reload
          </button>
        </div>
      ) : null}
      <div ref={scrollerRef} onScroll={onTranscriptScroll} className="flex flex-1 flex-col gap-3 overflow-y-auto pr-1">
        {messages.map((m) =>
          m.role === 'server' && m.completion ? (
            <CompletionRow key={m.id} e={m.completion} />
          ) : (
          <div key={m.id} className={m.role === 'owner' ? 'flex justify-end' : 'flex justify-start'}>
            <div
              className={
                'px-3.5 py-2.5 text-sm leading-relaxed shadow-sm ' +
                (m.role === 'owner'
                  ? 'max-w-[75%] rounded-2xl rounded-br-sm bg-[var(--accent)] text-[#0b0e14]'
                  : 'max-w-[85%] rounded-2xl rounded-bl-sm border border-[var(--border)] bg-[var(--surface)]')
              }
            >
              <div className={'mb-1 text-xs ' + (m.role === 'owner' ? 'text-[#0b0e14]/60' : 'opacity-50')}>
                {m.role === 'owner' ? 'You' : 'Ops Chat'}
              </div>
              {m.role === 'assistant' && m.steps && m.steps.length > 0 ? <StepsLine steps={m.steps} /> : null}
              {m.content.length > 0 ? (
                m.role === 'assistant' ? (
                  <FoldableReply text={m.content} streaming={streaming && m.id === messages[messages.length - 1]?.id} />
                ) : (
                  <Rich text={m.content} />
                )
              ) : m.role === 'assistant' && !m.cards ? (
                <span className="opacity-60">{toolActivity ? `🔍 ${toolActivity}…` : 'Thinking…'}</span>
              ) : null}
              {m.role === 'owner' && m.attachments ? <SentAttachmentChips chips={m.attachments} /> : null}
              {m.role === 'assistant' && m.status === 'interrupted' ? (
                <p className="mt-1 text-[11px] text-[var(--muted)]">Interrupted — partial reply, kept for history only.</p>
              ) : null}

              {m.cards?.map((raw, i) => {
                const card = effectiveCard(raw);
                const actionable = isActionable(card) && !streaming;
                const p = card.proposal as unknown as Proposal;
                const result = resultOf(card.executed);
                return (
                  <div
                    key={i}
                    id={card.proposalId ? `card-${card.proposalId}` : undefined}
                    className="mt-3 rounded-md border border-[var(--accent)] bg-[var(--surface-raised,rgba(120,160,255,0.06))] p-3"
                  >
                    {card.state === 'done' &&
                    (p.kind === 'accuratebids_quote' ||
                      p.kind === 'accuratebids_invoice' ||
                      p.kind === 'accuratebids_send' ||
                      p.kind === 'accuratebids_contact_patch') ? (
                      // AccurateBids: show the executor's REAL outcome — never a green ✓ for a blocked / failed / unconfirmed send.
                      <div className="flex flex-col gap-1">
                        {result?.outcome === 'succeeded' ? (
                          <p className="text-sm text-[var(--success,#6bbf73)]">{doneLabel(p)}</p>
                        ) : (
                          <p className="text-sm text-[var(--danger,#c37474)]">
                            {result?.outcome === 'ambiguous' ? '⚠ Outcome unconfirmed — check AccurateBids before retrying.' : '✗ Not completed.'}
                          </p>
                        )}
                        {result?.message ? <p className="text-xs text-[var(--muted)]">{result.message}</p> : null}
                      </div>
                    ) : card.state === 'done' ? (
                      <div className="flex flex-col gap-1">
                        <p className="text-sm text-[var(--success,#6bbf73)]">{doneLabel(p, result)}</p>
                        {result?.addedDecisions ? (
                          // The run carries MORE than the card showed: decisions recorded between preparing it and
                          // confirming it were folded in. Say so, or the owner never learns the two differ.
                          <p className="text-xs text-[var(--muted)]">
                            Also included {result.addedDecisions} decision{result.addedDecisions === 1 ? '' : 's'} you recorded after this card was
                            prepared.
                          </p>
                        ) : null}
                        {p.kind === 'github_pr' && result?.prUrl ? (
                          <a
                            href={result.prUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs text-[var(--accent)] underline underline-offset-2 break-all"
                          >
                            {result.prUrl}
                          </a>
                        ) : p.kind === 'github_merge' ? (
                          <div className="flex flex-col gap-0.5 text-xs text-[var(--muted)]">
                            {result?.prUrl ? (
                              <a href={result.prUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--accent)] underline underline-offset-2 break-all">
                                {result.prUrl}
                              </a>
                            ) : null}
                            {result?.mergeCommitSha ? (
                              <span>Merge commit: <span className="font-mono">{result.mergeCommitSha.slice(0, 10)}</span></span>
                            ) : null}
                          </div>
                        ) : p.kind === 'github_rerun' ? (
                          <div className="flex flex-col gap-0.5 text-xs text-[var(--muted)]">
                            {result?.runUrl ? (
                              <a href={result.runUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--accent)] underline underline-offset-2 break-all">
                                {result.runUrl}
                              </a>
                            ) : null}
                            <span>
                              Run {result?.runId ?? p.runId}
                              {result?.attempt ? ` · attempt ${result.attempt}` : ''}
                              {result?.runState ? ` · ${result.runState}` : ''}
                            </span>
                          </div>
                        ) : p.kind === 'github_revert' ? (
                          <div className="flex flex-col gap-0.5 text-xs text-[var(--muted)]">
                            {result?.prUrl ? (
                              <a href={result.prUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--accent)] underline underline-offset-2 break-all">
                                {result.prUrl}
                              </a>
                            ) : null}
                            <span>Reverts <span className="font-mono">{p.targetSha.slice(0, 10)}</span> → <span className="font-mono">{p.expectedBaseBranch}</span></span>
                            {result?.revertCommitSha ? (
                              <span>Revert commit: <span className="font-mono">{result.revertCommitSha.slice(0, 10)}</span></span>
                            ) : null}
                          </div>
                        ) : p.kind === 'supabase_deploy' ? (
                          <div className="flex flex-col gap-0.5 text-xs text-[var(--muted)]">
                            <span>
                              {p.functionSlug} → project {p.projectRef}
                              {result?.version != null ? ` · version ${result.version}` : ''}
                            </span>
                            <span>
                              from <span className="font-mono">{p.sourceRepo}@{p.sourceSha.slice(0, 7)}</span>
                            </span>
                            {result?.contentDigest ? (
                              <span>Source digest: <span className="font-mono">{result.contentDigest.slice(0, 12)}</span></span>
                            ) : null}
                          </div>
                        ) : p.kind === 'vercel_mutation' ? (
                          <div className="flex flex-col gap-0.5 text-xs text-[var(--muted)]">
                            <span>{p.operation} · {p.vercelProjectId}</span>
                            {result?.newDeploymentId ? (
                              <span>New deployment: <span className="font-mono">{result.newDeploymentId}</span> (production unchanged)</span>
                            ) : null}
                            {result?.productionDeploymentId ? (
                              <span>Production now: <span className="font-mono">{result.productionDeploymentId}</span></span>
                            ) : null}
                          </div>
                        ) : null}
                        {card.linkedRun ? (
                          <LinkedRunLine view={card.linkedRun} projectKey={typeof card.proposal.projectKey === 'string' ? card.proposal.projectKey : null} />
                        ) : null}
                      </div>
                    ) : card.state === 'cancelled' ? (
                      <p className="text-sm text-[var(--muted)]">Cancelled — nothing was changed.</p>
                    ) : card.state === 'stale' ? (
                      <p className="text-sm text-[var(--muted)]">
                        No longer valid — {card.error ?? 'things changed since this was proposed'}. Ask Ops Chat for a fresh proposal.
                      </p>
                    ) : card.state === 'unrecorded' || card.state === 'conflict' ? (
                      <div className="flex flex-col gap-1">
                        <p className="text-xs uppercase tracking-wide text-[var(--muted)]">{headerLabel(p)}</p>
                        <p className="text-sm text-[var(--danger,#c37474)]">{card.error ?? RELOAD_TO_SEE_STATE}</p>
                        <button
                          type="button"
                          onClick={() => window.location.reload()}
                          className="self-start rounded-md border border-[var(--border)] px-3 py-1 text-xs text-[var(--muted)] hover:text-[var(--foreground)]"
                        >
                          Reload
                        </button>
                      </div>
                    ) : (
                      <>
                        {card.fromHistory && card.state === 'pending' ? (
                          <p className="mb-1 text-[11px] font-semibold text-[var(--muted)]">Proposed earlier</p>
                        ) : null}
                        <p className="text-xs uppercase tracking-wide text-[var(--muted)]">{headerLabel(p)}</p>

                        {p.kind === 'answer_question' ? (
                          <>
                            <p className="mt-1 text-xs text-[var(--muted)]">Q: {p.question}</p>
                            <p className="mt-2 whitespace-pre-wrap text-sm">{p.answer}</p>
                          </>
                        ) : p.kind === 'decide_approval' ? (
                          <>
                            <p className="mt-1 whitespace-pre-wrap text-sm">{p.summary}</p>
                            {p.content ? <ApprovalContentBlock content={p.content} /> : null}
                            {p.note ? <p className="mt-1 text-xs text-[var(--muted)]">Note: {p.note}</p> : null}
                            {p.decision === 'rejected' && !p.note ? (
                              <p className="mt-1 text-xs text-[var(--danger,#c37474)]">
                                A rejection needs a short rationale — ask Ops Chat to add one.
                              </p>
                            ) : null}
                          </>
                        ) : p.kind === 'dispatch_task' ? (
                          <>
                            <p className="mt-1 text-sm font-semibold">{p.title}</p>
                            {p.updateOf ? (
                              <p data-testid="update-card" className="mt-1 text-xs text-[var(--warning,#d9a441)]">
                                Updates &ldquo;{p.updateOf.taskTitle}&rdquo;: its last result predates {p.updateOf.decisions} of your decision
                                {p.updateOf.decisions === 1 ? '' : 's'}, which are written into this run&rsquo;s instructions below.
                              </p>
                            ) : null}
                            <p className="mt-1 whitespace-pre-wrap text-sm text-[var(--muted)]">{p.instructions}</p>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Run by {p.agentName}
                              {p.reviewerName ? `, reviewed by ${p.reviewerName}` : ''}. Starts an AI run and uses tokens.
                            </p>
                            {p.reviewerAgentId === null ? (
                              <p className="mt-1 text-xs text-[var(--warning,#d9a441)]">
                                No reviewer in this workspace — the result will be an UNREVIEWED DRAFT (not final).
                              </p>
                            ) : null}
                          </>
                        ) : p.kind === 'park_task' ? (
                          <>
                            <p className="mt-1 text-sm font-semibold">{p.title}</p>
                            <p className="mt-1 whitespace-pre-wrap text-sm text-[var(--muted)]">{p.instructions}</p>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Owned by {p.agentName}
                              {p.reviewerName ? `, reviewer ${p.reviewerName}` : ''}. Saved as work to do and NOT started — no AI run, no tokens.
                            </p>
                            <p data-testid="park-card" className="mt-1 text-xs text-[var(--muted)]">
                              It will not start on its own. Ask Ops Chat to start it when you want it done.
                            </p>
                          </>
                        ) : p.kind === 'rerun_task' ? (
                          <p className="mt-1 text-sm">
                            Re-run <span className="font-semibold">{p.taskTitle}</span>. Starts an AI run and uses tokens.
                          </p>
                        ) : p.kind === 'record_decision' ? (
                          <>
                            <p className="mt-1 text-sm font-semibold">{p.title}</p>
                            <p className="mt-1 whitespace-pre-wrap text-sm">{p.statement}</p>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              {p.taskTitle ? (
                                <>For &ldquo;{p.taskTitle}&rdquo;. Every later run of this job will be given it. Uses no tokens.</>
                              ) : (
                                <>
                                  Workspace-wide in {p.workspaceName} &mdash; no job. Every run in this workspace will be given it, including jobs that do not
                                  exist yet. Uses no tokens.
                                </>
                              )}
                            </p>
                          </>
                        ) : p.kind === 'share_repo_files' ? (
                          <>
                            {p.reason ? <p className="mt-1 text-sm">{p.reason}</p> : null}
                            <ul data-testid="share-repo-paths" className="mt-1 list-disc space-y-0.5 pl-4 text-sm">
                              {p.paths.map((path) => (
                                <li key={path} className="font-mono text-xs">
                                  {path}
                                </li>
                              ))}
                            </ul>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Read from {p.repoFullName}@{p.ref} on confirm. Every later run in {p.workspaceName} can read {p.paths.length === 1 ? 'it' : 'them'} as
                              reference material. Uses no tokens.
                            </p>
                          </>
                        ) : p.kind === 'record_batch' ? (
                          <>
                            {p.answers.length > 0 ? (
                              <ul data-testid="batch-answers" className="mt-1 list-disc space-y-1 pl-4 text-sm">
                                {p.answers.map((a) => (
                                  <li key={a.questionId}>
                                    <span className="text-[var(--muted)]">{a.question}</span>
                                    <span className="whitespace-pre-wrap"> → {a.answer}</span>
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                            {p.decisions.length > 0 ? (
                              <ul data-testid="batch-decisions" className="mt-1 list-disc space-y-1 pl-4 text-sm">
                                {p.decisions.map((d, i) => (
                                  <li key={i}>
                                    <span className="font-semibold">{d.title}</span>
                                    <span className="whitespace-pre-wrap">: {d.statement}</span>
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              One tap records all of these together, or none.
                              {p.decisions.length > 0 && p.taskTitle ? <> Decisions apply to &ldquo;{p.taskTitle}&rdquo;.</> : null} Uses no tokens.
                            </p>
                          </>
                        ) : p.kind === 'accept_decisions' ? (
                          <>
                            <ul className="mt-1 list-disc space-y-1 pl-4 text-sm">
                              {p.decisions.map((d) => (
                                <li key={d.decisionId}>
                                  <span className="font-semibold">{d.title}</span>
                                  <span className="whitespace-pre-wrap">: {d.summary}</span>
                                  <span className="text-xs text-[var(--muted)]"> (from &ldquo;{d.taskTitle}&rdquo;)</span>
                                </li>
                              ))}
                            </ul>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Extracted by AI runs. Once accepted, later runs of each task are given them. Uses no tokens.
                            </p>
                          </>
                        ) : p.kind === 'github_pr' ? (
                          <div className="mt-1 flex flex-col gap-0.5 text-sm">
                            <p className="font-semibold">{p.title}</p>
                            <p className="text-xs text-[var(--muted)]">
                              {p.repo} · <span className="font-mono">{p.branch}</span> → <span className="font-mono">{p.baseBranch}</span>
                            </p>
                            <p className="text-xs text-[var(--muted)]">
                              {p.files.length} file{p.files.length === 1 ? '' : 's'}: <span className="font-mono">{p.files.map((f) => f.path).join(', ')}</span>
                            </p>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Risk: {p.riskClass.replace(/_/g, ' ')} · Side effect: opens a pull request (no merge). Rollback: close the PR / delete the branch — the default branch is never written.
                            </p>
                          </div>
                        ) : p.kind === 'github_merge' ? (
                          <div className="mt-1 flex flex-col gap-0.5 text-sm">
                            <p className="font-semibold">Merge pull request #{p.prNumber}</p>
                            <p className="text-xs text-[var(--muted)]">
                              {p.repo} · PR #{p.prNumber} @ <span className="font-mono">{p.expectedHeadSha.slice(0, 7)}</span> → <span className="font-mono">{p.expectedBaseBranch}</span> · {p.mergeMethod}
                            </p>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Risk: {p.riskClass.replace(/_/g, ' ')} · Side effect: lands PR #{p.prNumber} into {p.expectedBaseBranch} (refused unless open, non-draft, exact head, green CI). Rollback: revert the merge commit. Recovery: a server error mid-merge is marked ambiguous for reconciliation — never auto-retried.
                            </p>
                          </div>
                        ) : p.kind === 'github_rerun' ? (
                          <div className="mt-1 flex flex-col gap-0.5 text-sm">
                            <p className="font-semibold">Re-run failed jobs — run {p.runId}</p>
                            <p className="text-xs text-[var(--muted)]">
                              {p.repo} · run {p.runId} · attempt {p.expectedRunAttempt} @ <span className="font-mono">{p.expectedHeadSha.slice(0, 7)}</span>
                            </p>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Risk: {p.riskClass.replace(/_/g, ' ')} · Side effect: starts a fresh CI attempt of the run&apos;s failed jobs (no repo-content change; refused unless the run is completed + failed). Rollback: re-running is idempotent — nothing to undo. Recovery: a server error mid-request is marked ambiguous for reconciliation, never auto-retried.
                            </p>
                          </div>
                        ) : p.kind === 'github_revert' ? (
                          <div className="mt-1 flex flex-col gap-0.5 text-sm">
                            <p className="font-semibold">Revert merged change {p.targetSha.slice(0, 7)}</p>
                            <p className="text-xs text-[var(--muted)]">
                              {p.repo} · reverts <span className="font-mono">{p.targetSha.slice(0, 7)}</span> · new branch <span className="font-mono">{p.revertBranch}</span> → <span className="font-mono">{p.expectedBaseBranch}</span> @ <span className="font-mono">{p.expectedBaseHeadSha.slice(0, 7)}</span>
                            </p>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Risk: {p.riskClass.replace(/_/g, ' ')} · Side effect: opens a pull request that applies the exact inverse of {p.targetSha.slice(0, 7)} on a NEW branch — the default branch is never written (no merge). Refused if the base head moved, the target is unreachable, the change conflicts with later edits (no 3-way merge), it is already reverted, or it touches non-file entries. Rollback: close the PR / delete the branch. Recovery: a branch-created-but-PR-failed outcome is marked ambiguous for reconciliation, never auto-retried.
                            </p>
                          </div>
                        ) : p.kind === 'supabase_deploy' ? (
                          <div className="mt-1 flex flex-col gap-0.5 text-sm">
                            <p className="font-semibold">Deploy edge function “{p.functionSlug}”</p>
                            <p className="text-xs text-[var(--muted)]">
                              project {p.projectRef} · from <span className="font-mono">{p.sourceRepo}@{p.sourceSha.slice(0, 7)}</span> · <span className="font-mono">{p.sourcePath}</span>
                            </p>
                            <p className="text-xs text-[var(--muted)]">
                              entrypoint <span className="font-mono">{p.entrypointPath}</span>
                              {p.importMapPath ? <> · import map <span className="font-mono">{p.importMapPath}</span></> : null} · verify_jwt {p.verifyJwt ? 'on' : 'off'}
                            </p>
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Risk: {p.riskClass.replace(/_/g, ' ')} · Side effect: deploys the function&apos;s exact bytes at that commit SHA to the live project (refused unless the project + repo are linked, the source path has files, and the entrypoint is present). Rollback: redeploy the prior source SHA. Recovery: a server error mid-deploy is marked ambiguous for reconciliation, never auto-retried.
                            </p>
                          </div>
                        ) : p.kind === 'accuratebids_quote' ||
                          p.kind === 'accuratebids_invoice' ||
                          p.kind === 'accuratebids_send' ||
                          p.kind === 'accuratebids_contact_patch' ? (
                          <div className="mt-1 flex flex-col gap-0.5 text-sm">
                            <p className="whitespace-pre-wrap">{p.summary}</p>
                            {p.kind === 'accuratebids_quote' && suggestedCount(p.pricing) > 0 ? <PriceSourcesBlock pricing={p.pricing!} /> : null}
                            {p.content ? <ApprovalContentBlock content={p.content} /> : null}
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              {p.kind === 'accuratebids_contact_patch'
                                ? "Overwrites the customer's email and/or phone on that DRAFT quote — whatever is on it now is replaced, and the Hub cannot show you the current value. Nothing is emailed and the quote stays a draft. Already sent? AccurateBids will refuse it."
                                : p.kind === 'accuratebids_send'
                                ? 'Emails the customer through AccurateBids (its own email with the pay / approve link). Sent at most once — a retry never emails twice.'
                                : p.kind === 'accuratebids_invoice'
                                  ? 'Creates a real unpaid invoice in your AccurateBids account. It is NOT emailed to the customer until you confirm a send. A quote can only be invoiced once.'
                                  : 'Creates a DRAFT quote in your AccurateBids account. Nothing goes to the customer until you send it.'}
                            </p>
                          </div>
                        ) : p.kind === 'vercel_mutation' ? (
                          <div className="mt-1 flex flex-col gap-0.5 text-sm">
                            <p className="font-semibold">
                              Vercel {p.operation} — {p.vercelProjectId}
                            </p>
                            {p.operation === 'redeploy' ? (
                              <p className="text-xs text-[var(--muted)]">
                                from deployment <span className="font-mono">{p.sourceDeploymentId}</span> @ <span className="font-mono">{(p.expectedSourceSha ?? '').slice(0, 7)}</span> · creates a NEW non-production deployment
                              </p>
                            ) : (
                              <p className="text-xs text-[var(--muted)]">
                                to deployment <span className="font-mono">{p.targetDeploymentId}</span> @ <span className="font-mono">{(p.expectedTargetSha ?? '').slice(0, 7)}</span> · replacing production <span className="font-mono">{p.expectedCurrentProductionDeploymentId}</span>
                              </p>
                            )}
                            <p className="mt-1 text-xs text-[var(--muted)]">
                              Risk: {p.riskClass.replace(/_/g, ' ')} · Side effect:{' '}
                              {p.operation === 'redeploy'
                                ? 'creates a new deployment from the exact source (refused unless the source is READY and the SHA matches); production traffic is NOT changed.'
                                : `moves PRODUCTION traffic to the exact target (refused unless it is READY, the SHA matches, and production has not moved since review). Rollback: ${p.operation === 'promote' ? 'promote/rollback the previous deployment back' : 'roll forward to the prior deployment'}.`}{' '}
                              Recovery: a server error mid-operation is marked ambiguous for reconciliation, never auto-retried.
                            </p>
                          </div>
                        ) : null}

                        {card.error ? (
                          <p className="mt-2 text-xs text-[var(--danger,#c37474)]">{card.error}</p>
                        ) : null}
                        {card.state === 'pending' || card.state === 'confirming' ? (
                          <>
                            <div className="mt-3 flex items-center gap-2">
                              <button
                                type="button"
                                disabled={!actionable}
                                onClick={() => void act(m.id, i, 'confirm')}
                                className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-sm font-semibold text-[#0b0e14] hover:bg-[var(--accent-strong)] disabled:opacity-50"
                              >
                                {card.state === 'confirming' ? 'Working…' : confirmLabel(p)}
                              </button>
                              <button
                                type="button"
                                disabled={!actionable}
                                onClick={() => void act(m.id, i, 'cancel')}
                                className="rounded-md border border-[var(--border)] px-3 py-1.5 text-sm text-[var(--muted)] hover:text-[var(--foreground)] disabled:opacity-50"
                              >
                                Cancel
                              </button>
                            </div>
                            {card.state === 'pending' && !card.proposalId ? (
                              <p className="mt-1 text-[11px] text-[var(--muted)]">
                                {streaming ? 'Saving…' : 'This card was not saved and cannot be confirmed — ask again for a fresh one.'}
                              </p>
                            ) : null}
                          </>
                        ) : null}
                      </>
                    )}
                  </div>
                );
              })}

              {m.role === 'assistant' && m.id !== 'opening' && m.status === 'complete' && m.question && m.content.trim().length > 0 ? (
                <CouncilBlock
                  state={m.council}
                  disabled={streaming}
                  onAsk={() => void askCouncil(m.id)}
                  onToggleReviewers={() => toggleReviewers(m.id)}
                />
              ) : null}
            </div>
          </div>
          ),
        )}
        <div ref={bottomRef} />
      </div>

      {/* Only while detached: the way back, so leaving the bottom is never a one-way trip. */}
      {showJump ? (
        <div className="pointer-events-none relative">
          <button
            type="button"
            data-testid="jump-to-latest"
            onClick={jumpToLatest}
            className="pointer-events-auto absolute bottom-1 right-2 rounded-full border border-[var(--border)] bg-[var(--surface-raised,rgba(120,160,255,0.12))] px-3 py-1 text-xs shadow hover:opacity-80"
          >
            ↓ Jump to latest{streaming ? ' (still answering)' : ''}
          </button>
        </div>
      ) : null}

      {pending ? (
        <div role="status" className="rounded-md border border-[var(--accent)] bg-[var(--surface-raised,rgba(120,160,255,0.06))] p-3">
          <p className="text-sm font-semibold">This conversation has an unfinished message.</p>
          <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-xs text-[var(--muted)]">“{pending.content}”</p>
          <p className="mt-1 text-xs text-[var(--muted)]">
            It never got a saved reply. Resume re-sends exactly this message — it shows the reply if one was saved
            meanwhile, otherwise it runs now (uses Anthropic). New messages are paused until it finishes.
          </p>
          <button
            type="button"
            disabled={streaming}
            onClick={() => void resume()}
            className="mt-2 rounded-md bg-[var(--accent)] px-3 py-1.5 text-sm font-semibold text-[#0b0e14] hover:bg-[var(--accent-strong)] disabled:opacity-50"
          >
            {streaming ? 'Resuming…' : 'Resume message'}
          </button>
        </div>
      ) : null}

      {messages.length <= 1 && !pending ? (
        <div className="flex flex-wrap gap-2">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => send(s)}
              disabled={streaming}
              className="rounded-full border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--muted)] hover:border-[var(--accent)] hover:text-[var(--foreground)] disabled:opacity-40"
            >
              {s}
            </button>
          ))}
        </div>
      ) : null}

      {error ? <p className="text-sm text-[var(--danger,#c37474)]">{error}</p> : null}
      {dictation.error || talk.error ? (
        <p data-testid="voice-error" className="text-sm text-[var(--danger,#c37474)]">{dictation.error ?? talk.error}</p>
      ) : null}
      {dictation.interim || talk.interim ? (
        <p data-testid="voice-interim" className="text-sm italic opacity-60">{dictation.interim || talk.interim}</p>
      ) : null}

      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
        className="flex flex-col gap-2"
      >
        <ComposerAttachmentChips
          files={composerFiles}
          disabled={streaming}
          onRemove={(localId) => setComposerFiles((prev) => prev.filter((f) => f.localId !== localId))}
        />
        <textarea
          ref={taRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          rows={2}
          maxLength={OPS_CHAT_MAX_MESSAGE_CHARS}
          placeholder={pending ? 'Resume the unfinished message above to continue…' : 'Ask, answer, approve, or start work — all from here…'}
          className="max-h-80 min-h-[3.5rem] w-full resize-none overflow-y-auto rounded border border-[var(--border)] bg-transparent p-2.5 text-sm leading-relaxed"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
        />
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ATTACHMENT_ACCEPT}
              className="hidden"
              onChange={(e) => {
                void addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              aria-label="Attach files"
              title="Attach PDF, Word, Excel, CSV, text, Markdown, or an image"
              disabled={streaming || !!pending || uploading}
              onClick={() => fileInputRef.current?.click()}
              className="rounded border border-[var(--border)] px-2 py-1 text-sm hover:opacity-80 disabled:opacity-40"
            >
              📎
            </button>
            <input
              ref={cameraInputRef}
              type="file"
              multiple
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                void addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              data-testid="attach-camera"
              aria-label="Take a photo"
              title="Take a photo with the rear camera"
              disabled={streaming || !!pending || uploading}
              onClick={() => cameraInputRef.current?.click()}
              className="rounded border border-[var(--border)] px-2 py-1 text-sm hover:opacity-80 disabled:opacity-40"
            >
              📷
            </button>
            {dictation.supported ? (
              <button
                type="button"
                data-testid="voice-dictate"
                aria-label={dictation.listening ? 'Stop dictating' : 'Dictate a message'}
                aria-pressed={dictation.listening}
                title="Speak your message into the box — you still press Send"
                disabled={streaming || !!pending || handsFree}
                onClick={dictation.toggle}
                className={`rounded border border-[var(--border)] px-2 py-1 text-sm hover:opacity-80 disabled:opacity-40 ${dictation.listening ? 'bg-[var(--danger,#c37474)] text-white' : ''}`}
              >
                🎤
              </button>
            ) : null}
            {talk.supported ? (
              <button
                type="button"
                data-testid="voice-talk"
                aria-pressed={handsFree}
                title="Hands-free: a pause sends what you said, the reply is read aloud, then it listens again. Cards still need a tap."
                disabled={!handsFree && (streaming || !!pending)}
                onClick={() => (handsFree ? stopHandsFree() : startHandsFree())}
                className={`rounded border border-[var(--border)] px-2 py-1 text-sm hover:opacity-80 disabled:opacity-40 ${handsFree ? 'bg-[var(--accent)] text-white' : ''}`}
              >
                {handsFree ? '■ Stop talking' : '🗣 Talk'}
              </button>
            ) : null}
            {streaming ? (
              <button
                type="button"
                data-testid="stop-answer"
                aria-label="Stop this answer"
                title="Stop the answer arriving so you can read what is already there. It may still finish saving on the server."
                onClick={stopAnswer}
                className="rounded border border-[var(--danger,#c37474)] px-2 py-1 text-sm text-[var(--danger,#c37474)] hover:opacity-80"
              >
                ■ Stop
              </button>
            ) : null}
            <span className="text-xs opacity-50">
              {handsFree
                ? talk.listening
                  ? 'Listening… a 3-second pause sends it'
                  : streaming
                    ? 'Answering…'
                    : 'Speaking the reply…'
                : 'Enter to send · Shift+Enter for a new line'}
            </span>
            {input.length >= OPS_CHAT_MESSAGE_COUNTER_FROM ? (
              <span data-testid="message-length" className="text-xs opacity-60">
                {input.length.toLocaleString()} / {OPS_CHAT_MAX_MESSAGE_CHARS.toLocaleString()} characters
                {input.length >= OPS_CHAT_MAX_MESSAGE_CHARS ? ' — attach longer text as a file' : ''}
              </span>
            ) : null}
          </div>
          <button
            type="submit"
            disabled={streaming || !!pending || uploading || (input.trim().length === 0 && readyFiles.length === 0)}
            className="rounded border border-[var(--border)] px-4 py-1.5 text-sm hover:opacity-80 disabled:opacity-40"
          >
            {streaming ? 'Answering…' : 'Send'}
          </button>
        </div>
      </form>
    </div>
      <div className="hidden w-72 shrink-0 xl:block">
        <div className="sticky top-4 h-[calc(100dvh-7rem)]">
          <OpsChatContextPanel panel={panel} usage={conversationUsage} />
        </div>
      </div>
    </div>
  );
}
