# Panduan Deploy DIMONEX di Cloud VM (AWS EC2 & Alibaba Cloud ECS)

Dokumen ini menjelaskan **kelayakan arsitektur** serta langkah-langkah untuk meluncurkan instance virtual dan men-deploy platform **DIMONEX Spot & Futures Crypto Exchange**.

> 📘 **Untuk lingkungan produksi multi-domain (`dimonex.fun`, `app.dimonex.fun`, `console.dimonex.fun`, `api.dimonex.fun`) dan Alibaba Cloud ECS (8 GB RAM, Docker PostgreSQL 16 + Redis 7, PM2 `ecosystem.config.cjs`, Nginx)**, lihat panduan utama terbaru:
> - **[docs/ARCHITECTURE_SPLIT.md](./docs/ARCHITECTURE_SPLIT.md)** — Arsitektur 3 frontend terpisah (`dist/{landing,exchange,console}`) + 2 backend PM2 (`dimonex-exchange` & `dimonex-mm-api`).
> - **[docs/DEPLOYMENT_ECS.md](./docs/DEPLOYMENT_ECS.md)** — Setup produksi ECS 8 GB RAM, tuning Postgres/Redis, PM2, Nginx multi-domain, & update aman dari GitHub.
> - **[docs/DATABASE_MIGRATION_PLAN.md](./docs/DATABASE_MIGRATION_PLAN.md)** — Rencana migrasi zero-loss JSON ke PostgreSQL 16, skema `006`, skrip export, & verifikasi integritas saldo otomatis.

---

## 1. Apakah Amazon EC2 Bisa & Cocok untuk DIMONEX?

**Jawaban singkat: YA — Amazon EC2 bukan hanya bisa, melainkan JAUH lebih cocok dibandingkan hosting serverless (seperti Vercel/Lambda) untuk arsitektur DIMONEX saat ini.**

### Mengapa Amazon EC2 Cocok untuk DIMONEX?
| Komponen DIMONEX | Kebutuhan Runtime | Kecocokan di Amazon EC2 |
| :--- | :--- | :--- |
| **In-Memory Matching Engine & OrderBook** | Proses Node.js persisten (single-threaded per pair, Zero-Float `BigInt` state di RAM) | **Sangat Cocok.** RAM instance EC2 selalu aktif 24/7 tanpa *cold-start* atau *function timeout*. |
| **Double-Entry Ledger & Disk Snapshot (`server/data/*.json`)** | Write-ahead snapshot & persistensi state transaksi antar-restart | **Cocok.** Volume **Amazon EBS (`gp3`)** bersifat persisten dan dapat di-*backup* via EBS Snapshot, berbeda dengan filesystem *ephemeral* pada PaaS/serverless. |
| **WebSocket Real-Time (`/ws`)** | Koneksi persisten untuk L2 Order Book, Live Trades, & OHLCV Candle Streaming | **Sangat Cocok.** Nginx + EC2 mendukung puluhan ribu koneksi WebSocket stateful secara native tanpa limit durasi koneksi. |
| **Market Maker & HFT Worker Loops (`BotWorkerManager`)** | Loop kuotasi, *portfolio rebalancing*, dan telemetri periodik sub-detik | **Sangat Cocok.** Background worker berjalan terus-menerus tanpa dihentikan paksa oleh *idle suspension*. |

### Batasan Arsitektur yang Wajib Diperhatikan (Penting!)
1. **Wajib Single-Instance pada Engine Node.js (`instances: 1`)**:
   Implementasi runtime `server/` menyimpan state *OrderBook*, *Ledger*, dan snapshot file lokal (`server/data/`) di memori satu proses. **Jangan gunakan** PM2 `cluster` mode atau Auto Scaling Group multi-EC2 secara paralel untuk backend Node.js ini karena akan menyebabkan *split-brain* saldo dan order book antar proses. Gunakan **vertical scaling** (naikkan vCPU/RAM EC2 seperti `t3.medium` -> `c7i.large`) sampai bermigrasi ke stack terdistribusi.
