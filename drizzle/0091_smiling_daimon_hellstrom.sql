CREATE TABLE "kinema_bridge_audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"credential_id" uuid,
	"host_instance_id" uuid,
	"request_id" uuid,
	"sequence" bigint,
	"request_sha256" text,
	"auth_outcome" text NOT NULL,
	"sequence_outcome" text NOT NULL,
	"disposition" text NOT NULL,
	"reason_code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kinema_bridge_audit_logs_auth_ck" CHECK ("kinema_bridge_audit_logs"."auth_outcome" in ('not_attempted','accepted','rejected')),
	CONSTRAINT "kinema_bridge_audit_logs_sequence_ck" CHECK ("kinema_bridge_audit_logs"."sequence_outcome" in ('not_attempted','accepted','replayed','rejected')),
	CONSTRAINT "kinema_bridge_audit_logs_disposition_ck" CHECK ("kinema_bridge_audit_logs"."disposition" in ('idle','pause','stop','upgrade_required','rejected')),
	CONSTRAINT "kinema_bridge_audit_logs_reason_ck" CHECK (length("kinema_bridge_audit_logs"."reason_code") between 1 and 80),
	CONSTRAINT "kinema_bridge_audit_logs_digest_ck" CHECK ("kinema_bridge_audit_logs"."request_sha256" is null or "kinema_bridge_audit_logs"."request_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "kinema_bridge_controls" (
	"bridge_id" text NOT NULL,
	"workspace_key" text NOT NULL,
	"state" text DEFAULT 'killed' NOT NULL,
	"control_version" integer DEFAULT 1 NOT NULL,
	"reason_code" text DEFAULT 'not_authorized' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kinema_bridge_controls_scope_uq" UNIQUE("bridge_id","workspace_key"),
	CONSTRAINT "kinema_bridge_controls_bridge_ck" CHECK ("kinema_bridge_controls"."bridge_id" = 'kinema-local-v1'),
	CONSTRAINT "kinema_bridge_controls_workspace_ck" CHECK ("kinema_bridge_controls"."workspace_key" = 'cosmic-core'),
	CONSTRAINT "kinema_bridge_controls_state_ck" CHECK ("kinema_bridge_controls"."state" in ('active','paused','killed')),
	CONSTRAINT "kinema_bridge_controls_version_ck" CHECK ("kinema_bridge_controls"."control_version" > 0),
	CONSTRAINT "kinema_bridge_controls_reason_ck" CHECK (length("kinema_bridge_controls"."reason_code") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "kinema_bridge_credentials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bridge_id" text NOT NULL,
	"workspace_key" text NOT NULL,
	"host_instance_id" uuid NOT NULL,
	"secret_hash" text NOT NULL,
	"secret_salt" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_sequence" bigint DEFAULT 0 NOT NULL,
	"last_audit_sequence" bigint DEFAULT 0 NOT NULL,
	"last_audit_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kinema_bridge_credentials_identity_uq" UNIQUE("bridge_id","workspace_key","host_instance_id"),
	CONSTRAINT "kinema_bridge_credentials_bridge_ck" CHECK ("kinema_bridge_credentials"."bridge_id" = 'kinema-local-v1'),
	CONSTRAINT "kinema_bridge_credentials_workspace_ck" CHECK ("kinema_bridge_credentials"."workspace_key" = 'cosmic-core'),
	CONSTRAINT "kinema_bridge_credentials_hash_ck" CHECK ("kinema_bridge_credentials"."secret_hash" ~ '^[0-9a-f]{128}$'),
	CONSTRAINT "kinema_bridge_credentials_salt_ck" CHECK ("kinema_bridge_credentials"."secret_salt" ~ '^[0-9a-f]{32}$'),
	CONSTRAINT "kinema_bridge_credentials_sequence_ck" CHECK ("kinema_bridge_credentials"."last_sequence" >= 0 and "kinema_bridge_credentials"."last_audit_sequence" >= 0),
	CONSTRAINT "kinema_bridge_credentials_audit_hash_ck" CHECK ("kinema_bridge_credentials"."last_audit_hash" is null or "kinema_bridge_credentials"."last_audit_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "kinema_bridge_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"credential_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"sequence" bigint NOT NULL,
	"request_sha256" text NOT NULL,
	"request_kind" text NOT NULL,
	"report_evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"response" jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kinema_bridge_receipts_sequence_ck" CHECK ("kinema_bridge_receipts"."sequence" > 0),
	CONSTRAINT "kinema_bridge_receipts_digest_ck" CHECK ("kinema_bridge_receipts"."request_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "kinema_bridge_receipts_kind_ck" CHECK ("kinema_bridge_receipts"."request_kind" in ('poll','audit_batch','inventory_report')),
	CONSTRAINT "kinema_bridge_receipts_evidence_size_ck" CHECK (octet_length("kinema_bridge_receipts"."report_evidence"::text) <= 2048),
	CONSTRAINT "kinema_bridge_receipts_response_size_ck" CHECK (octet_length("kinema_bridge_receipts"."response"::text) <= 4096)
);
--> statement-breakpoint
ALTER TABLE "kinema_bridge_receipts" ADD CONSTRAINT "kinema_bridge_receipts_credential_id_kinema_bridge_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."kinema_bridge_credentials"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "kinema_bridge_audit_logs_decision_uq" ON "kinema_bridge_audit_logs" USING btree ("credential_id","request_id","request_sha256","auth_outcome","sequence_outcome","disposition","reason_code");--> statement-breakpoint
CREATE INDEX "kinema_bridge_audit_logs_created_idx" ON "kinema_bridge_audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "kinema_bridge_credentials_scope_idx" ON "kinema_bridge_credentials" USING btree ("bridge_id","workspace_key");--> statement-breakpoint
CREATE UNIQUE INDEX "kinema_bridge_receipts_request_uq" ON "kinema_bridge_receipts" USING btree ("credential_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "kinema_bridge_receipts_sequence_uq" ON "kinema_bridge_receipts" USING btree ("credential_id","sequence");