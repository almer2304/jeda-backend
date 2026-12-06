# Jeda Backend API 🌐
> **Layanan RESTful API untuk Ekosistem Jeda.**  
> Mengelola autentikasi pengguna (Google OAuth & Email OTP), sinkronisasi streak lokal, alur akuntabilitas sosial **Orang Terpercaya** (*Mode Komitmen*), notifikasi push FCM netral, leaderboard, pertemanan, dan tantangan.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Express](https://img.shields.io/badge/Express-5.x-000000?logo=express&logoColor=white)](https://expressjs.com)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15%2B-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![Supabase](https://img.shields.io/badge/Supabase-Database%20%26%20Pooler-3ECF8E?logo=supabase&logoColor=white)](https://supabase.com)
[![Firebase Admin](https://img.shields.io/badge/Firebase%20Admin-Auth%20%26%20FCM-FFCA28?logo=firebase&logoColor=black)](https://firebase.google.com)
[![License](https://img.shields.io/badge/License-ISC-blue)](#lisensi)

---

## 📋 Ikhtisar Layanan

Backend Jeda dirancang sebagai pendamping opsional bagi aplikasi Android Jeda yang bekerja **offline-first**:

* **Autentikasi & Keamanan Hardened:** OAuth Google via Firebase Admin/OAuth2, registrasi/login manual dengan OTP 6-digit (`crypto.randomInt`, disimpan sebagai hash SHA-256, batas 5 percobaan), JWT 7 hari dengan *revocation* via `token_version` saat logout, rate limiter berbasis PostgreSQL (`auth_rate_limits`), validasi `express-validator`, dan pembatasan CORS (`ALLOWED_ORIGINS`).
* **Orang Terpercaya & Persetujuan (T15a):** Manajemen hubungan saling follow (`trusted_relations`, masa tunggu penghentian 72 jam), permintaan persetujuan (`unlock_requests` jenis `temp_pass` & `loosen_rule`), transisi status *lazy* dengan `UPDATE` bersyarat atomik, *consume* idempoten via `idempotency_key`, serta perlindungan anti-IDOR (`404` untuk non-peserta).
* **Push FCM Netral & Fallback In-App:** Mengirim notifikasi push via `firebase-admin/messaging` dengan teks netral (tanpa membocorkan alasan permintaan di layar kunci), otomatis membersihkan token invalid, dan selalu menyimpan baris cadangan di tabel `notifications`.
* **Sinkronisasi Streak Lokal (Streak Tahap 2):** Menerima snapshot streak dari `daily_log` lokal perangkat via `POST /api/users/me/sync-streak` untuk leaderboard & evaluasi lencana (menggantikan auto-increment UTC lama).
* **Privasi Profil Publik:** `GET /api/users/:id/profile` hanya mengembalikan jumlah agregat (`active_locks_count`), tidak pernah mengekspos `package_name`, nama aplikasi, atau jadwal kunci.

---

## 📁 Struktur Direktori

```
D:/jeda-backend/
├── api/                          # Vercel Serverless Function Wrapper
│   └── index.js
├── src/
│   ├── config/
│   │   ├── database.js           # Pooler PostgreSQL (pg)
│   │   ├── firebase.js           # Firebase Admin Auth + neutral FCM push helper
│   │   ├── policy.js             # Konstanta kebijakan T15 (override env non-prod saja)
│   │   └── smtp.js               # Transport Nodemailer (OTP)
│   ├── controllers/              # auth, badge, challenge, device, follow, leaderboard,
│   │                             # notification, trusted, unlockRequest, user
│   ├── db/
│   │   ├── migrations/
│   │   │   ├── 001_manual_auth_otp.sql
│   │   │   ├── 002_performance_indexes.sql
│   │   │   ├── 003_security_hardening.sql
│   │   │   ├── 004_fix_otp_column.sql
│   │   │   └── 005_trusted_person.sql
│   │   ├── seeds/badges.seed.sql
│   │   └── SUPABASE_FULL_SETUP.sql
│   ├── middleware/               # auth.js (JWT + token_version), rateLimit.js, validate.js
│   ├── routes/                   # auth, badge, challenge, device, follow, leaderboard,
│   │                             # notification, trusted, unlockRequest, user
│   ├── services/                 # Business logic & atomic SQL queries
│   ├── utils/                    # badge-checker.js, points-calculator.js
│   └── index.js                  # Express App (semua route terpasang di /api/* dan /*)
├── tests/
│   ├── schema_otp.test.js        # Validasi skema dari nol (SUPABASE_FULL_SETUP + 001..005)
│   ├── security.test.js          # IDOR, privasi, OTP brute-force, JWT revoke, rate limit, sync-streak
│   └── trusted_person.test.js    # Suite 3 akun T15a (invite, 72h removal, approval, idempotent consume)
├── DEPLOY_CHECKLIST.md           # Urutan migrasi SQL sebelum deploy + smoke test curl
├── .env.example
└── vercel.json
```

---

## 🔌 Dokumentasi Endpoint API

Base URL Produksi: `https://jeda-backend.vercel.app/api` *(semua router juga tersedia tanpa prefix `/api`)*.

### 1. 🔐 Autentikasi (`/api/auth`)
| Method | Endpoint | Keterangan | Auth |
|---|---|---|---|
| `GET` | `/health` | Pemeriksaan kesehatan server | Publik |
| `POST` | `/auth/google` | Login/Registrasi via Google ID Token (rate-limited) | Publik |
| `POST` | `/auth/register` | Pendaftaran akun manual + kirim OTP email (rate-limited) | Publik |
| `POST` | `/auth/login` | Login email/username & password (wajib email terverifikasi) | Publik |
| `POST` | `/auth/verify-otp` | Verifikasi OTP 6-digit (maks 5 percobaan salah) | Publik |
| `POST` | `/auth/resend-otp` | Kirim ulang OTP email | Publik |
| `POST` | `/auth/logout` | Mencabut JWT aktif via kenaikan `token_version` | Bearer Token |
| `GET` | `/auth/me` | Profil akun yang sedang login | Bearer Token |

### 2. 👤 Pengguna, Streak, & Perangkat (`/api/users`, `/api/devices`)
| Method | Endpoint | Keterangan | Auth |
|---|---|---|---|
| `PUT` | `/users/me` | Perbarui username, nama tampilan, bio, avatar | Bearer Token |
| `GET` | `/users/search?q=&limit=` | Cari pengguna (min 2 karakter, maks 20 hasil) | Bearer Token |
| `GET` | `/users/:id/profile` | Profil publik (hanya `active_locks_count`, tanpa daftar aplikasi) | Opsional |
| `POST` | `/users/me/sync-streak` | Sinkronisasi streak lokal (`current_streak_days`, `longest_streak_days`, `date_local`) | Bearer Token |
| `POST` | `/users/me/sync-locks` | Sinkronisasi opt-in minimal aturan kunci | Bearer Token |
| `POST` | `/users/me/report-forced-open` | Catat pelanggaran tantangan aktif (tidak mereset streak solo) | Bearer Token |
| `POST` | `/devices/register` | Upsert token FCM per `(user_id, device_id)` | Bearer Token |

### 3. 🤝 Orang Terpercaya (`/api/trusted`)
| Method | Endpoint | Keterangan | Auth |
|---|---|---|---|
| `POST` | `/trusted/invite` | Undang teman saling follow sebagai orang terpercaya (TTL 7 hari, maks 5/hari WIB) | Bearer Token |
| `GET` | `/trusted/me` | Status `as_owner`, daftar `as_trusted`, & `server_time` (lazy transition) | Bearer Token |
| `POST` | `/trusted/:id/respond` | Terima (`accept`) atau tolak (`decline`) undangan (hanya `trusted_id`) | Bearer Token |
| `POST` | `/trusted/:id/cancel-invite` | Batalkan undangan tertunda (hanya `owner_id`) | Bearer Token |
| `POST` | `/trusted/:id/remove` | Ajukan penghentian hubungan (`pending_removal`, efektif 72 jam) | Bearer Token |
| `POST` | `/trusted/:id/cancel-removal` | Batalkan penghentian sebelum 72 jam (hanya pemohon) | Bearer Token |

### 4. ✅ Permintaan Persetujuan (`/api/unlock-requests`)
| Method | Endpoint | Keterangan | Auth |
|---|---|---|---|
| `POST` | `/unlock-requests` | Buat permintaan `temp_pass` (10 mnt) atau `loosen_rule` (TTL 15 mnt, maks 5/hari WIB, maks 1 pending) | Bearer Token |
| `GET` | `/unlock-requests/incoming?status=` | Daftar permintaan masuk bagi orang terpercaya (+ lazy retention cleanup 30 hari) | Bearer Token |
| `GET` | `/unlock-requests/mine?limit=` | Riwayat singkat permintaan milik pemohon | Bearer Token |
| `GET` | `/unlock-requests/:id` | Detail permintaan (peserta saja; `404` untuk pihak lain) | Bearer Token |
| `POST` | `/unlock-requests/:id/decision` | Setujui (`approve`, window consume 10 mnt) atau tolak (`deny`) secara atomik | Bearer Token |
| `POST` | `/unlock-requests/:id/cancel` | Batalkan permintaan `pending` (hanya `owner_id`) | Bearer Token |
| `POST` | `/unlock-requests/:id/consume` | Konsumsi persetujuan secara atomik & idempoten (`idempotency_key`) | Bearer Token |

### 5. 🏆 Komunitas, Tantangan, Lencana, & Notifikasi
| Method | Endpoint | Keterangan | Auth |
|---|---|---|---|
| `GET` | `/leaderboard` | Peringkat global/teman (`points` / `streak`) | Publik / Token |
| `GET` / `POST` | `/challenges`, `/challenges/global`, `/challenges/my`, `/challenges/:id/*` | Tantangan publik & 1v1 (`join`, `respond`, `surrender`, `attempt`) | Bearer Token |
| `GET` / `POST` | `/follows/*` | Follow, unfollow, daftar teman mutual (`friends`), followers, following | Bearer Token |
| `GET` / `POST` | `/badges`, `/badges/my`, `/badges/check` | Daftar & evaluasi lencana | Publik / Token |
| `GET` / `POST` | `/notifications`, `/notifications/read` | Notifikasi in-app (teks netral & ID saja) | Bearer Token |

---

## 🛠️ Instalasi, Migrasi, & Pengujian Lokal

1. **Pasang dependensi & salin `.env`:**
   ```bash
   cd D:/jeda-backend
   npm install
   cp .env.example .env
   ```
2. **Jalankan SQL di Supabase SQL Editor secara berurutan (WAJIB sebelum deploy):**
   1. `src/db/SUPABASE_FULL_SETUP.sql`
   2. `src/db/migrations/001_manual_auth_otp.sql` → `005_trusted_person.sql`
   3. `src/db/seeds/badges.seed.sql`
   *Lihat panduan lengkap & smoke test `curl` di [DEPLOY_CHECKLIST.md](./DEPLOY_CHECKLIST.md).*
3. **Jalankan seluruh tes otomatis (10/10 supertest & skema):**
   ```bash
   npm test
   ```
4. **Jalankan server pengembangan:**
   ```bash
   npm run dev
   ```

> **Peringatan Produksi:** Variabel override konstanta kebijakan T15 di `src/config/policy.js` hanya berlaku saat `NODE_ENV !== 'production'` dan **tidak boleh dipasang** di Vercel Production.

---

## 📄 Lisensi
ISC License © 2026 Jeda Backend Team.
