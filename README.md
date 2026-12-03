# DIMONEX — Spot Crypto Exchange (Quote Currency IDR)

**DIMONEX** (*Dimension + Money + Exchange*) adalah platform bursa spot aset kripto teregulasi lokal dengan quote currency Rupiah (IDR). Sistem mengutamakan **kebenaran mutasi saldo (financial ledger correctness)** di atas segalanya, didukung *single-threaded in-memory matching engine* per pair dengan *event sourcing log*, autentikasi berlapis, KYC bertingkat, serta antarmuka trading modern berdensitas tinggi.

***

## Prinsip Rekayasa Inti (Non-Negotiable)

1. **Zero-Float Math**: Seluruh perhitungan finansial, saldo akun, harga, volume, dan fee menggunakan integer satuan terkecil (BigInt):
   - IDR: dalam sen ($10^{-2}$, 100 sen = 1 IDR)
   - BTC: dalam Satoshis ($10^{-8}$, 100,000,000 sats = 1 BTC)
   - ETH: dalam 8 desimal ($10^{-8}$)
   - USDT: dalam micro-units ($10^{-6}$)
2. **Double-Entry Immutable Ledger**:
   - $\sum \text{Debit} \equiv \sum \text{Credit}$ untuk setiap transaksi jurnal.
   - Saldo Tersedia (*Available*) + Saldo Terkunci (*Locked*) = Total Saldo.
   - Tidak ada saldo negatif (*no overdraft*), tidak ada pembatalan mutasi tanpa jurnal koreksi berpasangan.
3. **Deterministic Single-Threaded Matching Engine**:
   - Price-time priority (FIFO di level harga yang sama).
   - Order types: Limit & Market.
   - Time-In-Force: GTC (*Good-Til-Cancelled*) & IOC (*Immediate-Or-Cancel*).
   - Self-Trade Prevention (STP: Cancel Maker) untuk mencegah wash trading.
   - Append-Only Event Sourcing Log (dapat di-replay 100% konsisten).

***

## Arsitektur Folder

```
dimonex/
├── backend-go/                      # Implementasi Go produksi
│   ├── cmd/
│   │   └── engine/main.go           # Daemon matching engine
│   ├── internal/domain/
│   │   └── orderbook.go             # Order book BigInt Go
│   └── go.mod
├── deployments/                     # Docker, Nginx, & PostgreSQL Migrations
│   ├── docker-compose.yml           # Legacy Go/NATS experimental stack
│   ├── nginx/dimonex.conf           # Template Nginx single-domain (legacy)
│   ├── nginx/dimonex-multi-domain.conf # Template Nginx multi-domain (Landing, Exchange, Console, API)
│   └── migrations/                  # 001..005 (Go) & 006_dimonex_nodejs_pg_schema.sql (Node.js prod)
├── docs/                            # Dokumentasi Arsitektur, ECS, & Migrasi DB
│   ├── ARCHITECTURE_SPLIT.md        # Arsitektur 3 frontend + 2 backend PM2 (`dimonex-exchange` & `dimonex-mm-api`)
│   ├── DEPLOYMENT_ECS.md            # Panduan deploy Alibaba Cloud ECS 8 GB RAM
│   └── DATABASE_MIGRATION_PLAN.md   # Rencana migrasi zero-loss JSON -> PostgreSQL 16
├── apps/                            # Entry HTML terpisah (landing, exchange, console)
├── docker-compose.yml               # Stack produksi Node.js + PostgreSQL 16 + Redis 7 (8 GB ECS)
├── ecosystem.config.cjs             # Konfigurasi PM2 (`dimonex-exchange` fork + `dimonex-mm-api`)
├── openapi/                         # Spesifikasi OpenAPI 3.1
│   └── dimonex-api.yaml
├── server/                          # Execution engine (Core) & MM API control plane
│   ├── engine/                      # In-memory PriceLevel/Doubly-Linked OrderBook & MatchingEngine
│   ├── ledger/                      # Double-Entry Ledger & PrecisionMath (BigInt)
│   ├── db/                          # In-memory engine + PostgreSQL UNNEST write-behind, mmReadPg, & Redis
│   ├── scripts/                     # exportJsonState, migrateJsonToPostgres, verifyPostgresIntegrity
│   ├── routes/                      # Auth, KYC, Trading, Wallet, API Keys, Admin, MM v1, Risk, Metrics
│   ├── websocket/                   # Core MarketDataWs (`/ws`) & MM Console Ws (`/ws/mm/v1`)
│   ├── serverApp.ts                 # Core Engine entrypoint (`server.js`, port 3000)
│   ├── mmApiServer.ts               # Standalone MM API entrypoint (`mm-api.js`, port 3001)
│   └── tests/                       # Acceptance, security/integrity, & engine benchmark suites
├── src/                             # Frontend UI (React 19 + Tailwind + Lightweight Charts)
│   ├── apps/                        # Root apps terpisah: `landing/`, `exchange/`, `console/`
│   ├── components/                  # Chart, OrderBook, Trades, Form, Wallet, KYC, MM Console, Admin
│   ├── types/                       # Shared domain types & kamus bilingual (ID / EN)
│   └── main.tsx                     # Dispatcher dev mode (port 3000) & isolated multi-app builds
├── RUNBOOK_INSIDEN.md               # SOP tanggap darurat dan audit keuangan
└── server.ts                        # Dev server entrypoint (port 3000)
```

