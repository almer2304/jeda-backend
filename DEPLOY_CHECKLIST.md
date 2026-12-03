# DEPLOY_CHECKLIST.md — Panduan Deploy & Uji Produksi Jeda Backend

Dokumen ini memastikan perubahan keamanan backend (`003_security_hardening.sql`, OTP hash, rate limiting DB, JWT 7 hari + `token_version`, dan CORS) berjalan mulus di Vercel tanpa *downtime*.

---

## 1. Urutan Wajib: Migrasi Database DULU, Baru Deploy!

> **PENTING:** Jalankan migrasi SQL di bawah ini **sebelum** men-deploy kode baru ke Vercel, karena middleware autentikasi (`auth.js`) dan rate limiter (`rateLimit.js`) langsung membaca kolom `token_version`, `otp_attempts`, dan tabel `auth_rate_limits`.

1. Buka **Supabase Dashboard > SQL Editor**.
2. Jalankan migrasi berurutan:
   - [`src/db/migrations/003_security_hardening.sql`](./src/db/migrations/003_security_hardening.sql) (`otp_attempts`, `token_version`, `auth_rate_limits`).
   - [`src/db/migrations/004_fix_otp_column.sql`](./src/db/migrations/004_fix_otp_column.sql) (`ALTER TABLE public.users ALTER COLUMN otp_code TYPE text;` — idempoten, memastikan hash SHA-256 64 karakter tidak terpotong).
   - *(Rencana T15 mendatang: `005_trusted_person.sql`).*
3. Verifikasi tabel & kolom sudah terbuat:
   ```sql
   SELECT column_name, data_type, character_maximum_length
   FROM information_schema.columns
   WHERE table_name = 'users' AND column_name IN ('otp_code', 'otp_attempts', 'token_version');

   SELECT to_regclass('public.auth_rate_limits');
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