2. **Jangan Gunakan Instance Burstable CPU Rendah untuk Beban HFT Tinggi**:
   Hindari `t2.micro` / `t3.nano` untuk production. Untuk HFT & Market Maker dengan throughput order tinggi, gunakan keluarga **Compute Optimized (`c6i.large` / `c7i.large`)** agar tidak terkena *CPU credit throttling*.
3. **Skala Enterprise Multi-Node**:
   Jika nanti trafik memerlukan *high-availability* multi-node, jalankan arsitektur terdistribusi pada folder `/deployments/docker-compose.yml` (**PostgreSQL / Amazon RDS + Redis + NATS + `backend-go/`**) di EC2 atau EKS/ECS.

---

## 2. Rekomendasi Spesifikasi EC2 Instance

| Skenario | Tipe Instance AWS | vCPU / RAM | Penyimpanan (EBS) | Estimasi Beban |
| :--- | :--- | :--- | :--- | :--- |
| **Dev / Sandbox / Internal QA** | `t3.small` atau `t3.medium` | 2 vCPU / 2–4 GB | 20 GB `gp3` | Testing UI, Trading Demo, 1–3 MM Bot ringan |
| **Staging / Pre-Production** | `t3.large` atau `m6i.large` | 2 vCPU / 8 GB | 30 GB `gp3` | Simulasi beban, WebSocket multi-klien, test suite |
| **Production HFT & Market Maker** | `c6i.large` atau `c7i.xlarge` | 2–4 vCPU dedicated / 4–8 GB | 50 GB `gp3` (3000+ IOPS) | Latensi matching sub-ms stabil tanpa CPU throttling |

---

## 3. Langkah 1 — Launch an Instance di AWS EC2 Console

