-- ---------------------------------------------------------------------------
-- Row-Level Security, append-only triggers, and the runtime roles.
--
-- Applied by scripts/migrate.ts AFTER the Drizzle-generated DDL. Idempotent:
-- safe to re-run on every migrate.
--
-- Role model (O-22, SECURITY.md T1/T5):
--   * MIGRATION role (king / your managed-PG owner): DDL, policies, table
--     ownership. Runs migrations. NEVER used by the web or worker process.
--   * app_server: the runtime role. NOSUPERUSER, NOBYPASSRLS, owns nothing.
--     The web process, the worker, and every background job connect as this.
--   * app_system: NOLOGIN, BYPASSRLS. Owns only the SECURITY DEFINER queue-
--     dispatch functions below. It cannot log in; app_server reaches its
--     narrow, audited elevation solely by EXECUTE on those functions. This is
--     how a worker claims a job across workspaces without app_server itself
--     holding BYPASSRLS.
--
-- Tenant contract:
--   * withTenant() stamps app.user_id / app.org_id / app.project_id as
--     transaction-local GUCs (SET LOCAL semantics via set_config(...,true)),
--     so nothing leaks across pooled connections. Policies read them via the
--     app.current_*() helpers, which return NULL when unset → fail closed.
--   * Tenant tables: single-table predicate on (org_id, project_id).
--   * Navigation tables (organizations, memberships, projects, project_members)
--     key off membership so the pre-tenant bootstrap works with only
--     app.user_id set (withUser). They never expose a tenant the user is not a
--     member of.
--   * messages + audit_logs: UPDATE/DELETE raise, always, for every role.
-- ---------------------------------------------------------------------------

-- Helper functions -----------------------------------------------------------

create schema if not exists app;

create or replace function app.current_user_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

create or replace function app.current_org_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.org_id', true), '')::uuid
$$;

create or replace function app.current_project_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.project_id', true), '')::uuid
$$;

-- Membership predicates used INSIDE the navigation-table policies. They must be
-- SECURITY DEFINER (owned by the BYPASSRLS app_system, set below) so their
-- internal reads of memberships/project_members do NOT re-enter those tables'
-- own RLS policies — otherwise a policy that queries its own table recurses
-- infinitely. This latent trap only surfaces once the app connects as a
-- non-superuser (O-22); under the dev superuser RLS was never evaluated.
create or replace function app.is_org_member(p_org uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from memberships
    where org_id = p_org and user_id = app.current_user_id()
  )
$$;

create or replace function app.is_project_member(p_project uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from project_members
    where project_id = p_project and user_id = app.current_user_id()
  )
$$;

-- Runtime roles --------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_server') then
    create role app_server login password 'app_server_dev_only' nosuperuser nobypassrls;
  end if;
  -- Defensive: a role someone created by hand must not carry bypass/superuser.
  alter role app_server nosuperuser nobypassrls nocreatedb nocreaterole;

  if not exists (select 1 from pg_roles where rolname = 'app_system') then
    create role app_system nologin nosuperuser bypassrls;
  end if;
  alter role app_system nologin nosuperuser bypassrls;
end
$$;

grant usage on schema public to app_server;
grant usage on schema app to app_server;

-- Table privileges: deliberately NOT "grant all".
grant select, insert, update on
  organizations, memberships, projects, project_members,
  agents, departments, project_context_items, integration_secrets,
  tasks, runs, run_steps, artifacts, approvals,
  objectives, milestones, knowledge_items, task_schedules,
  documents, document_versions, document_chunks, document_version_tombstones, object_cleanup_operations, document_purge_operations, run_document_versions, task_dependencies, decisions, decision_injections, knowledge_injections, knowledge_sources, knowledge_verification_events, knowledge_disclosure_grants, document_disclosure_grants, knowledge_proposals, ai_operations, run_jobs, document_jobs,
  work_items,
  instruments, watchlists, watchlist_items, market_quotes, research_notes, trade_theses, paper_portfolios, paper_positions, paper_orders, paper_fills, risk_limits, restricted_symbols, risk_checks, kill_switches,
  usage_events, spend_limits, rate_limit_buckets, profiles
to app_server;

-- Re-index replaces a document's chunks wholesale, so chunks and documents
-- both need DELETE. The `search` tsvector is generated, never written directly.
-- app_server deliberately has NO delete on document_versions or
-- document_disclosure_grants: immutable version rows (and their disclosure grants)
-- may be removed ONLY through the admin-authorized document PURGE, which runs as a
-- dedicated least-privilege `purge_agent` role on a separate connection (below).
grant delete on
  rate_limit_buckets, integration_secrets, project_context_items,
  documents, document_chunks, task_dependencies, run_jobs, document_jobs,
  -- Trading: only the mutable curation lists are deletable; orders/fills/positions/risk_checks are never hard-deleted.
  watchlists, watchlist_items, restricted_symbols
to app_server;
-- Belt: revoke any previously-granted delete on immutable version rows from app_server. Purge is the ONLY
-- deletion path for these, and it runs as purge_agent (below) — app_server must never delete them directly.
revoke delete on document_versions, document_disclosure_grants from app_server;

-- Append-only tables: INSERT and SELECT only. No UPDATE grant at all.
grant select, insert on messages, audit_logs to app_server;

grant usage on all sequences in schema public to app_server;

-- purge_agent (O-23 document purge) -----------------------------------------
-- A dedicated least-privilege role for the DATABASE-authoritative document purge
-- ONLY. It is NOSUPERUSER + NOBYPASSRLS (every statement is still tenant-scoped by
-- the same RLS policies), has NO schema/role/DDL rights, and — critically — is
-- NOT granted to app_server, so ordinary application code (which connects as
-- app_server) can never assume it. The purge execution path uses a SEPARATE
-- connection as this role; app_server has no delete on immutable version rows, so
-- a version can only be deleted through the admin-authorized, quarantined,
-- retention-elapsed, exact-state-verified purge lifecycle that runs here.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'purge_agent') then
    create role purge_agent login password 'purge_agent_dev_only' nosuperuser nobypassrls;
  end if;
  alter role purge_agent nosuperuser nobypassrls nocreatedb nocreaterole;
end
$$;

grant usage on schema public to purge_agent;
grant usage on schema app to purge_agent;
grant execute on function app.current_user_id(), app.current_org_id(), app.current_project_id() to purge_agent;
-- Reads for the final reference-closure + exact-state re-checks inside the purge txn.
grant select on
  documents, document_versions, document_chunks, document_disclosure_grants, document_jobs,
  document_version_tombstones, document_purge_operations, knowledge_sources, run_document_versions, runs, object_cleanup_operations
to purge_agent;
-- The exact writes the purge lifecycle performs — and nothing else.
grant insert on document_version_tombstones to purge_agent;
grant select, insert on audit_logs to purge_agent; -- append-only (trigger forbids update/delete for every role); SELECT for the hash-chain head
grant update on document_purge_operations, document_version_tombstones to purge_agent;
grant delete on
  document_chunks, document_jobs, document_disclosure_grants, document_versions, documents
to purge_agent;
grant usage on all sequences in schema public to purge_agent;

-- app_system owns the dispatch functions and touches only the queue + the
-- identity columns those functions read. It has BYPASSRLS, so it still needs
-- explicit table privileges (bypass affects row filtering, not GRANTs).
grant usage on schema public to app_system;
grant usage on schema app to app_system;  -- the definer fns call app.current_*()
grant select, update on run_jobs, document_jobs to app_system;
grant select on task_schedules to app_system;  -- the standing-tick dispatcher
-- Profile adoption (app.adopt_placeholder_profile) reassigns a seed
-- placeholder's rows to the real auth user — a cross-identity provisioning step
-- confined to that one fixed function body.
grant select, insert, update, delete on profiles to app_system;
grant select, update on tasks, project_members, memberships, project_context_items, approvals to app_system;

-- Append-only enforcement ----------------------------------------------------
-- Belt (no UPDATE grant) and braces (trigger), because a future GRANT ALL
-- should not silently make history mutable.

create or replace function app.forbid_mutation() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only: % blocked (row id %)',
    tg_table_name, tg_op, coalesce(old.id::text, '?')
    using errcode = 'raise_exception';
end
$$;

-- HUB-006 correction 1: a redacted, searchable representation of an audit detail payload. Free-text audit
-- search matches over THIS, never the raw detail, so a stored secret VALUE can never influence a match,
-- a count, or the empty-result signal. Secret-bearing KEYS (case-insensitive, at any nesting depth) have
-- their values replaced with '[redacted]' before matching; key NAMES and non-sensitive values remain
-- searchable. The deny-list mirrors the app-layer redactAuditDetail() so display and search agree.
create or replace function app.redact_audit_detail(v jsonb) returns jsonb
language plpgsql immutable parallel safe as $$
declare
  result jsonb;
  k text;
  val jsonb;
begin
  if v is null then return v; end if;
  if jsonb_typeof(v) = 'object' then
    result := '{}'::jsonb;
    for k, val in select * from jsonb_each(v) loop
      if k ~* '(secret|token|password|passwd|api[_-]?key|authorization|credential|private[_-]?key|access[_-]?key|client[_-]?secret|bearer)' then
        result := result || jsonb_build_object(k, '[redacted]');
      else
        result := result || jsonb_build_object(k, app.redact_audit_detail(val));
      end if;
    end loop;
    return result;
  elsif jsonb_typeof(v) = 'array' then
    select coalesce(jsonb_agg(app.redact_audit_detail(e)), '[]'::jsonb) into result from jsonb_array_elements(v) e;
    return result;
  else
    return v;
  end if;
end
$$;
grant execute on function app.redact_audit_detail(jsonb) to app_server, purge_agent;

drop trigger if exists messages_append_only on messages;
create trigger messages_append_only
  before update or delete on messages
  for each row execute function app.forbid_mutation();

drop trigger if exists audit_logs_append_only on audit_logs;
create trigger audit_logs_append_only
  before update or delete on audit_logs
  for each row execute function app.forbid_mutation();

-- Knowledge support-judgment events are append-only: a later resolution failure must never rewrite a
-- historical judgment.
drop trigger if exists knowledge_verification_events_append_only on knowledge_verification_events;
create trigger knowledge_verification_events_append_only
  before update or delete on knowledge_verification_events
  for each row execute function app.forbid_mutation();

-- Hub P1d run execution checkpoints — tenant RLS (org_id, project_id) + append-only, applied in ONE guarded
-- block so rls.sql stays resilient when it is run against a database that has not yet applied migration 0056
-- (the incremental-bootstrap path applies the CURRENT rls.sql against the penultimate schema). On a real,
-- fully-migrated database the table always exists, so every statement below runs. Posture matches messages:
-- INSERT/SELECT only (no UPDATE grant) + a trigger that blocks UPDATE/DELETE for every role — a checkpoint
-- records what a run's step produced and must never be rewritten or deleted (a re-attempt appends under a new
-- execution_attempt_id). Does not weaken any existing policy; it only adds this table's.
do $$
begin
  if to_regclass('public.run_execution_checkpoints') is not null then
    grant select, insert on run_execution_checkpoints to app_server;
    alter table run_execution_checkpoints enable row level security;
    alter table run_execution_checkpoints force row level security;
    drop policy if exists run_execution_checkpoints_tenant on run_execution_checkpoints;
    create policy run_execution_checkpoints_tenant on run_execution_checkpoints
      using (org_id = app.current_org_id() and project_id = app.current_project_id())
      with check (org_id = app.current_org_id() and project_id = app.current_project_id());
    drop trigger if exists run_execution_checkpoints_append_only on run_execution_checkpoints;
    create trigger run_execution_checkpoints_append_only
      before update or delete on run_execution_checkpoints
      for each row execute function app.forbid_mutation();
  end if;
end
$$;

