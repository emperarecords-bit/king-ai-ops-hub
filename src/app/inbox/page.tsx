import Link from 'next/link';
import { listMyProjectsWithOrgRoles } from '@/domain/auth/guard';
import { ownerInbox } from '@/domain/inbox/inbox';
import { openQuestionsForOwner } from '@/domain/questions/questions';
import { groupOpenQuestions } from '@/domain/questions/grouping';
import { sameSelectionWorkspaces } from '@/domain/questions/same-selection';
import { notificationsForOwner } from '@/domain/notifications/history';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { InboxDecisionForm } from './inbox-decision-form';
import { QuestionAnswerForm } from './question-answer-form';
import { GroupAnswerForm } from './group-answer-form';
import { SameQuestionsPicker } from './same-questions-picker';
import { NotificationReadForm } from './notification-read-form';

const SEVERITY_LABEL: Record<string, string> = {
  critical: 'Critical',
  action_required: 'Needs you',
  warning: 'Warning',
  informational: 'Info',
  success: 'Done',
};

const DELIVERY_LABEL: Record<string, string> = {
  sent: 'Emailed',
  sending: 'Sending…',
  queued: 'Queued',
  failed: 'Email failed',
  ambiguous: 'Email unconfirmed',
  suppressed: 'In-app only',
  canceled: 'Canceled',
};

