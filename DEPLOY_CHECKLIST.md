# DEPLOY_CHECKLIST.md — Panduan Deploy & Uji Produksi Jeda Backend

Dokumen ini memastikan perubahan keamanan backend (`003_security_hardening.sql`, OTP hash, rate limiting DB, JWT 7 hari + `token_version`, dan CORS) berjalan mulus di Vercel tanpa *downtime*.

---

## 1. Urutan Wajib: Migrasi Database DULU, Baru Deploy!

> **PENTING:** Jalankan migrasi SQL di bawah ini **sebelum** men-deploy kode baru ke Vercel, karena middleware autentikasi (`auth.js`) dan rate limiter (`rateLimit.js`) langsung membaca kolom `token_version`, `otp_attempts`, dan tabel `auth_rate_limits`.

1. Buka **Supabase Dashboard > SQL Editor**.
2. Jalankan migrasi berurutan:
   - [`src/db/migrations/003_security_hardening.sql`](./src/db/migrations/003_security_hardening.sql) (`otp_attempts`, `token_version`, `auth_rate_limits`).
   - [`src/db/migrations/004_fix_otp_column.sql`](./src/db/migrations/004_fix_otp_column.sql) (`ALTER TABLE public.users ALTER COLUMN otp_code TYPE text;` — idempoten, memastikan hash SHA-256 64 karakter tidak terpotong).
   - [`src/db/migrations/005_trusted_person.sql`](./src/db/migrations/005_trusted_person.sql) (**T15a — WAJIB dijalankan SEBELUM deploy T15a**: membuat tabel `trusted_relations`, `unlock_requests`, dan `devices` beserta unique index parsial & constraint).
   - [`src/db/migrations/006_device_heartbeat.sql`](./src/db/migrations/006_device_heartbeat.sql) (**T15d — WAJIB dijalankan SEBELUM deploy Heartbeat**: menambah `device_secret_hash`, `last_seen_at`, `last_stale_alert_at`, & `uninstalled_detected_at` pada `public.devices`).
3. Verifikasi tabel & kolom sudah terbuat:
   ```sql
   SELECT column_name, data_type, character_maximum_length
   FROM information_schema.columns
   WHERE table_name = 'users' AND column_name IN ('otp_code', 'otp_attempts', 'token_version');

   SELECT to_regclass('public.auth_rate_limits'),
          to_regclass('public.trusted_relations'),
          to_regclass('public.unlock_requests'),
          to_regclass('public.devices');
   ```
4. Setelah verifikasi sukses, baru lakukan deploy / re-deploy di **Vercel**.

---

## 2. Environment Variables Wajib di Vercel

Pastikan seluruh variabel berikut terisi di **Vercel Dashboard > Project Settings > Environment Variables**:

| Variabel | Wajib | Keterangan / Nilai yang Disarankan |
|---|---|---|
| `DATABASE_URL` | Ya | Connection string PostgreSQL / Supabase Transaction Pooler |
| `JWT_SECRET` | Ya | String acak kuat minimal 32 karakter |
| `JWT_EXPIRES_IN` | **Cek Manual!** | Kode membaca `process.env.JWT_EXPIRES_IN \|\| '7d'`. **Pastikan di Vercel nilainya diubah ke `7d`** (atau dihapus agar memakai default `7d`), **jangan dibiarkan `30d`**. |
| `ALLOWED_ORIGINS` | Ya | Origin browser yang diizinkan (pisahkan koma), misal: `https://jeda-landing-page.vercel.app` |
| `FIREBASE_PROJECT_ID` | Ya | Firebase Project ID untuk verifikasi Google Sign-In |
| `FIREBASE_CLIENT_EMAIL` | Ya | Service account email Firebase Admin |
| `FIREBASE_PRIVATE_KEY` | Ya | Private key Firebase Admin (dengan `\n`) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | Ya | Konfigurasi SMTP pengirim OTP (misal `smtp.gmail.com`, `587`, `false`) |
| `SMTP_USER`, `SMTP_PASS` | Ya | Kredensial SMTP / App Password |
| `SMTP_FROM_NAME`, `SMTP_FROM_EMAIL` | Opsional | Default: `Jeda App` / `noreply@jedaapp.com` |
| `NODE_ENV` | Ya | `production` |
| `CRON_SECRET` | Ya (untuk T15d Heartbeat) | String acak kuat minimal 32 karakter — pasang nilai yang **sama** di Vercel Env & GitHub Actions Secrets (`CRON_SECRET`) agar cron `.github/workflows/heartbeat-cron.yml` terautentikasi. |

> **PERINGATAN KONSTANTA KEBIJAKAN T15 (`src/config/policy.js`):**
> Jangan pernah menyetel env override konstanta kebijakan (seperti `TRUSTED_REMOVAL_COOLDOWN_HOURS`, `UNLOCK_REQUEST_TTL_MINUTES`, `UNLOCK_REQUESTS_PER_DAY`, dsb.) di lingkungan **produksi**. Kode memang mengabaikan override saat `NODE_ENV=production`, namun variabel override tidak boleh dipasang di Vercel Production. Kredensial FCM memakai variabel Firebase Admin yang sudah ada (`FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`) — tidak perlu variabel env baru.

---

## 3. Perintah Uji Produksi (Smoke Test via `curl`)

Ganti `BASE_URL` dengan URL Vercel produksi Anda (`https://jeda-backend.vercel.app/api`) dan gunakan email uji milik Anda sendiri:

### A. Health Check
```bash
curl -s https://jeda-backend.vercel.app/api/health
```

