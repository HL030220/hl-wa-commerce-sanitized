CREATE TABLE IF NOT EXISTS wa_webhook_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text NOT NULL,
  account_id text NOT NULL,
  event_key text NOT NULL,
  type text NOT NULL,
  conversation_key text,
  normalized_payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  received_at timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  UNIQUE (provider, account_id, event_key)
);

CREATE INDEX IF NOT EXISTS wa_webhook_ctwa_referral_idx
  ON wa_webhook_events (conversation_key, (normalized_payload->>'occurredAt') DESC, id DESC)
  WHERE provider = 'meta_cloud' AND normalized_payload ? 'referral';

CREATE TABLE IF NOT EXISTS wa_notifications (
  id uuid PRIMARY KEY,
  kind text NOT NULL,
  business_key text NOT NULL UNIQUE,
  order_id text,
  conversation_key text,
  order_ref text,
  provider text NOT NULL,
  account_id text NOT NULL,
  recipient_e164 text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','sending','retry_wait','accepted','delivered','failed','unknown','canceled')),
  send_cycle integer NOT NULL DEFAULT 1,
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  active_attempt_id uuid,
  lease_expires_at timestamptz,
  retryable boolean NOT NULL DEFAULT false,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wa_notifications_due_idx
  ON wa_notifications (next_attempt_at, id) WHERE status IN ('pending', 'retry_wait');
CREATE INDEX IF NOT EXISTS wa_notifications_expired_idx
  ON wa_notifications (lease_expires_at, id) WHERE status = 'sending';

CREATE TABLE IF NOT EXISTS wa_send_attempts (
  id uuid PRIMARY KEY,
  notification_id uuid NOT NULL REFERENCES wa_notifications(id),
  send_cycle integer NOT NULL,
  attempt_no integer NOT NULL,
  status text NOT NULL CHECK (status IN ('prepared','dispatching','abandoned','accepted','delivered','failed','retryable_rejection','permanent_rejection','unknown','canceled')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  provider text NOT NULL,
  account_id text NOT NULL,
  provider_message_id text,
  error_class text,
  error_code text,
  retry_after_at timestamptz,
  last_receipt_at timestamptz,
  UNIQUE (notification_id, send_cycle, attempt_no),
  UNIQUE (provider, account_id, provider_message_id)
);

CREATE TABLE IF NOT EXISTS wa_notification_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  notification_id uuid NOT NULL REFERENCES wa_notifications(id),
  attempt_id uuid REFERENCES wa_send_attempts(id),
  status text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS wa_notification_history_task_idx ON wa_notification_history (notification_id, id);
CREATE INDEX IF NOT EXISTS wa_webhook_status_due_idx
  ON wa_webhook_events (next_attempt_at, id)
  WHERE type = 'message_status' AND status IN ('pending', 'awaiting_match');

CREATE TABLE IF NOT EXISTS wa_admin_actions (
  actor_id text NOT NULL,
  action text NOT NULL,
  target_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  request_fingerprint text NOT NULL,
  reason text NOT NULL,
  evidence_ref text,
  evidence jsonb,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, action, target_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS wa_order_reconcile_checkpoint (
  consumer text PRIMARY KEY,
  started_at timestamptz NOT NULL,
  window_from timestamptz NOT NULL,
  window_before timestamptz,
  cursor_order_created_at timestamptz,
  cursor_order_id text
);

ALTER TABLE wa_webhook_events
  ADD COLUMN IF NOT EXISTS rule_handoff_reason text,
  ADD COLUMN IF NOT EXISTS processing_token uuid,
  ADD COLUMN IF NOT EXISTS processing_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS processing_reason text;

CREATE INDEX IF NOT EXISTS wa_webhook_inbound_due_idx ON wa_webhook_events (id)
  WHERE type = 'inbound_text' AND status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS wa_webhook_conversation_idx ON wa_webhook_events (conversation_key, id)
  WHERE type = 'inbound_text';

CREATE TABLE IF NOT EXISTS wa_conversations (
  conversation_key text PRIMARY KEY,
  version bigint NOT NULL DEFAULT 0,
  last_closed_at timestamptz,
  reconcile_mute_at timestamptz
);

ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS order_miss_count integer NOT NULL DEFAULT 0;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS last_order_miss_at timestamptz;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_context jsonb;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_context_until timestamptz;

CREATE TABLE IF NOT EXISTS wa_handoffs (
  id uuid PRIMARY KEY,
  conversation_key text NOT NULL REFERENCES wa_conversations(conversation_key),
  status text NOT NULL CHECK (status IN ('open', 'closed')),
  version bigint NOT NULL,
  reason text NOT NULL,
  trigger_event_id bigint NOT NULL REFERENCES wa_webhook_events(id),
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  closed_by text
);
CREATE UNIQUE INDEX IF NOT EXISTS wa_handoffs_open_idx ON wa_handoffs (conversation_key) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS wa_handoffs_recent_idx ON wa_handoffs (opened_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS wa_handoffs_conversation_idx ON wa_handoffs (conversation_key);
CREATE INDEX IF NOT EXISTS wa_admin_handoff_notes_idx ON wa_admin_actions (target_id)
  WHERE action IN ('handoff_note', 'handoff_close');
CREATE INDEX IF NOT EXISTS wa_conversations_mute_due_idx ON wa_conversations (reconcile_mute_at)
  WHERE reconcile_mute_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS wa_ai_tasks (
  event_id bigint PRIMARY KEY REFERENCES wa_webhook_events(id),
  token_hash text UNIQUE,
  version bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  order_number text,
  result jsonb
);

ALTER TABLE wa_notifications ADD COLUMN IF NOT EXISTS conversation_version bigint;
CREATE INDEX IF NOT EXISTS wa_notifications_conversation_idx ON wa_notifications (conversation_key, id)
  WHERE conversation_key IS NOT NULL;