1. Masuk ke **AWS Management Console** -> buka layanan **EC2** -> pilih region terdekat dengan target pengguna (misal `ap-southeast-3` **Jakarta** atau `ap-southeast-1` **Singapore**).
2. Klik **Launch instances**.
3. **Name and tags**: Isi `dimonex-exchange-prod`.
4. **Application and OS Images (AMI)**: Pilih **Ubuntu Server 24.04 LTS (HVM), SSD Volume Type** (arsitektur `64-bit (x86)`).
5. **Instance type**: Pilih `t3.medium` (sandbox/staging) atau `c6i.large` (production).
6. **Key pair (login)**: Klik *Create new key pair*, pilih `.pem`, simpan file misalnya `dimonex-ec2.pem` di mesin lokal Anda (`chmod 400 dimonex-ec2.pem`).
7. **Network settings (Security Group)**:
   Buat Security Group dengan aturan Inbound berikut:
   - **SSH (`22`)**: Source pilih **My IP** (JANGAN buka `0.0.0.0/0` untuk SSH di production).
   - **HTTP (`80`)**: Source `0.0.0.0/0` (untuk redirect ke HTTPS & verifikasi Let's Encrypt).
   - **HTTPS (`443`)**: Source `0.0.0.0/0` (akses pengguna via Nginx reverse proxy).
   - **Port `3000`**: **Biarkan TERTUTUP dari publik.** Aplikasi Node.js hanya mendengarkan lokal di balik Nginx.
8. **Configure storage**: Atur minimal `30 GiB` **gp3** (aktifkan *Delete on termination: No* untuk volume production agar data `server/data/` tetap aman).
9. Klik **Launch instance** dan catat **Public IPv4 address** serta **Public IPv4 DNS**.

---

## 4. Langkah 2 — Koneksi SSH & Instalasi Runtime Server

Masuk ke instance EC2 dari terminal lokal Anda:

```bash
chmod 400 ~/Downloads/dimonex-ec2.pem
ssh -i ~/Downloads/dimonex-ec2.pem ubuntu@<PUBLIC_IP_EC2>
```

Install dependensi sistem (Node.js 22 LTS, Git, Nginx, PM2, Certbot):

```bash
sudo apt-get update && sudo apt-get upgrade -y
sudo apt-get install -y curl git nginx certbot python3-certbot-nginx build-essential

# Install Node.js 22 LTS via NodeSource
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# Verifikasi versi Node.js & npm
node -v
npm -v

# Install PM2 global untuk process manager 24/7
sudo npm install -g pm2
```

*(Opsional untuk instance RAM <= 2 GB)* Tambahkan 2 GB swap agar proses `vite build` tidak kehabisan memori:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

---

## 5. Langkah 3 — Deploy Aplikasi DIMONEX

```bash
# Buat direktori induk & clone repository resmi DIMONEX
sudo mkdir -p /var/www/dimonex
sudo chown -R ubuntu:ubuntu /var/www/dimonex
cd /var/www/dimonex

git clone https://github.com/dptr21-cyber/DIMONEX.git
cd DIMONEX
# Direktori kerja Anda sekarang: /var/www/dimonex/DIMONEX

# Install seluruh dependencies produksi & dev untuk build frontend
npm ci
```

Konfigurasi environment variables di file `/var/www/dimonex/DIMONEX/.env` (lihat template lengkap di `.env.example`, jangan pernah commit `.env` ke Git):

```bash
cat << 'EOF' > /var/www/dimonex/DIMONEX/.env
NODE_ENV=production
PORT=3000
MM_API_PORT=3001
CORE_INTERNAL_URL=http://127.0.0.1:3000
SESSION_SECRET=<GANTI_DENGAN_SECRET_ACAK_MINIMAL_64_KARAKTER>
API_KEY_ENCRYPTION_KEY=<GANTI_DENGAN_ENCRYPTION_KEY_64_KARAKTER>
INTERNAL_IPC_SECRET=<GANTI_DENGAN_SECRET_INTERNAL_64_KARAKTER>
CORS_ALLOWED_ORIGINS=https://dimonex.fun,https://www.dimonex.fun,https://app.dimonex.fun,https://console.dimonex.fun
COOKIE_DOMAIN=.dimonex.fun
ALLOW_SIMULATED_DEPOSITS=false
DISABLE_DEV_SEED=true
ENABLE_DISK_MIRROR=true
POSTGRES_HOST=127.0.0.1
POSTGRES_PORT=5432
POSTGRES_DB=dimonex
POSTGRES_USER=dimonex
POSTGRES_PASSWORD=<PASSWORD_POSTGRES_KUAT>
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_PASSWORD=<PASSWORD_REDIS_KUAT>
VITE_API_BASE_URL=https://api.dimonex.fun
VITE_MM_API_BASE_URL=https://api.dimonex.fun
VITE_WS_CORE_URL=wss://api.dimonex.fun/ws
VITE_WS_MM_URL=wss://api.dimonex.fun/ws/mm/v1
VITE_LANDING_URL=https://dimonex.fun
VITE_EXCHANGE_URL=https://app.dimonex.fun
VITE_CONSOLE_URL=https://console.dimonex.fun
EOF
```

Generate secret kriptografis yang kuat dengan:
```bash
openssl rand -hex 32
```

Jalankan PostgreSQL 16 & Redis 7 via Docker Compose, migrasi snapshot JSON ke PostgreSQL (jika sudah ada data di `server/data/`), build semua target, dan verifikasi:

```bash
cd /var/www/dimonex/DIMONEX
docker compose up -d postgres redis
npm run db:export
npm run db:migrate
npm run db:verify
npm run build:all
npx tsx server/tests/run_tests.ts
npx tsx server/tests/test_security_and_integrity.ts
```

---

## 6. Langkah 4 — Jalankan 24/7 dengan PM2 (Dual Process: Core + MM API)

Repository sudah menyediakan file produksi **`ecosystem.config.cjs`** yang menjalankan dua proses:
1. `dimonex-exchange` (`server.js`, port `3000`, `instances: 1`, `exec_mode: 'fork'`, `max_memory_restart: '4G'`)
2. `dimonex-mm-api` (`mm-api.js`, port `3001`, `instances: 1`, `exec_mode: 'fork'`, `max_memory_restart: '1G'`)

> ⚠️ **Penting:** Jangan jalankan `cluster` mode (`instances > 1`) atau wrapper `npm start` pada `dimonex-exchange`. Arsitektur in-memory `OrderBook` wajib single-writer agar tidak terjadi *split-brain* saldo dan order book.

Pastikan `npm run build:all` sudah dijalankan terlebih dahulu sehingga `server.js`, `mm-api.js`, dan `dist/{landing,exchange,console}` tersedia, kemudian aktifkan PM2:

```bash
cd /var/www/dimonex/DIMONEX
pm2 delete dimonex-exchange dimonex-mm-api 2>/dev/null || true
pm2 start ecosystem.config.cjs --env production
pm2 save
pm2 startup systemd
# Jalankan perintah 'sudo env PATH=...' yang muncul dari output pm2 startup
```

Pantau log dan konsumsi memori asli proses Node.js:
```bash
pm2 status
pm2 logs
```

### Mengatasi `JavaScript heap out of memory` di EC2
Jika Anda melihat error `FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory`:
1. **Pastikan tidak memakai wrapper `npm start`** di `ecosystem.config.cjs` (pakai konfigurasi `script: 'server.ts'` di atas lalu `pm2 delete dimonex-exchange && pm2 start ecosystem.config.cjs`).
2. **Aktifkan Swap 2 GB** jika instance memiliki RAM <= 4 GB (`t3.small` / `t3.medium`):
   ```bash
   free -h   # pastikan Swap tidak 0B
   ```
   (Jika `0B`, jalankan perintah `fallocate`/`mkswap`/`swapon` pada Langkah 2).
3. **Kurangi jumlah bot aktif berinterval cepat** jika tidak diperlukan (pada instance kecil dengan 40+ bot ter-load, hentikan bot yang tidak terpakai via MM Console).

### Update Kode Terbaru dari GitHub di EC2
```bash
cd /var/www/dimonex/DIMONEX
git pull --ff-only origin main
npm ci
npm run build:all
pm2 reload ecosystem.config.cjs --env production --update-env
```

---

## 7. Langkah 5 — Nginx Multi-Domain Reverse Proxy, WebSocket, & SSL/TLS

Gunakan blueprint multi-domain resmi dari `deployments/nginx/dimonex-multi-domain.conf` (`dimonex.fun`, `app.dimonex.fun`, `console.dimonex.fun`, dan `api.dimonex.fun` -> Core `:3000` + MM API `:3001`):

```bash
sudo cp /var/www/dimonex/DIMONEX/deployments/nginx/dimonex-multi-domain.conf /etc/nginx/sites-available/dimonex.conf
sudo ln -sf /etc/nginx/sites-available/dimonex.conf /etc/nginx/sites-enabled/dimonex.conf
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx

# Pasang SSL/TLS untuk keempat domain (pastikan DNS A-record sudah diarahkan ke Public IP EC2)
sudo certbot --nginx -d dimonex.fun -d www.dimonex.fun -d app.dimonex.fun -d console.dimonex.fun -d api.dimonex.fun
```

---

## 8. Langkah 6 — Verifikasi Kesehatan Sistem & Backup Data Ledger

1. **Cek Health & Telemetry**:
   ```bash
   curl -s http://127.0.0.1:3000/health
   curl -s http://127.0.0.1:3001/health
   curl -s http://127.0.0.1:3000/metrics
   ```
   Akses juga `https://console.dimonex.fun` untuk memantau **MM Console -> HFT Engine Telemetry**, *Orders-Per-Second*, *Execution Latency (ms)*, dan *Total Fee Generation (IDR)* secara real-time.

2. **Backup State Ledger (`server/data/*.json`)**:
   - Aktifkan **AWS Data Lifecycle Manager (DLM)** untuk snapshot otomatis volume EBS setiap hari.
   - Tambahkan cron backup terenkripsi `server/data/` ke Amazon S3 bucket privat dengan versioning aktif agar rekonsiliasi audit finansial tetap terjaga.
