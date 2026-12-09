-- Migration 006: Device Heartbeat & Silent FCM Uninstall Detection (T15d)
-- Idempotent migration (IF NOT EXISTS). Run BEFORE deploying heartbeat backend.

ALTER TABLE public.devices
  ADD COLUMN IF NOT EXISTS device_secret_hash text,
  ADD COLUMN IF NOT EXISTS last_seen_at timestamp with time zone NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_stale_alert_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS uninstalled_detected_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS idx_devices_last_seen_at
  ON public.devices (last_seen_at);