-- Document VERSIONS are immutable evidence (Documents increment 1). The content-identity facts can
-- NEVER change after insert; the only permitted mutation is the one-way index transition pending →
-- indexed | failed (setting indexed_at / error_message). This is the hard backstop under the narrow
-- version service — ordinary code cannot rewrite an established version, nor return it to pending.
create or replace function app.document_version_guard()
returns trigger as $$
begin
  if NEW.sha256 is distinct from OLD.sha256
     or NEW.size_bytes is distinct from OLD.size_bytes
     or NEW.document_id is distinct from OLD.document_id
     or NEW.org_id is distinct from OLD.org_id
     or NEW.project_id is distinct from OLD.project_id
     or NEW.object_key is distinct from OLD.object_key
     or NEW.mime_type is distinct from OLD.mime_type
     or NEW.content_fidelity is distinct from OLD.content_fidelity
     or NEW.disclosure_snapshot is distinct from OLD.disclosure_snapshot
     or NEW.source_revision_id is distinct from OLD.source_revision_id
     or NEW.source_modified_at is distinct from OLD.source_modified_at
     or NEW.parser_version is distinct from OLD.parser_version
     or NEW.ingestion_operation_id is distinct from OLD.ingestion_operation_id
     or NEW.created_at is distinct from OLD.created_at then
    raise exception 'document_versions: immutable version facts cannot be changed (id=%)', OLD.id;
  end if;
  if OLD.index_status <> 'pending' and NEW.index_status is distinct from OLD.index_status then
    raise exception 'document_versions: index status is terminal once set (id=%)', OLD.id;
  end if;
  return NEW;
end;
$$ language plpgsql;

drop trigger if exists document_versions_immutable on document_versions;
create trigger document_versions_immutable
  before update on document_versions
  for each row execute function app.document_version_guard();

-- Content-fidelity consistency: byte_exact must have a retained object key. (Hash verification is a
-- service-level check on the bytes; this guards the simple nullability relationship at the DB.)
alter table document_versions drop constraint if exists document_versions_byte_exact_has_object;
alter table document_versions
  add constraint document_versions_byte_exact_has_object
  check (content_fidelity <> 'byte_exact' or object_key is not null);

-- Queue-dispatch functions (O-22) --------------------------------------------
-- The worker must claim/scan run_jobs ACROSS workspaces (it does not yet know
-- whose job is next). That single cross-tenant step is the only thing that
-- cannot run under a per-tenant GUC, so it is confined to these SECURITY
-- DEFINER functions owned by app_system (BYPASSRLS). Everything the worker
-- does AFTER a claim — executing the run, writing runs/steps/audit — happens
-- under withTenant() with RLS fully enforced. app_server can ONLY do what
-- these functions expose; it never gains general cross-tenant read.
--
-- `set search_path` is pinned so a malicious search_path cannot redirect the
-- table references inside a definer function.

create or replace function app.claim_next_run_job(p_lease_ms bigint)
returns table (
  job_id uuid, task_id uuid, org_id uuid, project_id uuid,
  created_by uuid, project_role text
)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v run_jobs;
begin
  update run_jobs j
     set status = 'running',
         attempts = j.attempts + 1,
         leased_until = now() + make_interval(secs => p_lease_ms / 1000.0),
         -- Hub P1d: stamp a liveness beat at claim. Stage 2 renews it during the run.
         heartbeat_at = now(),
         updated_at = now()
   where j.id = (
     select rj.id from run_jobs rj
      where rj.status = 'queued'
         or (rj.status = 'running' and rj.leased_until < now())
      order by rj.created_at
      for update skip locked
      limit 1
   )
  returning j.* into v;

  if not found then
    return;
  end if;

  job_id := v.id;
  task_id := v.task_id;
  org_id := v.org_id;
  project_id := v.project_id;
  select t.created_by into created_by from tasks t where t.id = v.task_id;
  select pm.role into project_role
    from project_members pm
   where pm.project_id = v.project_id and pm.user_id = created_by
   limit 1;
  return next;
end
$$;

create or replace function app.claim_run_job_for_task(
  p_task uuid, p_org uuid, p_project uuid, p_lease_ms bigint
)
returns table (
  job_id uuid, task_id uuid, org_id uuid, project_id uuid,
  created_by uuid, project_role text
)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v run_jobs;
begin
  update run_jobs j
     set status = 'running',
         attempts = j.attempts + 1,
         leased_until = now() + make_interval(secs => p_lease_ms / 1000.0),
         -- Hub P1d: stamp a liveness beat at claim. Stage 2 renews it during the run.
         heartbeat_at = now(),
         updated_at = now()
   where j.id = (
     select rj.id from run_jobs rj
      where rj.task_id = p_task and rj.org_id = p_org and rj.project_id = p_project
        and (rj.status = 'queued' or (rj.status = 'running' and rj.leased_until < now()))
      for update skip locked
      limit 1
   )
  returning j.* into v;

  if not found then
    return;
  end if;

  job_id := v.id;
  task_id := v.task_id;
  org_id := v.org_id;
  project_id := v.project_id;
  select t.created_by into created_by from tasks t where t.id = v.task_id;
  select pm.role into project_role
    from project_members pm
   where pm.project_id = v.project_id and pm.user_id = created_by
   limit 1;
  return next;
end
$$;

create or replace function app.list_stale_run_jobs()
returns table (
  job_id uuid, task_id uuid, org_id uuid, project_id uuid,
  task_status text, created_by uuid, project_role text
)
language sql security definer set search_path = public, pg_temp as $$
  select j.id, j.task_id, j.org_id, j.project_id,
         t.status, t.created_by,
         (select pm.role from project_members pm
           where pm.project_id = j.project_id and pm.user_id = t.created_by limit 1)
  from run_jobs j
  left join tasks t on t.id = j.task_id
  where j.status = 'running'
    and (j.leased_until < now() or j.leased_until is null)
$$;