***

## Menjalankan Suite Pengujian Finansial

Untuk memvalidasi integritas matematis zero-float, double-entry ledger, matching engine, dan benchmark 1.000 order/detik:

```bash
npx tsx server/tests/run_tests.ts
```

Output:
```
====================================================
   DIMONEX EXCHANGE TEST SUITE: FINANCIAL CORE
====================================================
  ✓ PASS: Parse 0.15000000 BTC to 15,000,000 sats
  ✓ PASS: Parse Rp 1,450,000,000.50 to 145000000050 sen
  ✓ PASS: 1.0 BTC @ 1,450,000,000 IDR yields exact 1,450,000,000.00 IDR
  ✓ PASS: Maker fee 0.10% on 1.45B IDR is exactly Rp 1,450,000.00
  ✓ PASS: Invariant holds after User A deposit
  ✓ PASS: Invariant holds after User B deposit
  ✓ PASS: Locking IDR correctly adjusts available and locked without changing total
  ✓ PASS: Unlocking returns funds to available
  ✓ PASS: Limit Buy is placed in order book when book is empty
  ✓ PASS: Orders matched and trade generated
  ✓ PASS: Full match quantity 1.0 ETH
  ✓ PASS: Taker order filled
  ✓ PASS: STP cancels maker order and prevents wash trading between same user
  ✓ PASS: Unmatched IOC order is immediately cancelled
  ✓ PASS: IOC immediately unlocks all pre-locked funds on cancellation
  ✓ PASS: Target 1,000 orders/sec met (Achieved: ~27,000 orders/sec)
  ✓ PASS: Final global ledger balance invariants 100% verified
====================================================
RESULT: 17 Passed, 0 Failed
====================================================
```

***

## 📋 Kredensial & Akun Pengujian Lengkap (Test Accounts & Passwords)

Seluruh akun di bawah telah di-*pre-seed* ke dalam basis data transaksional ACID, telah lolos verifikasi **KYC Tier 2**, dan memiliki saldo aset yang siap ditransaksikan secara *real-time* di matching engine.

| Peran (Role) | Nama Akun | Email Login | Kata Sandi (Password) | Saldo Awal Unggulan | Otoritas & Fitur yang Dapat Diuji |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **SUPER ADMIN** | Super Admin DIMONEX | `admin@dimonex.id` | `AdminDimonex2026!` | Rp 50 Miliar, 100 BTC, 100 ETH, 500k USDT, 1M DOGE | Akses penuh **Admin Console**, Maker/Checker Token Listing, Manajemen Pasangan Trading, Ledger Solvency, AML & Risk Monitor. |
| **COMPLIANCE** | Compliance & Risk Officer | `compliance@dimonex.id` | `ComplianceDimonex2026!` | Rp 5 Miliar, 10 BTC, 10 ETH, 50k USDT | Akses **Audit Trail AML**, Verifikasi KYC Pengguna, Approval Listing Token (Checker role), Freeze/Unfreeze akun. |
| **MARKET MAKER** | MM Operator DIMONEX | `mm@dimonex.id` | `MarketMaker2026!` | Rp 50 Miliar, 50 BTC, 100 ETH, 500k USDT, 1M DOGE | Akses **MM Console**, Pembuatan Bot Likuiditas Depth Grid, Mode Spacing Tangga (Linear/Geometrik/Eksponensial), Custom Bounds Pricing tanpa feed eksternal. |
| **PRO TRADER 1** | Budi Santoso | `budi@dimonex.id` | `TraderDimonex123!` | Rp 10 Miliar, 10 BTC, 10 ETH, 25k USDT, 100k DOGE | Trading Terminal Spot (BTC-IDR, ETH-IDR, USDT-IDR, DOGE-IDR), Limit & Market Order, Self-Trade Prevention, Penarikan/Deposit. |
| **PRO TRADER 2** | Siti Rahmawati | `siti@dimonex.id` | `TraderDimonex123!` | Rp 5 Miliar, 20 BTC, 5 ETH, 10k USDT | Counterparty Trader untuk pengujian eksekusi order instan, kedalaman L2 order book, dan riwayat transaksi (trades history). |
| **REGULAR USER 1** | User Satu Trading | `user1@dimonex.id` | `User1Dimonex2026!` | Rp 10 Miliar, 10 BTC, 10 ETH, 25k USDT | Trading Terminal Spot, Dompet Aset, Riwayat Mutasi Jurnal Double-Entry, Portofolio. |
| **REGULAR USER 2** | User Dua Trading | `user2@dimonex.id` | `User2Dimonex2026!` | Rp 5 Miliar, 20 BTC, 5 ETH, 10k USDT | Pengujian transaksi multi-pengguna, L2 Depth streaming real-time, order cancellation. |
| **FRESH TEST USER** | Akun Pengujian Baru | `test@dimonex.id` | `TestDimonex2026!` | Rp 100 Juta, 1 BTC, 2 ETH, 5k USDT | Pengujian alur registrasi, login baru, deposit perdana, KYC tingkat lanjut, dan aktivasi 2FA TOTP. |