function utc(d: Date): string {
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * The Owner Inbox (EV-011 follow-up): every pending approval, every business,
 * one stack, oldest first. The owner's day as "things to okay". Each card is
 * decided through the ordinary per-workspace authority path — this page adds
 * visibility, never privilege.
 */
export default async function InboxPage() {
  const { user, projects, orgRoles } = await listMyProjectsWithOrgRoles();
  const inbox = await ownerInbox(user.id, projects, orgRoles);
  const questions = await openQuestionsForOwner(user.id, projects, orgRoles);
  // Display-only: identical (normalized) questions in one workspace collapse into one row.
  const questionGroups = groupOpenQuestions(questions);
  // Owner-confirmed alternative for reworded repeats the strict grouping cannot merge: the owner
  // selects the questions that are the same. Offered per workspace with ≥2 open questions; nothing
  // is merged or stored.
  const sameSelection = sameSelectionWorkspaces(questions);
  const notifications = await notificationsForOwner(user.id, projects, orgRoles);
  const unreadCount = notifications.filter((n) => !n.read).length;

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-6">
      <PageHeader
        title="Inbox"
        subtitle={
          inbox.items.length === 0 && questions.length === 0
            ? `Nothing needs you — checked ${inbox.workspacesChecked} businesses.`
            : `${inbox.items.length} decision${inbox.items.length === 1 ? '' : 's'} · ${questions.length} question${questions.length === 1 ? '' : 's'}${questionGroups.length < questions.length ? ` (${questionGroups.length} distinct)` : ''} for you.`
        }
      />
      <div className="flex gap-4 text-sm">
        <Link href="/projects" className="underline opacity-70 hover:opacity-100">
          ← Morning Briefing
        </Link>
        <Link href="/ops" className="underline opacity-70 hover:opacity-100">
          Ops Chat →
        </Link>
      </div>

      {questions.length > 0 ? (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-[var(--muted)]">
            Questions for you — your answer becomes that business&apos;s knowledge
          </h2>
          {sameSelection.map((w) => (
            <Card key={`same:${w.projectKey}`}>
              <SameQuestionsPicker
                projectKey={w.projectKey}
                workspaceName={w.workspaceName}
                questions={w.questions.map((q) => ({
                  questionId: q.questionId,
                  question: q.question,
                  askedBy: q.askedBy,
                  createdAt: q.createdAt.toISOString(),
                }))}
              />
            </Card>
          ))}
          {questionGroups.map((g) =>
            g.count === 1 ? (
              <Card key={g.groupKey}>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                    <span className="rounded bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--foreground)]">
                      {g.workspaceName}
                    </span>
                    {g.askedBy[0] ? <span>asked by {g.askedBy[0]}</span> : null}
                    <span>· {utc(g.oldestAt)} UTC</span>
                  </div>
                  <p className="text-sm font-semibold">{g.question}</p>
                  <QuestionAnswerForm projectKey={g.projectKey} questionId={g.questions[0]!.questionId} />
                </div>
              </Card>
            ) : (
              <Card key={g.groupKey}>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                    <span className="rounded bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--foreground)]">
                      {g.workspaceName}
                    </span>
                    <span className="rounded border border-[var(--border)] px-2 py-0.5">asked {g.count}×</span>
                    {g.askedBy.length > 0 ? <span>by {g.askedBy.join(', ')}</span> : null}
                    <span>
                      · first {utc(g.oldestAt)} · latest {utc(g.newestAt)} UTC
                    </span>
                  </div>
                  <p className="text-sm font-semibold">{g.question}</p>
                  <GroupAnswerForm projectKey={g.projectKey} questionIds={g.questions.map((q) => q.questionId)} />
                  <details className="text-sm">
                    <summary className="cursor-pointer text-xs text-[var(--muted)]">
                      Show the {g.count} individual questions — answer or dismiss each on its own
                    </summary>
                    <div className="mt-2 space-y-3 border-l border-[var(--border)] pl-3">
                      {g.questions.map((q) => (
                        <div key={q.questionId} className="space-y-1.5">
                          <div className="text-xs text-[var(--muted)]">
                            {q.askedBy ? `asked by ${q.askedBy} · ` : ''}
                            {utc(q.createdAt)} UTC
                          </div>
                          <p className="text-sm">{q.question}</p>
                          <QuestionAnswerForm projectKey={q.projectKey} questionId={q.questionId} />
                        </div>
                      ))}
                    </div>
                  </details>
                </div>
              </Card>
            ),
          )}
        </section>
      ) : null}

      {inbox.items.length === 0 && questions.length === 0 ? (
        <EmptyState>
          All clear. When an employee proposes something consequential — or needs a fact only you can supply —
          it appears here and waits for you.
        </EmptyState>
      ) : (
        inbox.items.map((item) => (
          <Card key={item.approvalId}>
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                <span className="rounded bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--foreground)]">
                  {item.workspaceName}
                </span>
                <span className="rounded border border-[var(--border)] px-2 py-0.5">{item.actionType}</span>
                {item.employeeName ? <span>from {item.employeeName}</span> : null}
                <span>· waiting since {item.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC</span>
              </div>
              <div className="text-sm font-semibold">
                <Link href={`/p/${item.projectKey}/approvals/${item.approvalId}`} className="hover:underline">
                  {item.summary}
                </Link>
              </div>
              <div className="text-xs text-[var(--muted)]">
                Task:{' '}
                <Link href={`/p/${item.projectKey}/tasks/${item.taskId}`} className="underline">
                  {item.taskTitle}
                </Link>
              </div>
              <InboxDecisionForm projectKey={item.projectKey} approvalId={item.approvalId} />
            </div>
          </Card>
        ))
      )}

      {notifications.length > 0 ? (
        <section className="space-y-3 pt-2">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-[var(--muted)]">
              Recent notifications{unreadCount > 0 ? ` — ${unreadCount} unread` : ''}
            </h2>
            <Link href="/settings/notifications" className="text-xs underline opacity-70 hover:opacity-100">
              Notification settings
            </Link>
          </div>
          {notifications.map((n) => (
            <Card key={n.notificationId}>
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                  <span className="rounded bg-[var(--surface-raised)] px-2 py-0.5 text-[var(--foreground)]">
                    {n.workspaceName}
                  </span>
                  <span className="rounded border border-[var(--border)] px-2 py-0.5">
                    {SEVERITY_LABEL[n.severity] ?? n.severity}
                  </span>
                  {n.deliveryStatus ? (
                    <span className="rounded border border-[var(--border)] px-2 py-0.5" title={n.deliveryResultCode ?? undefined}>
                      {DELIVERY_LABEL[n.deliveryStatus] ?? n.deliveryStatus}
                    </span>
                  ) : null}
                  {!n.read ? <span className="text-[var(--accent)]">● new</span> : null}
                  <span>· {n.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC</span>
                </div>
                <p className={`text-sm ${n.read ? 'opacity-70' : 'font-semibold'}`}>{n.title}</p>
                {n.body && n.body !== n.title ? (
                  <p className="text-xs text-[var(--muted)]">{n.body}</p>
                ) : null}
                {!n.read ? (
                  <div className="pt-0.5">
                    <NotificationReadForm projectKey={n.projectKey} notificationId={n.notificationId} />
                  </div>
                ) : null}
              </div>
            </Card>
          ))}
        </section>
      ) : null}
    </div>
  );
}