create or replace function app.finish_run_job(p_id uuid, p_status text, p_error text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update run_jobs
     set status = p_status::run_job_status,
         last_error = left(p_error, 500),
         updated_at = now()
   where id = p_id;
end
$$;

create or replace function app.requeue_run_job(p_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update run_jobs
     set status = 'queued', leased_until = null, updated_at = now()
   where id = p_id;
end
$$;

-- Hub P1d — the lease OWNERSHIP token is the job's `attempts` counter (exact integer, no timestamp-precision
-- pitfalls). A claim/reclaim increments it, so a superseded worker's token no longer matches. app_server has
-- no direct cross-tenant read of run_jobs, so the worker reads its token through this definer right after a
-- claim.
create or replace function app.run_job_attempt(p_id uuid)
returns int language sql security definer set search_path = public, pg_temp as $$
  select attempts from run_jobs where id = p_id;
$$;

-- Hub P1d — renew the lease + liveness heartbeat IFF this worker still owns the job: it is still `running`
-- AND its `attempts` token is unchanged (not reclaimed). Returns true when ownership held (lease extended),
-- false once another worker reclaimed it. Used by the runner to re-confirm ownership before every provider
-- dispatch and before the terminal finalize commit, so a stale worker can never overwrite the winner.
create or replace function app.renew_run_job_lease(p_id uuid, p_attempt int, p_lease_ms bigint)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update run_jobs
     set leased_until = now() + make_interval(secs => p_lease_ms / 1000.0),
         heartbeat_at = now(),
         updated_at = now()
   where id = p_id and status = 'running' and attempts = p_attempt;
  return found;
end
$$;

-- Document-indexing dispatch (O-23): the worker claims document_jobs across
-- workspaces exactly like run_jobs. Same SECURITY DEFINER pattern; indexing then
-- runs under withTenant() with the job's persisted (org, project).
create or replace function app.claim_next_document_job(p_lease_ms bigint)
returns table (
  job_id uuid, document_id uuid, org_id uuid, project_id uuid,
  created_by uuid, project_role text
)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v document_jobs;
begin
  update document_jobs j
     set status = 'running',
         attempts = j.attempts + 1,
         leased_until = now() + make_interval(secs => p_lease_ms / 1000.0),
         updated_at = now()
   where j.id = (
     select dj.id from document_jobs dj
      where dj.status = 'queued'
         or (dj.status = 'running' and dj.leased_until < now())
      order by dj.created_at
      for update skip locked
      limit 1
   )
  returning j.* into v;
  if not found then return; end if;
  job_id := v.id; document_id := v.document_id;
  org_id := v.org_id; project_id := v.project_id;
  -- No per-user identity: indexing is a system operation scoped by (org,project);
  -- created_by/project_role are returned null and the worker uses a system ctx.
  created_by := null; project_role := null;
  return next;
end
$$;

create or replace function app.finish_document_job(p_id uuid, p_status text, p_error text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update document_jobs
     set status = p_status::document_job_status,
         last_error = left(p_error, 500),
         updated_at = now()
   where id = p_id;
end
$$;

create or replace function app.requeue_document_job(p_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update document_jobs
     set status = 'queued', leased_until = null, updated_at = now()
   where id = p_id;
end
$$;

create or replace function app.list_stale_document_jobs()
returns table (job_id uuid, document_id uuid, org_id uuid, project_id uuid)
language sql security definer set search_path = public, pg_temp as $$
  select j.id, j.document_id, j.org_id, j.project_id
  from document_jobs j
  where j.status = 'running' and (j.leased_until < now() or j.leased_until is null)
$$;

-- Standing-work dispatch (O-22): the hourly tick scans task_schedules ACROSS
-- workspaces to find due ones — the same cross-tenant step as the run worker.
-- Returns only the identity tuple + author role; the tick then reads each full
-- schedule row and does all writes UNDER withTenant(), RLS enforced.
create or replace function app.list_due_schedules(p_now timestamptz)
returns table (
  schedule_id uuid, org_id uuid, project_id uuid, created_by uuid, project_role text
)
language sql security definer set search_path = public, pg_temp as $$
  select s.id, s.org_id, s.project_id, s.created_by,
         (select pm.role from project_members pm
           where pm.project_id = s.project_id and pm.user_id = s.created_by limit 1)
  from task_schedules s
  where s.enabled = true and s.next_run_at <= p_now
$$;

-- Owner Notifications (0078): capture runs in the RUN AUTHOR's (or system runner's) tenant tx, but a
-- notification's recipient is the workspace OWNER — a different user the author's RLS context cannot read.
-- This definer resolves the org owner's user id so enqueue can stamp recipient_user_id without a cross-user
-- read. Returns NULL when an org has no owner membership (enqueue then skips — a notification never fails a run).
--
-- Recipient-selection invariant: an org is provisioned with exactly ONE owner membership (projects/provision.ts),
-- but the schema does not FORBID a second owner being added later, so this selection is made TOTALLY DETERMINISTIC
-- rather than relying on unordered selection: the EARLIEST-created owner, ties broken by the lowest user_id. The
-- same (org_id, owner-set) therefore always yields the same recipient across calls, snapshots, and worker restarts.
create or replace function app.org_owner_user_id(p_org_id uuid)
returns uuid
language sql security definer set search_path = public, pg_temp as $$
  select m.user_id from memberships m
   where m.org_id = p_org_id and m.role = 'owner'
   order by m.created_at asc, m.user_id asc
   limit 1
$$;

-- Owner Notifications delivery (v1 PR2): the worker scans pending notifications ACROSS workspaces, the same
-- cross-tenant step the run/standing dispatchers make. app_server has no cross-tenant read, so these definer
-- functions return only the identity + render fields; the worker then does all writes UNDER withUser(recipient),
-- RLS enforced. They are language plpgsql (late-binding) so the incremental-bootstrap test — which applies the
-- CURRENT rls.sql to the PENULTIMATE schema, before the notification tables exist — tolerates their absence; a
-- call against a missing table would error, but they are simply never called there.

-- Immediate events not yet placed into any outbound message. The router sends (or quiet-hours-defers by leaving
-- them pending, or suppresses) each. An event with a message_events row is already handled and never reappears.
create or replace function app.list_pending_immediate_notifications(p_now timestamptz, p_limit int)
returns table (event_id uuid, org_id uuid, project_id uuid, recipient_user_id uuid, severity text, title text, body text)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  return query
    select e.id, e.org_id, e.project_id, e.recipient_user_id, e.severity::text, e.title, e.body
    from notification_events e
    where e.routing = 'immediate'
      and not exists (select 1 from notification_message_events me where me.event_id = e.id)
    order by e.created_at asc
    limit p_limit;
end
$$;

-- Users whose digest is due: a preferences row with at least one digest time and next_digest_at in the past.
create or replace function app.list_due_digest_users(p_now timestamptz, p_limit int)
returns table (user_id uuid)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  return query
    select p.user_id
    from notification_preferences p
    where array_length(p.digest_times_local, 1) >= 1
      and p.next_digest_at is not null
      and p.next_digest_at <= p_now
    order by p.next_digest_at asc
    limit p_limit;
end
$$;

-- A recipient's digest-routed events not yet placed into any message (the batch contents for their next digest).
create or replace function app.list_pending_digest_events(p_recipient uuid, p_limit int)
returns table (event_id uuid, org_id uuid, project_id uuid, severity text, title text, body text, created_at timestamptz)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  return query
    select e.id, e.org_id, e.project_id, e.severity::text, e.title, e.body, e.created_at
    from notification_events e
    where e.recipient_user_id = p_recipient
      and e.routing = 'digest'
      and not exists (select 1 from notification_message_events me where me.event_id = e.id)
    order by e.created_at asc
    limit p_limit;
end
$$;

-- Worker/queue health (O-22): the /api/health worker-liveness signal counts
-- run_jobs across tenants. app_server has no cross-tenant read, so this fixed
-- aggregate (no row data) is exposed as a definer function instead.
create or replace function app.run_jobs_health()
returns table (queued bigint, recent bigint)
language sql security definer set search_path = public, pg_temp as $$
  select
    count(*) filter (where status = 'queued'),
    count(*) filter (where updated_at > now() - interval '5 minutes')
  from run_jobs
$$;

-- Profile adoption (Sprint 1 issue #2, now app_server-safe). The seed may hold a
-- placeholder profile (random id) carrying the owner's memberships so their
-- workspaces exist before first sign-up. First real sign-in arrives with the
-- SAME email under the auth id; we must move the placeholder's references to
-- the auth id and drop it. This is a cross-identity write — impossible under a
-- per-user RLS context — so it lives in one fixed SECURITY DEFINER body.
-- Returns: 'relinked' | 'conflict' | 'upserted' (the caller logs).
create or replace function app.adopt_placeholder_profile(
  p_auth_id uuid, p_email text, p_display text
) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_placeholder uuid;
  v_self_exists boolean;
begin
  select id into v_placeholder from profiles where email = p_email limit 1;
  select exists (select 1 from profiles where id = p_auth_id) into v_self_exists;

  if v_placeholder is not null and v_placeholder <> p_auth_id then
    if v_self_exists then
      -- Two REAL histories (auth profile under an old email + another profile
      -- holding this email). Merging implicitly is unsafe — surface it.
      return 'conflict';
    end if;
    -- Temporary unique email so the real one can move over afterwards.
    insert into profiles (id, email, display_name)
      values (p_auth_id, 'relinking-' || p_auth_id::text || '@invalid.local', p_display);
    update memberships          set user_id    = p_auth_id where user_id    = v_placeholder;
    update project_members      set user_id    = p_auth_id where user_id    = v_placeholder;
    update project_context_items set created_by = p_auth_id where created_by = v_placeholder;
    update tasks                set created_by  = p_auth_id where created_by  = v_placeholder;
    update approvals            set decided_by  = p_auth_id where decided_by  = v_placeholder;
    delete from profiles where id = v_placeholder;
    update profiles set email = p_email, updated_at = now() where id = p_auth_id;
    return 'relinked';
  end if;

  insert into profiles (id, email, display_name) values (p_auth_id, p_email, p_display)
    on conflict (id) do update set email = excluded.email, updated_at = now();
  return 'upserted';
end
$$;

-- Own the dispatch functions with app_system (BYPASSRLS) and expose them to the
-- runtime role by EXECUTE only. create-or-replace preserves an existing owner,
-- but reassert every run so a first-time create is corrected too.
do $$
declare fn text;
begin
  foreach fn in array array[
    'app.claim_next_run_job(bigint)',
    'app.claim_run_job_for_task(uuid, uuid, uuid, bigint)',
    'app.list_stale_run_jobs()',
    'app.finish_run_job(uuid, text, text)',
    'app.requeue_run_job(uuid)',
    'app.run_job_attempt(uuid)',
    'app.renew_run_job_lease(uuid, int, bigint)',
    'app.claim_next_document_job(bigint)',
    'app.finish_document_job(uuid, text, text)',
    'app.requeue_document_job(uuid)',
    'app.list_stale_document_jobs()',
    'app.list_due_schedules(timestamptz)',
    'app.org_owner_user_id(uuid)',
    'app.list_pending_immediate_notifications(timestamptz, int)',
    'app.list_due_digest_users(timestamptz, int)',
    'app.list_pending_digest_events(uuid, int)',
    'app.run_jobs_health()',
    'app.adopt_placeholder_profile(uuid, text, text)',
    'app.is_org_member(uuid)',
    'app.is_project_member(uuid)'
  ]
  loop
    execute format('alter function %s owner to app_system', fn);
    -- Do not let the world execute an RLS-bypassing function.
    execute format('revoke all on function %s from public', fn);
    execute format('grant execute on function %s to app_server', fn);
  end loop;
end
$$;

-- Row-Level Security ---------------------------------------------------------

-- Profiles: a user sees exactly themself.
alter table profiles enable row level security;
alter table profiles force row level security;
drop policy if exists profiles_self on profiles;
create policy profiles_self on profiles
  using (id = app.current_user_id())
  with check (id = app.current_user_id());

-- Organizations: visible when the current user is a member. Keyed off
-- membership (not app.org_id) so the pre-tenant bootstrap — "which orgs am I
-- in?" — works with only app.user_id set. Still never exposes a non-member org.
alter table organizations enable row level security;
alter table organizations force row level security;
drop policy if exists organizations_member on organizations;
create policy organizations_member on organizations
  using (app.is_org_member(id));

-- Memberships: your own rows always (bootstrap), plus co-members of any org you
-- belong to. Does not require app.org_id, so "resolve my memberships" works
-- before a workspace is chosen.
alter table memberships enable row level security;
alter table memberships force row level security;
drop policy if exists memberships_scope on memberships;
create policy memberships_scope on memberships
  using (
    user_id = app.current_user_id()
    or app.is_org_member(org_id)
  );

-- Projects: visible when the current user is a member of the project. Keyed off
-- project_members (not app.org_id) so "which workspaces am I in?" resolves at
-- bootstrap. Tenant tables still enforce the strict (org, project) GUC match;
-- this navigation read only ever surfaces the user's own workspaces.
alter table projects enable row level security;
alter table projects force row level security;
drop policy if exists projects_scope on projects;
create policy projects_scope on projects
  using (app.is_project_member(id));

alter table project_members enable row level security;
alter table project_members force row level security;
drop policy if exists project_members_scope on project_members;
create policy project_members_scope on project_members
  using (
    user_id = app.current_user_id()
    or project_id = app.current_project_id()
  );

-- Tenant tables: the strict single-table predicate. -------------------------

do $$
declare
  t text;
begin
  foreach t in array array[
    'agents', 'project_context_items', 'integration_secrets',
    'tasks', 'runs', 'run_steps', 'messages',
    'artifacts', 'approvals', 'usage_events', 'spend_limits',
    'objectives', 'milestones', 'knowledge_items', 'task_schedules',
    'documents', 'document_versions', 'document_chunks', 'document_version_tombstones', 'object_cleanup_operations', 'document_purge_operations', 'run_document_versions', 'task_dependencies', 'decisions', 'decision_injections', 'knowledge_injections', 'knowledge_sources', 'knowledge_verification_events', 'knowledge_disclosure_grants', 'document_disclosure_grants', 'knowledge_proposals', 'ai_operations', 'run_jobs',
    'document_jobs', 'work_items',
    -- Stock Trading (P1): every trading table is strictly (org, project) tenant-scoped.
    'instruments', 'watchlists', 'watchlist_items', 'market_quotes', 'research_notes', 'trade_theses',
    'paper_portfolios', 'paper_positions', 'paper_orders', 'paper_fills', 'risk_limits', 'restricted_symbols',
    'risk_checks', 'kill_switches'
  ]
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists %I on %I', t || '_tenant', t);
    execute format(
      'create policy %I on %I
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())',
      t || '_tenant', t
    );
  end loop;
end
$$;

-- Phase 3 executor lifecycle storage is introduced by migration 0058. The incremental-bootstrap
-- test deliberately applies the CURRENT rls.sql to the penultimate schema before migrating 0058,
-- so absence at that exact point is expected. Once either table exists, every grant and tenant
-- policy statement remains mandatory and any SQL failure propagates (fail closed).
do $$
declare
  t text;
begin
  foreach t in array array['executor_executions', 'executor_execution_attempts']
  loop
    if to_regclass('public.' || t) is not null then
      execute format('grant select, insert, update on %I to app_server', t);
      execute format('alter table %I enable row level security', t);
      execute format('alter table %I force row level security', t);
      execute format('drop policy if exists %I on %I', t || '_tenant', t);
      execute format(
        'create policy %I on %I
           using (org_id = app.current_org_id() and project_id = app.current_project_id())
           with check (org_id = app.current_org_id() and project_id = app.current_project_id())',
        t || '_tenant', t
      );
    end if;
  end loop;
end
$$;

-- Phase 5 MCP API tokens are introduced by migration 0059. Like the executor tables above, this block is
-- to_regclass-guarded so the incremental-bootstrap test (which applies the CURRENT rls.sql to the PENULTIMATE
-- schema, before 0059) tolerates the table's absence at that exact point. Once it exists, every grant and the
-- tenant policy remain mandatory and any SQL failure propagates (fail closed).
do $$
begin
  if to_regclass('public.api_tokens') is not null then
    -- Runtime role: read/create/soft-revoke tokens within its own tenant. NO delete — revocation is a soft
    -- update (revoked_at), so a token's audit trail is never destroyed.
    grant select, insert, update on api_tokens to app_server;
    -- The definer owner (app_system) needs table access to resolve a presented token before a tenant exists.
    grant select, update on api_tokens to app_system;
    alter table api_tokens enable row level security;
    alter table api_tokens force row level security;
    drop policy if exists api_tokens_tenant on api_tokens;
    execute
      'create policy api_tokens_tenant on api_tokens
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- The ONLY sanctioned read of api_tokens outside tenant scope: resolve a presented token HASH to the bound
-- (org, project, user) so a TenantContext can be built BEFORE one exists — mirrors app.adopt_placeholder_profile.
-- It also stamps last_used_at so an idle/leaked token is observable. plpgsql is late-binding, so this create is
-- tolerated even in the penultimate-schema bootstrap where api_tokens does not yet exist (it is simply never
-- called there). Ownership by app_system (BYPASSRLS) + EXECUTE-only exposure is asserted below.
create or replace function app.resolve_api_token(p_token_hash text)
returns table (token_id uuid, org_id uuid, project_id uuid, created_by uuid, scopes jsonb)
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  return query
    update api_tokens t
       set last_used_at = now()
     where t.token_hash = p_token_hash
       and t.revoked_at is null
       and (t.expires_at is null or t.expires_at > now())
    returning t.id, t.org_id, t.project_id, t.created_by, t.scopes;
end
$$;

-- Own the resolver with app_system (BYPASSRLS) so it sees the row under FORCE RLS without org/project GUCs, and
-- expose it to the runtime role by EXECUTE only. Guarded because the grant/owner target a function whose body
-- depends on api_tokens; only assert once the table (and thus the meaningful function) exists.
do $$
begin
  if to_regclass('public.api_tokens') is not null then
    alter function app.resolve_api_token(text) owner to app_system;
    revoke all on function app.resolve_api_token(text) from public;
    grant execute on function app.resolve_api_token(text) to app_server;
  end if;
end
$$;

-- Phase 6 GitHub repo links are introduced by migration 0060. to_regclass-guarded like the executor/api_tokens
-- blocks above so the incremental-bootstrap test (which applies the CURRENT rls.sql to the PENULTIMATE schema)
-- tolerates the newest table's absence. The row is ordinary tenant-scoped configuration — no secret, no definer
-- function; unlink is a hard delete of the config row (the audit trail lives in audit_logs, not here).
do $$
begin
  if to_regclass('public.github_repo_links') is not null then
    grant select, insert, update, delete on github_repo_links to app_server;
    alter table github_repo_links enable row level security;
    alter table github_repo_links force row level security;
    drop policy if exists github_repo_links_tenant on github_repo_links;
    execute
      'create policy github_repo_links_tenant on github_repo_links
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- Supabase project links (Phase 2C; migration 0079). to_regclass-guarded like github_repo_links so the
-- penultimate-schema incremental bootstrap tolerates absence. Ordinary tenant-scoped configuration — no secret
-- (the Management token is a platform secret, never in the DB); unlink is a hard delete of the config row.
do $$
begin
  if to_regclass('public.supabase_project_links') is not null then
    grant select, insert, update, delete on supabase_project_links to app_server;
    alter table supabase_project_links enable row level security;
    alter table supabase_project_links force row level security;
    drop policy if exists supabase_project_links_tenant on supabase_project_links;
    execute
      'create policy supabase_project_links_tenant on supabase_project_links
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- Vercel project links (Phase 2D; migration 0082). to_regclass-guarded like supabase_project_links so the
-- penultimate-schema incremental bootstrap tolerates absence. Ordinary tenant-scoped configuration — no secret
-- (the Vercel API token is a platform secret, never in the DB); unlink is a hard delete of the config row.
do $$
begin
  if to_regclass('public.vercel_project_links') is not null then
    grant select, insert, update, delete on vercel_project_links to app_server;
    alter table vercel_project_links enable row level security;
    alter table vercel_project_links force row level security;
    drop policy if exists vercel_project_links_tenant on vercel_project_links;
    execute
      'create policy vercel_project_links_tenant on vercel_project_links
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- Employee Chat conversations (EV-004; migration 0064). to_regclass-guarded like api_tokens/github_repo_links
-- so the penultimate-schema incremental bootstrap tolerates absence. Thread identities only — every exchange
-- is still an ordinary task/run, so no delete grant: a conversation, once begun, is history.
do $$
begin
  if to_regclass('public.conversations') is not null then
    grant select, insert, update on conversations to app_server;
    alter table conversations enable row level security;
    alter table conversations force row level security;
    drop policy if exists conversations_tenant on conversations;
    execute
      'create policy conversations_tenant on conversations
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- Ask-the-owner questions (migration 0066). to_regclass-guarded like conversations so the
-- penultimate-schema incremental bootstrap tolerates absence. Questions are answered or
-- dismissed, never deleted — no delete grant.
do $$
begin
  if to_regclass('public.owner_questions') is not null then
    grant select, insert, update on owner_questions to app_server;
    alter table owner_questions enable row level security;
    alter table owner_questions force row level security;
    drop policy if exists owner_questions_tenant on owner_questions;
    execute
      'create policy owner_questions_tenant on owner_questions
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- Owner Notifications (migration 0078). to_regclass-guarded like owner_questions so the penultimate-schema
-- incremental bootstrap tolerates absence. notification_events is BOTH tenant- and recipient-scoped: reads
-- and mark-read require recipient_user_id = app.current_user_id() (an admin never sees/clears another user's
-- notifications), while INSERT is tenant-scoped only because capture runs in the run-author/system context and
-- stamps the recipient (who is not the inserter). Messages/join/preferences are USER-scoped (a digest spans
-- workspaces). Nothing is deleted by the app — no delete grants. No sender exists in this increment.
do $$
begin
  if to_regclass('public.notification_events') is not null then
    grant select, insert, update on notification_events to app_server;
    grant select on notification_events to app_system;  -- the delivery dispatchers (definer, app_system-owned)
    alter table notification_events enable row level security;
    alter table notification_events force row level security;
    -- Command-split policies: recipient-gated reads/updates, tenant-gated inserts.
    drop policy if exists notification_events_select on notification_events;
    execute
      'create policy notification_events_select on notification_events for select
         using (org_id = app.current_org_id() and project_id = app.current_project_id()
                and recipient_user_id = app.current_user_id())';
    drop policy if exists notification_events_insert on notification_events;
    execute
      'create policy notification_events_insert on notification_events for insert
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
    drop policy if exists notification_events_update on notification_events;
    execute
      'create policy notification_events_update on notification_events for update
         using (org_id = app.current_org_id() and project_id = app.current_project_id()
                and recipient_user_id = app.current_user_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id()
                and recipient_user_id = app.current_user_id())';
  end if;

  if to_regclass('public.notification_messages') is not null then
    -- Outbound messages are user-scoped. app_server (the worker role) reads/creates/updates its own-recipient rows.
    grant select, insert, update on notification_messages to app_server;
    alter table notification_messages enable row level security;
    alter table notification_messages force row level security;
    drop policy if exists notification_messages_self on notification_messages;
    execute
      'create policy notification_messages_self on notification_messages
         using (recipient_user_id = app.current_user_id())
         with check (recipient_user_id = app.current_user_id())';
  end if;

  if to_regclass('public.notification_message_events') is not null then
    grant select, insert on notification_message_events to app_server;
    grant select on notification_message_events to app_system;  -- dispatcher 'not exists' checks
    alter table notification_message_events enable row level security;
    alter table notification_message_events force row level security;
    drop policy if exists notification_message_events_self on notification_message_events;
    execute
      'create policy notification_message_events_self on notification_message_events
         using (recipient_user_id = app.current_user_id())
         with check (recipient_user_id = app.current_user_id())';
  end if;

  if to_regclass('public.notification_preferences') is not null then
    grant select, insert, update on notification_preferences to app_server;
    grant select on notification_preferences to app_system;  -- list_due_digest_users (definer)
    alter table notification_preferences enable row level security;
    alter table notification_preferences force row level security;
    drop policy if exists notification_preferences_self on notification_preferences;
    execute
      'create policy notification_preferences_self on notification_preferences
         using (user_id = app.current_user_id())
         with check (user_id = app.current_user_id())';
  end if;
end
$$;

-- Ops Chat persistence (migration 0084). Owner-private, USER-scoped — Ops Chat is the
-- owner's cross-workspace front door (no single org/project), so these follow the
-- notification_*_self shape (user_id = app.current_user_id()), not the (org,project)
-- tenant shape. Read/written under withUser({ userId }); with no app.user_id set,
-- current_user_id() is NULL and every policy fails closed (no rows). No delete grant:
-- a conversation and its messages/proposals are governance history. to_regclass-guarded
-- so the penultimate-schema incremental bootstrap tolerates their absence.
--
-- Immutability is enforced at the DB boundary by COLUMN-level UPDATE privileges, not by
-- convention in the domain layer. RLS only governs WHICH owner's row may change, not WHICH
-- columns — so `app_server` gets UPDATE on exactly the mutable columns and nothing else.
-- Messages are append-only (no UPDATE at all); a proposal's immutable `proposal` payload
-- and its relationship keys (conversation_id/message_id/user_id/kind/seq) are never updatable.
-- Each block revokes any prior table-wide UPDATE first so re-running rls.sql converges to
-- the tightened grant on a DB that was previously granted the broad privilege.
do $$
begin
  if to_regclass('public.ops_chat_conversations') is not null then
    grant select, insert on ops_chat_conversations to app_server;
    revoke update on ops_chat_conversations from app_server;
    grant update (title, updated_at) on ops_chat_conversations to app_server;
    alter table ops_chat_conversations enable row level security;
    alter table ops_chat_conversations force row level security;
    drop policy if exists ops_chat_conversations_self on ops_chat_conversations;
    execute
      'create policy ops_chat_conversations_self on ops_chat_conversations
         using (user_id = app.current_user_id())
         with check (user_id = app.current_user_id())';
  end if;

  if to_regclass('public.ops_chat_messages') is not null then
    grant select, insert on ops_chat_messages to app_server;
    revoke update on ops_chat_messages from app_server; -- append-only history
    alter table ops_chat_messages enable row level security;
    alter table ops_chat_messages force row level security;
    drop policy if exists ops_chat_messages_self on ops_chat_messages;
    execute
      'create policy ops_chat_messages_self on ops_chat_messages
         using (user_id = app.current_user_id())
         with check (user_id = app.current_user_id())';
  end if;

  if to_regclass('public.ops_chat_proposals') is not null then
    grant select, insert on ops_chat_proposals to app_server;
    revoke update on ops_chat_proposals from app_server;
    grant update (state, result, error, decided_at, updated_at) on ops_chat_proposals to app_server;
    alter table ops_chat_proposals enable row level security;
    alter table ops_chat_proposals force row level security;
    drop policy if exists ops_chat_proposals_self on ops_chat_proposals;
    execute
      'create policy ops_chat_proposals_self on ops_chat_proposals
         using (user_id = app.current_user_id())
         with check (user_id = app.current_user_id())';
  end if;

  -- Ops Chat attachments (migration 0086): owner-private like the rest of the Ops Chat store.
  -- Metadata only (bodies live in the object store). Immutable except the ONE link to the
  -- sending owner message (message_id, set once by the domain while null). No delete grant:
  -- conversation history is never deleted.
  if to_regclass('public.ops_chat_attachments') is not null then
    grant select, insert on ops_chat_attachments to app_server;
    revoke update on ops_chat_attachments from app_server;
    grant update (message_id, updated_at) on ops_chat_attachments to app_server;
    alter table ops_chat_attachments enable row level security;
    alter table ops_chat_attachments force row level security;
    drop policy if exists ops_chat_attachments_self on ops_chat_attachments;
    execute
      'create policy ops_chat_attachments_self on ops_chat_attachments
         using (user_id = app.current_user_id())
         with check (user_id = app.current_user_id())';
  end if;

  -- Ops Chat token/web-search/cost per completed turn (migration 0088). Append-only billing
  -- history: insert + select only, no update or delete grant. Own rows only.
  if to_regclass('public.ops_chat_usage') is not null then
    grant select, insert on ops_chat_usage to app_server;
    revoke update, delete on ops_chat_usage from app_server;
    alter table ops_chat_usage enable row level security;
    alter table ops_chat_usage force row level security;
    drop policy if exists ops_chat_usage_self on ops_chat_usage;
    execute
      'create policy ops_chat_usage_self on ops_chat_usage
         using (user_id = app.current_user_id())
         with check (user_id = app.current_user_id())';
  end if;
end
$$;

-- Portfolio ledger (migration 0067). to_regclass-guarded like owner_questions so the
-- penultimate-schema incremental bootstrap tolerates absence. Trades may be deleted
-- (typo correction by the owner); accounts and quotes are never deleted by the app.
do $$
begin
  if to_regclass('public.brokerage_accounts') is not null then
    grant select, insert, update on brokerage_accounts to app_server;
    alter table brokerage_accounts enable row level security;
    alter table brokerage_accounts force row level security;
    drop policy if exists brokerage_accounts_tenant on brokerage_accounts;
    execute
      'create policy brokerage_accounts_tenant on brokerage_accounts
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
  if to_regclass('public.portfolio_trades') is not null then
    grant select, insert, update, delete on portfolio_trades to app_server;
    alter table portfolio_trades enable row level security;
    alter table portfolio_trades force row level security;
    drop policy if exists portfolio_trades_tenant on portfolio_trades;
    execute
      'create policy portfolio_trades_tenant on portfolio_trades
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
  if to_regclass('public.symbol_quotes') is not null then
    grant select, insert, update on symbol_quotes to app_server;
    alter table symbol_quotes enable row level security;
    alter table symbol_quotes force row level security;
    drop policy if exists symbol_quotes_tenant on symbol_quotes;
    execute
      'create policy symbol_quotes_tenant on symbol_quotes
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- Provisioning INSERT policies (Sprint 5, "The Front Door") -------------------
-- Workspace/org creation happens BEFORE the row being created has members, so
-- the membership-based USING predicates above can never admit these inserts.
-- Permissive policies OR together per command: these add the create paths
-- without widening any read.

-- Any authenticated user may create an organization (they immediately insert
-- their own owner membership in the same transaction).
drop policy if exists organizations_insert on organizations;
create policy organizations_insert on organizations
  for insert with check (app.current_user_id() is not null);

-- You may only ever INSERT a membership row for YOURSELF (org bootstrap).
-- Adding others is a future multi-user flow with its own policy.
drop policy if exists memberships_self_insert on memberships;
create policy memberships_self_insert on memberships
  for insert with check (user_id = app.current_user_id());

-- Org owners/admins may create projects in their org.
drop policy if exists projects_insert on projects;
create policy projects_insert on projects
  for insert with check (
    org_id = app.current_org_id()
    and exists (
      select 1 from memberships m
      where m.org_id = projects.org_id
        and m.user_id = app.current_user_id()
        and m.role in ('owner', 'admin')
    )
  );

-- departments: org-scoped, like organizations — an employee's department is
-- the same in every workspace, so the predicate is org membership, not project.
alter table departments enable row level security;
alter table departments force row level security;
drop policy if exists departments_org on departments;
create policy departments_org on departments
  using (org_id = app.current_org_id())
  with check (org_id = app.current_org_id());

-- audit_logs: org-scoped (org-level events have null project_id). Insert must
-- still match the current org.
alter table audit_logs enable row level security;
alter table audit_logs force row level security;
drop policy if exists audit_logs_org on audit_logs;
create policy audit_logs_org on audit_logs
  using (org_id = app.current_org_id())
  with check (org_id = app.current_org_id());

-- rate_limit_buckets carries no tenant column (scope is inside scope_key);
-- app_server may use it freely but it holds no tenant data.
alter table rate_limit_buckets enable row level security;
alter table rate_limit_buckets force row level security;
drop policy if exists rate_limit_open on rate_limit_buckets;
create policy rate_limit_open on rate_limit_buckets using (true) with check (true);

-- ---------------------------------------------------------------------------
-- P1a — platform pricing (GLOBAL, not tenant-scoped). Migration-seeded and
-- IMMUTABLE: app_server may READ only; UPDATE/DELETE are blocked for every role
-- by app.forbid_mutation (superusers bypass RLS but NOT triggers). There is no
-- INSERT grant/policy for app_server, so runtime code cannot create pricing;
-- only the migration/platform (superuser) role seeds these rows.
-- ---------------------------------------------------------------------------
grant select on pricing_schedules, pricing_schedule_entries, platform_pricing_state to app_server;

alter table pricing_schedules enable row level security;
alter table pricing_schedules force row level security;
drop policy if exists pricing_schedules_read on pricing_schedules;
create policy pricing_schedules_read on pricing_schedules for select using (true);

alter table pricing_schedule_entries enable row level security;
alter table pricing_schedule_entries force row level security;
drop policy if exists pricing_schedule_entries_read on pricing_schedule_entries;
create policy pricing_schedule_entries_read on pricing_schedule_entries for select using (true);

alter table platform_pricing_state enable row level security;
alter table platform_pricing_state force row level security;
drop policy if exists platform_pricing_state_read on platform_pricing_state;
create policy platform_pricing_state_read on platform_pricing_state for select using (true);

drop trigger if exists pricing_schedules_immutable on pricing_schedules;
create trigger pricing_schedules_immutable
  before update or delete on pricing_schedules
  for each row execute function app.forbid_mutation();

drop trigger if exists pricing_schedule_entries_immutable on pricing_schedule_entries;
create trigger pricing_schedule_entries_immutable
  before update or delete on pricing_schedule_entries
  for each row execute function app.forbid_mutation();

drop trigger if exists platform_pricing_state_immutable on platform_pricing_state;
create trigger platform_pricing_state_immutable
  before update or delete on platform_pricing_state
  for each row execute function app.forbid_mutation();

-- Stock Trading (P1): tenant-bind references that cannot be plain composite FKs -----------------------------------
-- Trading→trading references use composite FKs (org_id, project_id, parent_id) in the schema. The remaining
-- tenant-bound references — to Hub tables (approvals, agents) and the circular order↔risk_check pair — are enforced
-- here with narrow constraint triggers. The existence check filters on (id, org_id, project_id), so a cross-workspace
-- reference (or one hidden by RLS) fails closed. No SECURITY DEFINER: the explicit org/project filter is authoritative.

create or replace function app.trading_ref_same_tenant(p_relname text, p_id uuid, p_org uuid, p_project uuid)
returns void language plpgsql set search_path = public, pg_temp as $$
declare ok boolean;
begin
  if p_id is null then return; end if;
  execute format('select exists(select 1 from %I where id = $1 and org_id = $2 and project_id = $3)', p_relname)
    into ok using p_id, p_org, p_project;
  if not ok then
    raise exception 'trading tenant violation: %.% is not in org % project %', p_relname, p_id, p_org, p_project
      using errcode = '23514';
  end if;
end $$;
grant execute on function app.trading_ref_same_tenant(text, uuid, uuid, uuid) to app_server;

create or replace function app.trg_paper_orders_tenant() returns trigger
language plpgsql as $$
begin
  perform app.trading_ref_same_tenant('approvals', new.approval_id, new.org_id, new.project_id);
  perform app.trading_ref_same_tenant('risk_checks', new.risk_check_id, new.org_id, new.project_id);
  perform app.trading_ref_same_tenant('agents', new.proposed_by_agent_id, new.org_id, new.project_id);
  return new;
end $$;
drop trigger if exists trading_paper_orders_tenant_trg on paper_orders;
create constraint trigger trading_paper_orders_tenant_trg after insert or update on paper_orders
  deferrable initially immediate for each row execute function app.trg_paper_orders_tenant();

create or replace function app.trg_research_notes_tenant() returns trigger
language plpgsql as $$
begin
  perform app.trading_ref_same_tenant('agents', new.author_agent_id, new.org_id, new.project_id);
  return new;
end $$;
drop trigger if exists trading_research_notes_tenant_trg on research_notes;
create constraint trigger trading_research_notes_tenant_trg after insert or update on research_notes
  deferrable initially immediate for each row execute function app.trg_research_notes_tenant();

create or replace function app.trg_trade_theses_tenant() returns trigger
language plpgsql as $$
begin
  perform app.trading_ref_same_tenant('agents', new.author_agent_id, new.org_id, new.project_id);
  return new;
end $$;
drop trigger if exists trading_trade_theses_tenant_trg on trade_theses;
create constraint trigger trading_trade_theses_tenant_trg after insert or update on trade_theses
  deferrable initially immediate for each row execute function app.trg_trade_theses_tenant();

create or replace function app.trg_risk_checks_tenant() returns trigger
language plpgsql as $$
begin
  perform app.trading_ref_same_tenant('agents', new.evaluated_by_agent_id, new.org_id, new.project_id);
  return new;
end $$;
drop trigger if exists trading_risk_checks_tenant_trg on risk_checks;
create constraint trigger trading_risk_checks_tenant_trg after insert or update on risk_checks
  deferrable initially immediate for each row execute function app.trg_risk_checks_tenant();

-- VER-002 — external-runner evidence ingestion (migration 0069). to_regclass-guarded
-- like github_repo_links so an incremental bootstrap tolerates absence until the
-- tables are applied. Same strict tenant predicate (org_id + project_id GUCs).
do $$
begin
  if to_regclass('public.verification_requests') is not null then
    -- The verification CONTRACT is immutable: the app role may INSERT (create) and SELECT (read) only.
    -- Revoking UPDATE/DELETE prevents silent alteration of an existing contract at the grant layer
    -- (there is also no update code path). Idempotent-or-conflict on create is enforced in the app +
    -- a unique (org, project, task_id, expected_commit_sha) constraint.
    grant select, insert on verification_requests to app_server;
    revoke update, delete on verification_requests from app_server;
    alter table verification_requests enable row level security;
    alter table verification_requests force row level security;
    drop policy if exists verification_requests_tenant on verification_requests;
    execute
      'create policy verification_requests_tenant on verification_requests
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
  if to_regclass('public.verification_evidence') is not null then
    -- Adjudicated evidence is APPEND-ONLY. The app role may INSERT (record a submission's decision)
    -- and SELECT (read) only; UPDATE/DELETE are revoked at the grant layer, and the trigger below is
    -- the defense-in-depth that rejects a mutation even from a role that still holds the grant. There
    -- is intentionally NO delete path until the governed retention feature exists.
    grant select, insert on verification_evidence to app_server;
    revoke update, delete on verification_evidence from app_server;
    alter table verification_evidence enable row level security;
    alter table verification_evidence force row level security;
    drop policy if exists verification_evidence_tenant on verification_evidence;
    execute
      'create policy verification_evidence_tenant on verification_evidence
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
    -- Append-only enforcement (fires on UPDATE/DELETE for EVERY role, incl. table owner/superuser —
    -- triggers are not bypassed by RLS/superuser). Mirrors messages/audit_logs above.
    execute 'drop trigger if exists verification_evidence_append_only on verification_evidence';
    execute
      'create trigger verification_evidence_append_only
         before update or delete on verification_evidence
         for each row execute function app.forbid_mutation()';
  end if;
end
$$;

-- VER-002 PR-4 — artifact upload grants (migration 0076). to_regclass-guarded like verification_evidence
-- so an incremental bootstrap tolerates absence until the tables are applied. Same strict tenant
-- predicate (org_id + project_id GUCs). Grants are IMMUTABLE metadata; the events log is APPEND-ONLY.
do $$
begin
  if to_regclass('public.verification_upload_grants') is not null then
    -- Immutable grant metadata: the app role may INSERT (issue) and SELECT (read) only; UPDATE/DELETE
    -- are revoked at the grant layer, and the trigger is the defense-in-depth. Lifecycle lives in the
    -- append-only events table below, never by mutating a grant row.
    grant select, insert on verification_upload_grants to app_server;
    revoke update, delete on verification_upload_grants from app_server;
    alter table verification_upload_grants enable row level security;
    alter table verification_upload_grants force row level security;
    drop policy if exists verification_upload_grants_tenant on verification_upload_grants;
    execute
      'create policy verification_upload_grants_tenant on verification_upload_grants
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
    execute 'drop trigger if exists verification_upload_grants_append_only on verification_upload_grants';
    execute
      'create trigger verification_upload_grants_append_only
         before update or delete on verification_upload_grants
         for each row execute function app.forbid_mutation()';
  end if;
  if to_regclass('public.verification_upload_grant_events') is not null then
    -- Append-only lifecycle events: INSERT (record) and SELECT (read) only; UPDATE/DELETE revoked + the
    -- trigger below rejects a mutation even from a role that still holds the grant. Uploaded-state is
    -- derived from the presence of an 'uploaded' event (partial unique index makes it idempotent).
    grant select, insert on verification_upload_grant_events to app_server;
    revoke update, delete on verification_upload_grant_events from app_server;
    alter table verification_upload_grant_events enable row level security;
    alter table verification_upload_grant_events force row level security;
    drop policy if exists verification_upload_grant_events_tenant on verification_upload_grant_events;
    execute
      'create policy verification_upload_grant_events_tenant on verification_upload_grant_events
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
    execute 'drop trigger if exists verification_upload_grant_events_append_only on verification_upload_grant_events';
    execute
      'create trigger verification_upload_grant_events_append_only
         before update or delete on verification_upload_grant_events
         for each row execute function app.forbid_mutation()';
  end if;
end
$$;

-- ─────────────────────── VER-002 PR-2: runner (machine) credentials ───────────────────────
-- A narrowly-privileged, LOGIN-LESS role that owns the pre-tenant lookup function below. It is not a
-- superuser; it can read only verification_runner_keys and bypasses RLS solely so the SECURITY
-- DEFINER lookup can resolve a bearer credential BEFORE any tenant context (GUCs) exists.
do $$
begin
  if not exists (select from pg_roles where rolname = 'verification_key_reader') then
    create role verification_key_reader nologin nosuperuser bypassrls;
  end if;
  alter role verification_key_reader nologin nosuperuser bypassrls nocreatedb nocreaterole;
end
$$;
-- Ownership of a function in schema `app` requires CREATE there; scope the reader to exactly that.
grant usage, create on schema app to verification_key_reader;

do $$
begin
  if to_regclass('public.verification_runner_keys') is not null then
    -- NO-DIRECT-ACCESS design: app_server never reads or mutates verification_runner_keys directly —
    -- secret material must not be broadly SELECTable, and credential fields must not be generally
    -- mutable. Every operation (lookup, issue, revoke, touch) goes through a narrowly-scoped SECURITY
    -- DEFINER function below. Revoke any prior grants so re-running rls.sql converges to no access.
    revoke all on verification_runner_keys from app_server;
    -- The narrow reader OWNS the definer functions and is the only role that touches the table; it
    -- needs exactly select/insert/update (no delete — credentials are revoked, never hard-deleted).
    grant select, insert, update on verification_runner_keys to verification_key_reader;
    -- RLS stays enabled + FORCEd as defense-in-depth even though only a BYPASSRLS owner reaches the
    -- table; the definer functions enforce tenant scope explicitly via the org/project GUCs.
    alter table verification_runner_keys enable row level security;
    alter table verification_runner_keys force row level security;
    drop policy if exists verification_runner_keys_tenant on verification_runner_keys;
    execute
      'create policy verification_runner_keys_tenant on verification_runner_keys
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- Hardened pre-tenant lookup. SECURITY DEFINER so it resolves a bearer before tenant GUCs exist, but
-- owned by the narrow verification_key_reader (NOT a superuser); fixed safe search_path; fully
-- qualified table reference; NO execute for PUBLIC. It returns ONLY the columns authentication needs.
-- plpgsql (not sql) so the body is late-bound: rls.sql also runs at intermediate migration points
-- (e.g. an incremental upgrade paused at the penultimate migration) where verification_runner_keys
-- does not exist yet. A SQL function validates its table refs at CREATE and would fail there; plpgsql
-- resolves them at first call, by which time the table exists.
create or replace function app.lookup_verification_runner_key(p_key_id uuid)
returns table (org_id uuid, project_id uuid, secret_hash text, secret_salt text, revoked_at timestamptz, expires_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog as $fn$
begin
  return query
    select k.org_id, k.project_id, k.secret_hash, k.secret_salt, k.revoked_at, k.expires_at
    from public.verification_runner_keys k
    where k.id = p_key_id;
end
$fn$;
alter function app.lookup_verification_runner_key(uuid) owner to verification_key_reader;
revoke all on function app.lookup_verification_runner_key(uuid) from public;
grant execute on function app.lookup_verification_runner_key(uuid) to app_server;

-- Resolve a project KEY to its (org, project) ids before any tenant context exists, so the guard can
-- confirm a runner credential's project matches the URL's project key (a key for project A must not
-- act on project B). Same hardening: narrow owner, fixed search_path, qualified ref, no PUBLIC exec.
grant select on projects to verification_key_reader;
create or replace function app.resolve_project_by_key(p_key text)
returns table (org_id uuid, project_id uuid)
language sql stable security definer set search_path = pg_catalog as $fn$
  select p.org_id, p.id from public.projects p where p.key = p_key and p.archived = false
$fn$;
alter function app.resolve_project_by_key(text) owner to verification_key_reader;
revoke all on function app.resolve_project_by_key(text) from public;
grant execute on function app.resolve_project_by_key(text) to app_server;

-- Narrowly-scoped credential OPERATIONS (the only write paths app_server has). Each is SECURITY
-- DEFINER, owned by verification_key_reader, and derives the tenant from the transaction GUCs
-- (app.current_*(), set by withTenant/withRunner) — NOT from parameters — so a caller can only ever
-- act within its own project. This is what enforces cross-project isolation, and what prevents general
-- credential-field mutation: issuance sets the tenant/creator itself, revocation touches only
-- revoked_at/revoked_by, and touch updates only last_used_at. plpgsql for late binding (see above).

-- ISSUE: insert a credential into the CALLER's tenant (org/project/creator from GUCs, never params).
create or replace function app.issue_verification_runner_key(
  p_key_id uuid, p_secret_hash text, p_secret_salt text, p_label text, p_expires_at timestamptz)
returns void
language plpgsql security definer set search_path = pg_catalog as $fn$
begin
  insert into public.verification_runner_keys
    (id, org_id, project_id, secret_hash, secret_salt, label, created_by, expires_at)
  values
    (p_key_id, app.current_org_id(), app.current_project_id(), p_secret_hash, p_secret_salt,
     coalesce(p_label, ''), app.current_user_id(), p_expires_at);
end
$fn$;
alter function app.issue_verification_runner_key(uuid, text, text, text, timestamptz) owner to verification_key_reader;
revoke all on function app.issue_verification_runner_key(uuid, text, text, text, timestamptz) from public;
grant execute on function app.issue_verification_runner_key(uuid, text, text, text, timestamptz) to app_server;

-- REVOKE: mark a credential revoked, scoped to the caller's tenant. Returns true iff a not-yet-revoked
-- row in THIS project was revoked (a key in another project never matches → cross-project isolation).
create or replace function app.revoke_verification_runner_key(p_key_id uuid)
returns boolean
language plpgsql security definer set search_path = pg_catalog as $fn$
declare v_count int;
begin
  update public.verification_runner_keys
     set revoked_at = now(), revoked_by = app.current_user_id()
   where id = p_key_id
     and org_id = app.current_org_id()
     and project_id = app.current_project_id()
     and revoked_at is null;
  get diagnostics v_count = row_count;
  return v_count > 0;
end
$fn$;
alter function app.revoke_verification_runner_key(uuid) owner to verification_key_reader;
revoke all on function app.revoke_verification_runner_key(uuid) from public;
grant execute on function app.revoke_verification_runner_key(uuid) to app_server;

-- TOUCH: best-effort last-used stamp, scoped to the caller's tenant. Updates ONLY last_used_at.
create or replace function app.touch_verification_runner_key(p_key_id uuid)
returns void
language plpgsql security definer set search_path = pg_catalog as $fn$
begin
  update public.verification_runner_keys
     set last_used_at = now()
   where id = p_key_id
     and org_id = app.current_org_id()
     and project_id = app.current_project_id();
end
$fn$;
alter function app.touch_verification_runner_key(uuid) owner to verification_key_reader;
revoke all on function app.touch_verification_runner_key(uuid) from public;
grant execute on function app.touch_verification_runner_key(uuid) to app_server;

-- ─────────────────── VER-002 PR-7: recoverable retention / purge lifecycle ───────────────────
-- docs/verification/external-runner-design.md §3.2. PR-1 made verification_evidence append-only and
-- flipped its parents to RESTRICT, which closed the deletion path completely: a project holding
-- evidence cannot currently be deleted at all. This is the sanctioned way back — governed, durable
-- and crash-recoverable — and it is deliberately NOT a cascade.
--
-- ROLE SEPARATION, and its honest limit. Like `purge_agent` (above), this role HOLDS the DELETE grant
-- directly; the functions below are the sanctioned path, not a privilege boundary the role itself
-- cannot step around. The protection that matters is that `app_server` — the role every request
-- handler connects as — has no DELETE and no EXECUTE here, and that this role is reachable only on a
-- separate connection used by the retention worker alone. A stricter two-role split (an owner that
-- holds DELETE and a caller that holds only EXECUTE) is possible but would diverge from the reviewed
-- purge_agent precedent; the tradeoff is recorded here rather than left implicit.
do $$
begin
  if not exists (select from pg_roles where rolname = 'verification_retention_agent') then
    create role verification_retention_agent login password 'verification_retention_dev_only' nosuperuser nobypassrls;
  end if;
  alter role verification_retention_agent login nosuperuser nobypassrls nocreatedb nocreaterole;
end
$$;
-- NOBYPASSRLS: every statement this role runs is still tenant-filtered by the same policies.
grant usage on schema public to verification_retention_agent;
-- CREATE on app so the role can own the SECURITY DEFINER functions below.
grant usage, create on schema app to verification_retention_agent;
grant execute on function app.current_user_id(), app.current_org_id(), app.current_project_id() to verification_retention_agent;

do $$
begin
  if to_regclass('public.verification_purge_jobs') is not null then
    -- app_server may OBSERVE the lifecycle and nothing more: it can neither open a purge nor advance one.
    grant select on verification_purge_jobs to app_server;
    revoke insert, update, delete on verification_purge_jobs from app_server;
    -- The retention role is the only writer. NOTE: unlike every other verification table these two are
    -- NOT append-only, because the worker must mark objects deleted and record retried failures. That is
    -- why there is no forbid_mutation trigger here — an append-only purge ledger could never be resumed.
    grant select, insert, update on verification_purge_jobs to verification_retention_agent;
    alter table verification_purge_jobs enable row level security;
    alter table verification_purge_jobs force row level security;
    drop policy if exists verification_purge_jobs_tenant on verification_purge_jobs;
    execute
      'create policy verification_purge_jobs_tenant on verification_purge_jobs
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;

  if to_regclass('public.verification_purge_job_objects') is not null then
    grant select on verification_purge_job_objects to app_server;
    revoke insert, update, delete on verification_purge_job_objects from app_server;
    grant select, insert, update on verification_purge_job_objects to verification_retention_agent;
    alter table verification_purge_job_objects enable row level security;
    alter table verification_purge_job_objects force row level security;
    drop policy if exists verification_purge_job_objects_tenant on verification_purge_job_objects;
    execute
      'create policy verification_purge_job_objects_tenant on verification_purge_job_objects
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;

  if to_regclass('public.verification_evidence') is not null then
    -- The ONLY DELETE grant on evidence in the entire schema. Reasserted belt-and-braces against
    -- app_server because a future GRANT ALL must not quietly reopen the app-side deletion path.
    revoke delete on verification_evidence from app_server;
    grant select, delete on verification_evidence to verification_retention_agent;
  end if;
  if to_regclass('public.verification_upload_grants') is not null then
    -- PR-6 seam: resolve each purged object's refundable byte count from its grant. Read-only.
    grant select on verification_upload_grants to verification_retention_agent;
  end if;
  if to_regclass('public.verification_requests') is not null then
    -- Read-only: the retention function reads the contract to scope a purge; requests are removed only
    -- by the child-up offboarding order (§3.2), never as a side effect of an evidence purge.
    grant select on verification_requests to verification_retention_agent;
  end if;
end
$$;
-- Append-only audit sink: SELECT for the per-org hash-chain head, INSERT to append. Mirrors purge_agent.
grant select, insert on audit_logs to verification_retention_agent;
grant usage on all sequences in schema public to verification_retention_agent;

-- THE APPEND-ONLY EXCEPTION, and why it has to exist.
-- PR-1 put a `before update or delete` trigger on verification_evidence running app.forbid_mutation(),
-- which by design fires for EVERY role — table owner and superuser included, because triggers are not
-- bypassed by RLS or by SECURITY DEFINER. A purge function therefore cannot delete a single row no
-- matter what it is granted: the trigger refuses first. (document_versions does not hit this because its
-- guard covers UPDATE only, which is how purge_agent deletes there.)
--
-- So the generic trigger is replaced, for THIS TABLE ONLY, with a guard that keeps PR-1's property
-- intact and carves out exactly one hole:
--   * UPDATE stays blocked for everyone, unconditionally — evidence is still never rewritten.
--   * DELETE is blocked for everyone EXCEPT verification_retention_agent. Inside
--     app.purge_verification_evidence() (SECURITY DEFINER, owned by that role) current_user IS that
--     role, so the sanctioned path passes and app_server — which also has no DELETE grant — cannot.
-- This is narrower than it looks: it is a single named role, and the function is the only thing that
-- records the object keys before the references go, so a bare DELETE by that role still loses nothing
-- that the job rows would have captured. It is deliberately a role check rather than a GUC: §3.2 is
-- explicit that a purge must never be authorized by a GUC alone.
create or replace function app.verification_evidence_guard() returns trigger
language plpgsql as $fn$
begin
  if tg_op = 'UPDATE' then
    raise exception 'verification_evidence is append-only: UPDATE blocked (row id %)', old.id
      using errcode = 'raise_exception';
  end if;
  if current_user <> 'verification_retention_agent' then
    raise exception 'verification_evidence: DELETE is reserved for the retention purge path (role % blocked, row id %)',
      current_user, old.id using errcode = 'raise_exception';
  end if;
  return old;
end
$fn$;

do $$
begin
  if to_regclass('public.verification_evidence') is not null then
    -- Supersede PR-1's generic append-only trigger on this table with the guard above. The generic
    -- forbid_mutation() trigger remains in force on every other append-only table.
    execute 'drop trigger if exists verification_evidence_append_only on verification_evidence';
    execute 'drop trigger if exists verification_evidence_retention_guard on verification_evidence';
    execute
      'create trigger verification_evidence_retention_guard
         before update or delete on verification_evidence
         for each row execute function app.verification_evidence_guard()';
  end if;
end
$$;

-- OPEN: record the job and its exact object identifiers in the SAME transaction that removes the
-- evidence references. This ordering is the entire guarantee — the keys are committed BEFORE the only
-- pointer to them disappears, so a crash immediately after commit loses nothing and the worker resumes
-- from the recorded list. Tenant comes from the transaction GUCs, never from a parameter, so a caller
-- can only ever purge inside its own project.
--
-- The design also asks for an audit_logs row per action. That is written by the TypeScript layer via
-- domain/audit/writeAudit(), NOT here: audit_logs carries a prev_hash/row_hash chain computed in app
-- code, and reimplementing that chain in plpgsql to satisfy the wording would risk forking the chain.
-- The purge job and its per-object rows are themselves the durable record (tenant, reason, requester,
-- timestamp, per-object state and every failed attempt).
create or replace function app.purge_verification_evidence(
  p_evidence_ids uuid[], p_reason text)
returns uuid
language plpgsql security definer set search_path = pg_catalog as $fn$
declare
  v_job_id uuid;
  v_count bigint;
begin
  if p_reason is null or p_reason not in ('retention_expiry', 'erasure_request') then
    raise exception 'purge reason must be retention_expiry or erasure_request (got %)', p_reason
      using errcode = 'raise_exception';
  end if;
  if p_evidence_ids is null or array_length(p_evidence_ids, 1) is null then
    raise exception 'purge requires at least one evidence id' using errcode = 'raise_exception';
  end if;

  insert into public.verification_purge_jobs
    (org_id, project_id, reason, requested_by, status, object_count)
  values
    (app.current_org_id(), app.current_project_id(), p_reason, app.current_user_id(), 'open', 0)
  returning id into v_job_id;

  -- 1. Durably record every object the job must delete, derived from the evidence rows themselves.
  --    DISTINCT because one key may be referenced by more than one evidence row in the set.
  --    version_id is NULL today and that is deliberate, not an oversight: SubmittedArtifact
  --    (src/types/verification.ts) records only path/sha256/sizeBytes/storageKey, and PR-4 issues
  --    conditional-create keys unique per tenant, so there is no pinned version to capture yet. The
  --    column exists for when versioned objects appear; §3.2's "object keys AND versionIds" is met as
  --    far as the evidence record can currently express it.
  --    The jsonb field is "storageKey" (camelCase, as the app stores it) — NOT storage_key.
  --    PR-6 SEAM: quota_bytes is the committed amount to refund when this object is confirmed gone, and
  --    it comes from the object's own upload GRANT, not from the evidence artifact. committed_bytes was
  --    CREDITED from declared_size at finalize, so refunding any other number would drift the counter;
  --    evidence can also reference an object that never went through a grant (pre-PR-4, or direct
  --    ingest), and refunding bytes that were never charged would hand out free quota. coalesce(...,0) is
  --    the correct refund for "never charged". DISTINCT ON keeps one row per key even if two grants
  --    somehow share it, so a refund can never be double-counted.
  insert into public.verification_purge_job_objects
    (org_id, project_id, job_id, object_key, version_id, state, attempts, quota_bytes)
  select distinct on (a."storageKey")
    e.org_id, e.project_id, v_job_id, a."storageKey", null::text, 'pending', 0,
    coalesce(g.declared_size, 0)
  from public.verification_evidence e
    -- jsonb_typeof guard: jsonb_to_recordset RAISES on a non-array, so a single malformed artifacts
    -- payload would otherwise abort the entire purge. A bad row contributes no keys instead.
    cross join lateral jsonb_to_recordset(case when jsonb_typeof(e.artifacts) = 'array' then e.artifacts else '[]'::jsonb end)
      as a("storageKey" text)
    left join public.verification_upload_grants g
      on g.org_id = e.org_id and g.project_id = e.project_id and g.object_key = a."storageKey"
  where e.id = any(p_evidence_ids)
    and e.org_id = app.current_org_id()
    and e.project_id = app.current_project_id()
    and a."storageKey" is not null
    and a."storageKey" <> ''
  order by a."storageKey", g.declared_size desc nulls last
  on conflict (job_id, object_key) do nothing;

  select count(*) into v_count
  from public.verification_purge_job_objects
  where job_id = v_job_id;

  update public.verification_purge_jobs
     set object_count = v_count,
         -- A purge that references no objects has nothing to confirm gone, so it is complete at open.
         status = case when v_count = 0 then 'complete' else 'open' end,
         completed_at = case when v_count = 0 then now() else null end
   where id = v_job_id;

  -- 2. Only now remove the references. Same transaction, so the keys above are never orphaned.
  delete from public.verification_evidence
   where id = any(p_evidence_ids)
     and org_id = app.current_org_id()
     and project_id = app.current_project_id();

  return v_job_id;
end
$fn$;
alter function app.purge_verification_evidence(uuid[], text) owner to verification_retention_agent;
revoke all on function app.purge_verification_evidence(uuid[], text) from public;
-- Deliberately NOT granted to app_server: application code can never start a purge.
grant execute on function app.purge_verification_evidence(uuid[], text) to verification_retention_agent;

-- CONFIRM: mark one object gone. The job flips to 'complete' only when EVERY listed object is
-- confirmed deleted — never early, and never by a timer.
create or replace function app.record_verification_purge_object_deleted(p_object_id uuid)
returns boolean
language plpgsql security definer set search_path = pg_catalog as $fn$
declare
  v_job_id uuid;
  v_outstanding bigint;
  v_refund bigint;
begin
  update public.verification_purge_job_objects
     set state = 'deleted',
         deleted_at = coalesce(deleted_at, now()),
         attempts = attempts + 1,
         last_error = null
   where id = p_object_id
     and org_id = app.current_org_id()
     and project_id = app.current_project_id()
     and state <> 'deleted'
  returning job_id, quota_bytes into v_job_id, v_refund;

  if v_job_id is null then
    return false;  -- unknown, foreign, or already-confirmed object: idempotent no-op
  end if;

  select count(*) into v_outstanding
  from public.verification_purge_job_objects
  where job_id = v_job_id and state <> 'deleted';

  -- PR-6: the object is now provably gone, so its committed bytes stop occupying storage and go back to
  -- the tenant's quota. This is the ONLY place committed_bytes ever decreases, and it is driven by the
  -- same single-row state transition above (guarded by `state <> 'deleted'`), so a re-confirmation
  -- refunds nothing. It is NOT the timed reclamation Gate B forbids: nothing here is released on a
  -- clock or on URL expiry — the object has been confirmed absent.
  if v_refund > 0 then
    perform app.refund_verification_quota(v_refund);
  end if;

  if v_outstanding = 0 then
    update public.verification_purge_jobs
       set status = 'complete', completed_at = now()
     where id = v_job_id and status <> 'complete';
  end if;
  return true;
end
$fn$;
alter function app.record_verification_purge_object_deleted(uuid) owner to verification_retention_agent;
revoke all on function app.record_verification_purge_object_deleted(uuid) from public;
grant execute on function app.record_verification_purge_object_deleted(uuid) to verification_retention_agent;

-- RETRY: record a transient failure. There is no terminal 'failed' state by design — a failure raises
-- the attempt count and leaves the object pending, so the worker retries and the job stays open. An
-- object is never silently skipped.
create or replace function app.record_verification_purge_object_failure(p_object_id uuid, p_error text)
returns void
language plpgsql security definer set search_path = pg_catalog as $fn$
begin
  update public.verification_purge_job_objects
     set attempts = attempts + 1,
         last_error = left(coalesce(p_error, 'unknown'), 2000)
   where id = p_object_id
     and org_id = app.current_org_id()
     and project_id = app.current_project_id()
     and state <> 'deleted';
end
$fn$;
alter function app.record_verification_purge_object_failure(uuid, text) owner to verification_retention_agent;
revoke all on function app.record_verification_purge_object_failure(uuid, text) from public;
grant execute on function app.record_verification_purge_object_failure(uuid, text) to verification_retention_agent;

-- ─────────────────── VER-002 PR-6: aggregate storage quota (reserve + finalize) ───────────────────
-- Design §4.6, as corrected by Gate B. The quota row is the single serialization point: reservations
-- contend on one row per tenant via a conditional UPDATE that fails atomically, so concurrent grant
-- issuance cannot oversubscribe a project.
--
-- A narrowly-privileged owner role, mirroring verification_key_reader (PR-2). NOLOGIN: nothing ever
-- connects as it. BYPASSRLS so the DEFINER functions below can maintain the counter row while the
-- functions themselves derive the tenant from the transaction GUCs — never from a parameter.
--
-- app_server gets EXECUTE on the reserve/release/finalize functions and SELECT on the table (so a UI can
-- show usage) and NOTHING else. That is the point: a compromised or buggy request handler cannot raise
-- cap_bytes, cannot decrement a counter, and cannot mint quota — it can only ask for a reservation and be
-- told no.
do $$
begin
  if not exists (select from pg_roles where rolname = 'verification_quota_agent') then
    create role verification_quota_agent nologin nosuperuser bypassrls;
  end if;
  alter role verification_quota_agent nologin nosuperuser bypassrls nocreatedb nocreaterole;
end
$$;
grant usage, create on schema app to verification_quota_agent;
grant usage on schema public to verification_quota_agent;
grant execute on function app.current_user_id(), app.current_org_id(), app.current_project_id() to verification_quota_agent;

do $$
begin
  if to_regclass('public.verification_storage_quota') is not null then
    revoke all on verification_storage_quota from app_server;
    -- Read-only for the app: usage can be displayed, never adjusted.
    grant select on verification_storage_quota to app_server;
    grant select, insert, update on verification_storage_quota to verification_quota_agent;
    alter table verification_storage_quota enable row level security;
    alter table verification_storage_quota force row level security;
    drop policy if exists verification_storage_quota_tenant on verification_storage_quota;
    execute
      'create policy verification_storage_quota_tenant on verification_storage_quota
         using (org_id = app.current_org_id() and project_id = app.current_project_id())
         with check (org_id = app.current_org_id() and project_id = app.current_project_id())';
  end if;
end
$$;

-- RESERVE. The whole of §4.6 in one statement: increment only if the result still fits under the cap.
-- Returns true when the reservation was taken, false when it would exceed the cap. There is no window
-- between the test and the increment because they are the same UPDATE, so N concurrent callers serialize
-- on the row and at most the ones that fit succeed.
--
-- The row is seeded on first use with the caller-supplied default cap, so enabling quota does not require
-- a backfill and PR-4's existing grant path keeps working.
create or replace function app.reserve_verification_quota(p_bytes bigint, p_default_cap_bytes bigint)
returns boolean
language plpgsql security definer set search_path = pg_catalog as $fn$
declare
  v_updated int;
begin
  if p_bytes is null or p_bytes < 0 then
    raise exception 'reserve_verification_quota: bytes must be >= 0 (got %)', p_bytes using errcode = 'raise_exception';
  end if;
  if p_default_cap_bytes is null or p_default_cap_bytes < 0 then
    raise exception 'reserve_verification_quota: default cap must be >= 0' using errcode = 'raise_exception';
  end if;
  if p_bytes = 0 then
    return true;  -- a zero-byte artifact consumes no quota; nothing to serialize on
  end if;

  insert into public.verification_storage_quota (org_id, project_id, cap_bytes)
  values (app.current_org_id(), app.current_project_id(), p_default_cap_bytes)
  on conflict (org_id, project_id) do nothing;

  update public.verification_storage_quota
     set reserved_bytes = reserved_bytes + p_bytes,
         updated_at = now()
   where org_id = app.current_org_id()
     and project_id = app.current_project_id()
     and reserved_bytes + committed_bytes + p_bytes <= cap_bytes;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end
$fn$;
alter function app.reserve_verification_quota(bigint, bigint) owner to verification_quota_agent;
revoke all on function app.reserve_verification_quota(bigint, bigint) from public;
grant execute on function app.reserve_verification_quota(bigint, bigint) to app_server;

-- RELEASE A RESERVATION THAT WAS NEVER ATTACHED TO A GRANT.
--
-- Read this before assuming it violates Gate B, because it does not. Gate B forbids releasing a
-- reservation for a grant that EXISTS and whose bytes might still land. This undoes a reservation taken
-- moments earlier in the SAME transaction when the grant insert turned out to be a de-duplicated hit, so
-- no new grant was created and no bytes can ever land against it. Without this, re-requesting an
-- identical grant would silently consume quota every time.
--
-- It is deliberately not reachable on any other path: there is no timer, no expiry hook, and no caller
-- outside the grant-issuance transaction.
create or replace function app.release_verification_quota_reservation(p_bytes bigint)
returns void
language plpgsql security definer set search_path = pg_catalog as $fn$
begin
  if p_bytes is null or p_bytes <= 0 then
    return;
  end if;
  update public.verification_storage_quota
     set reserved_bytes = greatest(0, reserved_bytes - p_bytes),
         updated_at = now()
   where org_id = app.current_org_id()
     and project_id = app.current_project_id();
end
$fn$;
alter function app.release_verification_quota_reservation(bigint) owner to verification_quota_agent;
revoke all on function app.release_verification_quota_reservation(bigint) from public;
grant execute on function app.release_verification_quota_reservation(bigint) to app_server;

-- FINALIZE. Moves bytes from reserved to committed and CHANGES THE TOTAL NOT AT ALL. The object now
-- occupies storage and keeps counting against the cap; finalize frees nothing. This is the single most
-- misread line of §4.6, so the arithmetic is deliberately symmetric and the test asserts the total.
--
-- Returns false when there was not enough reserved to move, which means the caller is finalizing
-- something it never reserved (a double-finalize, or a grant from before quota was enabled). It does NOT
-- invent committed bytes in that case.
create or replace function app.finalize_verification_quota(p_bytes bigint)
returns boolean
language plpgsql security definer set search_path = pg_catalog as $fn$
declare
  v_updated int;
begin
  if p_bytes is null or p_bytes < 0 then
    raise exception 'finalize_verification_quota: bytes must be >= 0 (got %)', p_bytes using errcode = 'raise_exception';
  end if;
  if p_bytes = 0 then
    return true;
  end if;
  update public.verification_storage_quota
     set reserved_bytes = reserved_bytes - p_bytes,
         committed_bytes = committed_bytes + p_bytes,
         updated_at = now()
   where org_id = app.current_org_id()
     and project_id = app.current_project_id()
     and reserved_bytes >= p_bytes;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end
$fn$;
alter function app.finalize_verification_quota(bigint) owner to verification_quota_agent;
revoke all on function app.finalize_verification_quota(bigint) from public;
grant execute on function app.finalize_verification_quota(bigint) to app_server;

-- REFUND. The ONLY path by which committed_bytes ever decreases, and it is reachable ONLY from PR-7's
-- confirmed-deletion function — app_server is deliberately NOT granted execute, so no request handler can
-- return quota to itself. The bytes are given back because the object has been confirmed absent, not
-- because a clock expired.
create or replace function app.refund_verification_quota(p_bytes bigint)
returns void
language plpgsql security definer set search_path = pg_catalog as $fn$
begin
  if p_bytes is null or p_bytes <= 0 then
    return;
  end if;
  -- greatest(0, …) is defence in depth: the committed_bytes >= 0 CHECK would refuse a negative outright,
  -- and failing a purge confirmation over an accounting drift would be the wrong trade — the object IS
  -- gone, and refusing here would strand the purge job open forever.
  update public.verification_storage_quota
     set committed_bytes = greatest(0, committed_bytes - p_bytes),
         updated_at = now()
   where org_id = app.current_org_id()
     and project_id = app.current_project_id();
end
$fn$;
alter function app.refund_verification_quota(bigint) owner to verification_quota_agent;
revoke all on function app.refund_verification_quota(bigint) from public;
grant execute on function app.refund_verification_quota(bigint) to verification_retention_agent;
-- ─────────────────── KINEMA Gate 4B: dedicated bridge receiver ───────────────────
-- These machine-auth tables are pre-tenant by design. app_server receives NO direct table
-- privileges. Its only access is through three fixed SECURITY DEFINER functions owned by a
-- login-less, narrowly-granted role. Tables have RLS enabled with no policies; only the BYPASSRLS
-- function owner and the migration owner used by the explicit admin helper can reach rows. The block is guarded because CURRENT rls.sql
-- is also exercised against accepted legacy schemas before migration 0091 exists.
do $$
begin
  if not exists (select from pg_roles where rolname = 'kinema_bridge_gateway') then
    create role kinema_bridge_gateway nologin nosuperuser bypassrls;
  end if;
  alter role kinema_bridge_gateway nologin nosuperuser bypassrls nocreatedb nocreaterole;
end
$$;
grant usage, create on schema app to kinema_bridge_gateway;
grant usage on schema public to kinema_bridge_gateway;

do $$
begin
  if to_regclass('public.kinema_bridge_credentials') is not null then
    revoke all on kinema_bridge_credentials, kinema_bridge_controls,
      kinema_bridge_receipts, kinema_bridge_audit_logs from app_server;
    grant select, update on kinema_bridge_credentials to kinema_bridge_gateway;
    -- PostgreSQL row-locking clauses require UPDATE privilege even for FOR SHARE. The role is
    -- NOLOGIN and reaches this table only through the fixed function below; app_server still has none.
    grant select, update on kinema_bridge_controls to kinema_bridge_gateway;
    grant select, insert on kinema_bridge_receipts, kinema_bridge_audit_logs to kinema_bridge_gateway;
    grant usage on all sequences in schema public to kinema_bridge_gateway;

    alter table kinema_bridge_credentials enable row level security;
    alter table kinema_bridge_controls enable row level security;
    alter table kinema_bridge_receipts enable row level security;
    alter table kinema_bridge_audit_logs enable row level security;
  end if;
end
$$;

create or replace function app.lookup_kinema_bridge_credential(p_credential_id uuid)
returns table (
  credential_id uuid, bridge_id text, workspace_key text, host_instance_id uuid,
  token_hash_hex text, token_salt_hex text, enabled boolean, paused boolean,
  kill_switch_tripped boolean, revoked_at timestamptz, expires_at timestamptz,
  control_version integer
)
language plpgsql stable security definer set search_path = pg_catalog as $fn$
begin
  return query
    select c.id, c.bridge_id, c.workspace_key, c.host_instance_id,
           c.secret_hash, c.secret_salt, c.enabled,
           (ctl.state = 'paused'), (ctl.state = 'killed'), c.revoked_at, c.expires_at,
           ctl.control_version
      from public.kinema_bridge_credentials c
      join public.kinema_bridge_controls ctl
        on ctl.bridge_id = c.bridge_id and ctl.workspace_key = c.workspace_key
     where c.id = p_credential_id;
end
$fn$;
alter function app.lookup_kinema_bridge_credential(uuid) owner to kinema_bridge_gateway;
revoke all on function app.lookup_kinema_bridge_credential(uuid) from public;
grant execute on function app.lookup_kinema_bridge_credential(uuid) to app_server;

create or replace function app.accept_kinema_bridge_request(
  p_credential_id uuid,
  p_request_id uuid,
  p_sequence bigint,
  p_request_sha256 text,
  p_request_kind text,
  p_expected_control_version integer,
  p_first_audit_sequence bigint,
  p_first_audit_previous_hash text,
  p_last_audit_sequence bigint,
  p_last_audit_hash text,
  p_report_evidence jsonb,
  p_response jsonb
)
returns table (outcome text, reason_code text, stored_response jsonb)
language plpgsql volatile security definer set search_path = pg_catalog as $fn$
declare
  v_bridge_id text;
  v_workspace_key text;
  v_last_sequence bigint;
  v_last_audit_sequence bigint;
  v_last_audit_hash text;
  v_control_version integer;
  v_control_state text;
  v_prior_sequence bigint;
  v_prior_sha256 text;
  v_prior_response jsonb;
begin
  select bridge_id, workspace_key, last_sequence, last_audit_sequence, last_audit_hash
    into v_bridge_id, v_workspace_key, v_last_sequence, v_last_audit_sequence, v_last_audit_hash
    from public.kinema_bridge_credentials
   where id = p_credential_id
   for update;
  if not found then
    return query select 'rejected'::text, 'request_conflict'::text, null::jsonb;
    return;
  end if;
  select control_version, state into v_control_version, v_control_state
    from public.kinema_bridge_controls
   where bridge_id = v_bridge_id and workspace_key = v_workspace_key
   for share;
  if not found or v_control_version <> p_expected_control_version or v_control_state <> 'active' then
    return query select 'rejected'::text, 'control_changed'::text, null::jsonb;
    return;
  end if;

  select sequence, request_sha256, response into v_prior_sequence, v_prior_sha256, v_prior_response
    from public.kinema_bridge_receipts
   where credential_id = p_credential_id and request_id = p_request_id;
  if found then
    if v_prior_sequence = p_sequence and v_prior_sha256 = p_request_sha256 then
      return query select 'replayed'::text, null::text, v_prior_response;
    else
      return query select 'rejected'::text, 'request_conflict'::text, null::jsonb;
    end if;
    return;
  end if;
  if p_sequence <= v_last_sequence then
    return query select 'rejected'::text, 'sequence_replay'::text, null::jsonb;
    return;
  end if;
  if p_sequence <> v_last_sequence + 1 then
    return query select 'rejected'::text, 'sequence_gap'::text, null::jsonb;
    return;
  end if;
  if p_request_kind = 'audit_batch' and
     (p_first_audit_sequence is null or p_last_audit_sequence is null or p_last_audit_hash is null or
      p_first_audit_sequence <> v_last_audit_sequence + 1 or
      p_first_audit_previous_hash is distinct from v_last_audit_hash) then
    return query select 'rejected'::text, 'audit_chain_conflict'::text, null::jsonb;
    return;
  end if;

  insert into public.kinema_bridge_receipts
    (id, credential_id, request_id, sequence, request_sha256, request_kind,
     report_evidence, response, received_at)
  values
    ((p_response->>'receiptId')::uuid, p_credential_id, p_request_id, p_sequence,
     p_request_sha256, p_request_kind, coalesce(p_report_evidence, '{}'::jsonb),
     p_response, (p_response->>'receivedAt')::timestamptz);

  update public.kinema_bridge_credentials
     set last_sequence = p_sequence,
         last_audit_sequence = case when p_request_kind = 'audit_batch' then p_last_audit_sequence else last_audit_sequence end,
         last_audit_hash = case when p_request_kind = 'audit_batch' then p_last_audit_hash else last_audit_hash end,
         updated_at = now()
   where id = p_credential_id;
  return query select 'accepted'::text, null::text, p_response;
end
$fn$;
alter function app.accept_kinema_bridge_request(uuid, uuid, bigint, text, text, integer, bigint, text, bigint, text, jsonb, jsonb)
  owner to kinema_bridge_gateway;
revoke all on function app.accept_kinema_bridge_request(uuid, uuid, bigint, text, text, integer, bigint, text, bigint, text, jsonb, jsonb)
  from public;
grant execute on function app.accept_kinema_bridge_request(uuid, uuid, bigint, text, text, integer, bigint, text, bigint, text, jsonb, jsonb)
  to app_server;

create or replace function app.append_kinema_bridge_audit(
  p_occurred_at timestamptz,
  p_credential_id uuid,
  p_host_instance_id uuid,
  p_request_id uuid,
  p_sequence bigint,
  p_request_sha256 text,
  p_auth_outcome text,
  p_sequence_outcome text,
  p_disposition text,
  p_reason_code text
)
returns void
language plpgsql volatile security definer set search_path = pg_catalog as $fn$
begin
  if p_sequence_outcome = 'replayed' then
    return;
  end if;
  insert into public.kinema_bridge_audit_logs
    (occurred_at, credential_id, host_instance_id, request_id, sequence, request_sha256,
     auth_outcome, sequence_outcome, disposition, reason_code)
  values
    (p_occurred_at, p_credential_id, p_host_instance_id, p_request_id, p_sequence,
     p_request_sha256, p_auth_outcome, p_sequence_outcome, p_disposition, p_reason_code)
  on conflict (credential_id, request_id, request_sha256, auth_outcome, sequence_outcome, disposition, reason_code)
  do nothing;
end
$fn$;
alter function app.append_kinema_bridge_audit(timestamptz, uuid, uuid, uuid, bigint, text, text, text, text, text)
  owner to kinema_bridge_gateway;
revoke all on function app.append_kinema_bridge_audit(timestamptz, uuid, uuid, uuid, bigint, text, text, text, text, text)
  from public;
grant execute on function app.append_kinema_bridge_audit(timestamptz, uuid, uuid, uuid, bigint, text, text, text, text, text)
  to app_server;
