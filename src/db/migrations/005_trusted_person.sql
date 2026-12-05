-- Migration 005: T15 Orang Terpercaya (Trusted Person), Persetujuan (Unlock Requests), & Devices
-- Idempotent migration (IF NOT EXISTS). Run BEFORE deploying T15a backend.

-- 1. TRUSTED RELATIONS TABLE
CREATE TABLE IF NOT EXISTS public.trusted_relations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  trusted_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  status character varying(30) NOT NULL CHECK (
    status IN ('invited', 'active', 'pending_removal', 'revoked', 'declined', 'expired', 'cancelled')
  ),
  invited_at timestamp with time zone NOT NULL DEFAULT now(),
  invite_expires_at timestamp with time zone NOT NULL,
  accepted_at timestamp with time zone,
  removal_requested_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  removal_effective_at timestamp with time zone,
  ended_at timestamp with time zone,
  CONSTRAINT trusted_relations_pkey PRIMARY KEY (id),
  CONSTRAINT trusted_relations_no_self CHECK (owner_id <> trusted_id)
);

-- At most one open relation ('invited', 'active', 'pending_removal') per owner
CREATE UNIQUE INDEX IF NOT EXISTS idx_trusted_relations_owner_open
  ON public.trusted_relations (owner_id)
  WHERE status IN ('invited', 'active', 'pending_removal');

CREATE INDEX IF NOT EXISTS idx_trusted_relations_trusted_id
  ON public.trusted_relations (trusted_id);

CREATE INDEX IF NOT EXISTS idx_trusted_relations_status
  ON public.trusted_relations (status);

-- 2. UNLOCK REQUESTS TABLE
CREATE TABLE IF NOT EXISTS public.unlock_requests (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  trusted_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  relation_id uuid NOT NULL REFERENCES public.trusted_relations(id) ON DELETE CASCADE,
  kind character varying(30) NOT NULL CHECK (kind IN ('temp_pass', 'loosen_rule')),
  app_label character varying(120) NOT NULL,
  requested_minutes integer NOT NULL DEFAULT 10,
  change_summary text,
  reason text NOT NULL CHECK (char_length(reason) >= 15 AND char_length(reason) <= 280),
  status character varying(30) NOT NULL CHECK (
    status IN ('pending', 'approved', 'denied', 'expired', 'cancelled', 'consumed')
  ),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone NOT NULL,
  decided_at timestamp with time zone,
  consume_deadline timestamp with time zone,
  consumed_at timestamp with time zone,
  consume_key character varying(128),
  CONSTRAINT unlock_requests_pkey PRIMARY KEY (id)
);

-- At most one pending request per owner at any time
CREATE UNIQUE INDEX IF NOT EXISTS idx_unlock_requests_owner_pending
  ON public.unlock_requests (owner_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_unlock_requests_trusted_status_created
  ON public.unlock_requests (trusted_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_unlock_requests_owner_created
  ON public.unlock_requests (owner_id, created_at DESC);

-- 3. DEVICES TABLE (FCM push tokens per user device; no heartbeat columns in T15a)
CREATE TABLE IF NOT EXISTS public.devices (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  device_id character varying(128) NOT NULL,
  fcm_token text,
  app_version character varying(40),
  platform character varying(20) NOT NULL DEFAULT 'android',
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT devices_pkey PRIMARY KEY (id),
  CONSTRAINT devices_user_device_unique UNIQUE (user_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_devices_user_id
  ON public.devices (user_id);
