-- Migration 004: Ensure users.otp_code can store 64-character SHA-256 OTP hashes
-- Idempotent: safe to re-run even if column is already TEXT.

ALTER TABLE public.users
  ALTER COLUMN otp_code TYPE text;