> 💡 **Tips Pengujian Instan di Browser**:
> 1. Klik tombol **"Masuk / Daftar"** di pojok kanan atas aplikasi web.
> 2. Pada jendela login, buka tab atau daftar preset **"Akun Pengujian Demo Cepat"** untuk memilih akun yang diinginkan dengan 1-klik tanpa perlu mengetik manual.
> 3. Formulir email dan password akan terisi otomatis, lalu tekan **"Masuk ke Platform"**.

***

## ⚡ Quick Start (Clone & Jalankan Lokal)

```bash
git clone https://github.com/dptr21-cyber/DIMONEX.git
cd DIMONEX
npm install
npm run dev
```
Aplikasi berjalan pada `http://localhost:3000` (Frontend + API + WebSocket `/ws`).

Untuk build production multi-domain (`server.js`, `mm-api.js`, `dist/landing`, `dist/exchange`, `dist/console`) & verifikasi database/keamanan:
```bash
npm run build:all
npx tsx server/tests/run_tests.ts
npx tsx server/tests/test_security_and_integrity.ts
npx tsx server/tests/benchmark_matching_engine.ts
```

Utilitas migrasi & audit integritas PostgreSQL:
```bash
npm run db:export   # Export + SHA-256 manifest + NDJSON backup dari server/data/*.json
npm run db:migrate  # Migrasi zero-loss JSON -> PostgreSQL 16 + verifikasi paritas saldo
npm run db:verify   # Audit otomatis double-entry, negative lock check, & paritas PostgreSQL
```

***

## 🚀 Panduan Deployment & Migrasi Database

* **Arsitektur Multi-Domain & Dual-Backend (`dimonex.fun`, `app.dimonex.fun`, `console.dimonex.fun`, `api.dimonex.fun`):**
  * Lihat **[docs/ARCHITECTURE_SPLIT.md](./docs/ARCHITECTURE_SPLIT.md)** untuk detail pemisahan 3 frontend, proses PM2 `dimonex-exchange` (:3000) + `dimonex-mm-api` (:3001), serta SSO lintas-subdomain.
* **Alibaba Cloud ECS (8 GB RAM) + PostgreSQL 16 + Redis 7 (Direkomendasikan untuk Production):**
  * Lihat **[docs/DEPLOYMENT_ECS.md](./docs/DEPLOYMENT_ECS.md)** untuk setup Docker Postgres/Redis, PM2 (`ecosystem.config.cjs`), Nginx multi-domain (`/deployments/nginx/dimonex-multi-domain.conf`), & prosedur update kode GitHub yang aman.
  * Lihat **[docs/DATABASE_MIGRATION_PLAN.md](./docs/DATABASE_MIGRATION_PLAN.md)** untuk rencana migrasi lengkap JSON ke PostgreSQL, skema `006_dimonex_nodejs_pg_schema.sql`, serta verifikasi integritas finansial otomatis.
* **AWS EC2 Deployment Guide:** Lihat **[DEPLOY_EC2.md](./DEPLOY_EC2.md)**.
* **Vercel Serverless (Hanya Preview / Terbatas):** Lihat **[DEPLOY_VERCEL.md](./DEPLOY_VERCEL.md)**.