### B. Register Akun Uji (Kirim OTP ke Email)
```bash
curl -i -X POST https://jeda-backend.vercel.app/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"uji-jeda@example.com","username":"uji_jeda_01","password":"Password123!","display_name":"Uji Jeda"}'
```

### C. Cek Login Sebelum Verifikasi (Harus Ditolak `401`)
```bash
curl -i -X POST https://jeda-backend.vercel.app/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"identifier":"uji-jeda@example.com","password":"Password123!"}'
```

### D. Uji OTP Salah >5x (Harus Hangus di Percobaan ke-5)
```bash
for i in 1 2 3 4 5; do
  curl -s -X POST https://jeda-backend.vercel.app/api/auth/verify-otp \
    -H "Content-Type: application/json" \
    -d "{\"email\":\"uji-jeda@example.com\",\"otp_code\":\"00000$i\"}"
  echo ""
done
# Percobaan ke-6 dengan kode OTP asli dari email harus tetap ditolak (400) karena sudah hangus!
```

### E. Minta Ulang OTP & Verifikasi (`verify-otp`)
```bash
curl -i -X POST https://jeda-backend.vercel.app/api/auth/resend-otp \
  -H "Content-Type: application/json" \
  -d '{"email":"uji-jeda@example.com"}'

# Masukkan 6 digit OTP baru dari inbox email:
curl -i -X POST https://jeda-backend.vercel.app/api/auth/verify-otp \
  -H "Content-Type: application/json" \
  -d '{"email":"uji-jeda@example.com","otp_code":"<OTP_6_DIGIT>"}'
```

### F. Login & Uji Pencabutan Token saat Logout
```bash
# 1. Login -> simpan <JWT_TOKEN>
curl -i -X POST https://jeda-backend.vercel.app/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"identifier":"uji-jeda@example.com","password":"Password123!"}'

# 2. Akses /auth/me (harus 200)
curl -i https://jeda-backend.vercel.app/api/auth/me \
  -H "Authorization: Bearer <JWT_TOKEN>"

# 3. Logout (menaikkan token_version -> harus 200)
curl -i -X POST https://jeda-backend.vercel.app/api/auth/logout \
  -H "Authorization: Bearer <JWT_TOKEN>"

# 4. Akses ulang /auth/me dengan token lama (harus 401 "Sesi telah dicabut")
curl -i https://jeda-backend.vercel.app/api/auth/me \
  -H "Authorization: Bearer <JWT_TOKEN>"
```

### G. Smoke Test T15a — Orang Terpercaya & Persetujuan (2 Akun Saling Follow)
Siapkan `<OWNER_JWT>` (akun A), `<TRUSTED_JWT>` (akun B), dan `<TRUSTED_USER_ID>` (UUID akun B yang sudah saling follow dengan akun A):

```bash
# 1. Undang orang terpercaya (harus 201 -> simpan <RELATION_ID>)
curl -i -X POST https://jeda-backend.vercel.app/api/trusted/invite \
  -H "Authorization: Bearer <OWNER_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"trusted_user_id":"<TRUSTED_USER_ID>"}'

# 2. Akun B menerima undangan (harus 200, status: "active")
curl -i -X POST https://jeda-backend.vercel.app/api/trusted/<RELATION_ID>/respond \
  -H "Authorization: Bearer <TRUSTED_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"action":"accept"}'

# 3. Akun A membuat permintaan izin buka (harus 201 -> simpan <REQUEST_ID>)
curl -i -X POST https://jeda-backend.vercel.app/api/unlock-requests \
  -H "Authorization: Bearer <OWNER_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"kind":"temp_pass","app_label":"Instagram","reason":"Uji smoke test T15a untuk membuka aplikasi sementara"}'

# 4. Akun B menyetujui permintaan (harus 200, status: "approved")
curl -i -X POST https://jeda-backend.vercel.app/api/unlock-requests/<REQUEST_ID>/decision \
  -H "Authorization: Bearer <TRUSTED_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"action":"approve"}'

# 5. Akun A melakukan consume dengan idempotency_key (harus 200, status: "consumed", idempotent_replay: false)
curl -i -X POST https://jeda-backend.vercel.app/api/unlock-requests/<REQUEST_ID>/consume \
  -H "Authorization: Bearer <OWNER_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"idempotency_key":"smoke-key-001"}'

# 6. Ulangi consume dengan kunci SAMA (harus 200, status: "consumed", idempotent_replay: true)
curl -i -X POST https://jeda-backend.vercel.app/api/unlock-requests/<REQUEST_ID>/consume \
  -H "Authorization: Bearer <OWNER_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"idempotency_key":"smoke-key-001"}'
```

---

## Mode Demo Evaluasi Juri (`ENABLE_DEMO_ACCOUNTS`)

Untuk mengaktifkan tombol **Ganti 2 Akun Demo (Pemilik / Orang Terpercaya)** di layar Pengaturan saat Mode Demo aktif:

1. Di Vercel Environment Variables (`jeda-backend`), tambahkan:
   ```text
   ENABLE_DEMO_ACCOUNTS=true
   ```
2. Endpoint `POST /api/auth/demo-login` (`{ "role": "owner" | "trusted" }`) otomatis memastikan akun `demo_pemilik` dan `demo_terpercaya` terverifikasi dan **saling follow**, tanpa menyimpan password di APK maupun GitHub.
3. **Setelah masa penilaian lomba selesai**, ubah `ENABLE_DEMO_ACCOUNTS=false` (atau hapus variabelnya) di Vercel agar endpoint demo login langsung mengembalikan `403`.

