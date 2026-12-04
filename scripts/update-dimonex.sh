#!/usr/bin/env bash
# ==============================================================================
# DIMONEX Safe GitHub Update & Backup Script (EC2 / Ubuntu Production)
# ==============================================================================
# Fitur:
#   1. Backup otomatis sebelum update:
#      - .env (permission 600)
#      - server/data/ (JSON ledger snapshots)
#      - dist/, server.js, mm-api.js (artefak build sebelumnya untuk rollback cepat)
#      - PostgreSQL pg_dump custom format (.dump) jika container dimonex-postgres aktif
#      - State Git commit & diff lokal
#   2. Pull aman dari GitHub (--ff-only) tanpa menimpa .env atau server/data/
#   3. Auto-detect RAM EC2 (aman untuk RAM 2–4 GB saat vite build)
#   4. Smart `npm ci` (otomatis jalan jika package-lock.json / package.json berubah)
#   5. Build semua target (`npm run build:all`), verifikasi DB, reload PM2 & Nginx
#   6. Health check otomatis (:3000 & :3001) + fitur `--rollback`
#
# Penggunaan:
#   chmod +x scripts/update-dimonex.sh
#   ./scripts/update-dimonex.sh
#   ./scripts/update-dimonex.sh --force
#   ./scripts/update-dimonex.sh --backup-only
#   ./scripts/update-dimonex.sh --rollback /var/backups/dimonex/backup-2026-12-04_10-00-00
# ==============================================================================

set -euo pipefail

# -----------------------------
# Konfigurasi Default
# -----------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_DIR="${DIMONEX_APP_DIR:-$DEFAULT_APP_DIR}"
BACKUP_ROOT="${DIMONEX_BACKUP_DIR:-/var/backups/dimonex}"
BRANCH="${DIMONEX_BRANCH:-}"
KEEP_BACKUPS="${DIMONEX_KEEP_BACKUPS:-10}"
LOCK_FILE="/tmp/dimonex-update.lock"

FORCE_UPDATE=false
BACKUP_ONLY=false
FULL_INSTALL=false
SKIP_VERIFY=false
ROLLBACK_PATH=""
ROLLBACK_MODE=false

# Warna output terminal
if [ -t 1 ]; then
  C_RESET='\033[0m'
  C_BLUE='\033[1;34m'
  C_GREEN='\033[1;32m'
  C_YELLOW='\033[1;33m'
  C_RED='\033[1;31m'
else
  C_RESET=''
  C_BLUE=''
  C_GREEN=''
  C_YELLOW=''
  C_RED=''
fi

log_info()  { printf "${C_BLUE}[DIMONEX]${C_RESET} %s\n" "$*"; }
log_ok()    { printf "${C_GREEN}[OK]${C_RESET} %s\n" "$*"; }
log_warn()  { printf "${C_YELLOW}[WARN]${C_RESET} %s\n" "$*"; }
log_err()   { printf "${C_RED}[ERROR]${C_RESET} %s\n" "$*" >&2; }

usage() {
  cat <<'EOF'
Penggunaan: update-dimonex.sh [OPSI]

Opsi:
  --branch <nama>       Branch GitHub target (default: branch aktif / main)
  --backup-only         Hanya buat backup (.env, server/data, PostgreSQL, build) tanpa update
  --force               Tetap rebuild & reload meski commit GitHub sudah paling baru
  --full-install        Paksa jalankan `npm ci` meskipun package-lock.json tidak berubah
  --skip-verify         Lewati verifikasi integritas PostgreSQL (`npm run db:verify`)
  --rollback [dir]      Pulihkan kode, build, .env, & server/data dari folder backup
                        (jika [dir] kosong, gunakan backup terbaru)
  --keep <N>            Jumlah backup terbaru yang disimpan (default: 10)
  -h, --help            Tampilkan bantuan ini

Variabel Lingkungan Opsional:
  DIMONEX_APP_DIR       Path direktori repo DIMONEX
  DIMONEX_BACKUP_DIR    Path root folder backup (default: /var/backups/dimonex)
  DIMONEX_BRANCH        Override branch Git
  DIMONEX_KEEP_BACKUPS  Jumlah retensi backup (default: 10)
EOF
}

# -----------------------------
# Parsing Argumen CLI
# -----------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --branch)
      BRANCH="${2:-}"
      [[ -n "$BRANCH" ]] || { log_err "--branch membutuhkan nama branch"; exit 1; }
      shift 2
      ;;
    --backup-only)
      BACKUP_ONLY=true
      shift
      ;;
    --force)
      FORCE_UPDATE=true
      shift
      ;;
    --full-install)
      FULL_INSTALL=true
      shift
      ;;
    --skip-verify)
      SKIP_VERIFY=true
      shift
      ;;
    --rollback)
      ROLLBACK_MODE=true
      if [[ $# -ge 2 && "${2:-}" != --* ]]; then
        ROLLBACK_PATH="$2"
        shift 2
      else
        shift
      fi
      ;;
    --keep)
      KEEP_BACKUPS="${2:-10}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_err "Opsi tidak dikenal: $1"
      usage
      exit 1
      ;;
  esac
done

# -----------------------------
# Lockfile (cegah eksekusi paralel)
# -----------------------------
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    log_err "Proses update-dimonex lain sedang berjalan (lock: $LOCK_FILE)."
    exit 1
  fi
fi

# -----------------------------
# Validasi Direktori & Tool
# -----------------------------
cd "$APP_DIR"

if [[ ! -d ".git" ]]; then
  log_err "Direktori $APP_DIR bukan repository Git."
  exit 1
fi

for cmd in git node npm; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log_err "Perintah wajib '$cmd' tidak ditemukan di PATH."
    exit 1
  fi
done

# Helper membaca key dari .env secara aman tanpa mengeksekusi script
read_env_value() {
  local key="$1"
  local default_val="${2:-}"
  if [[ -f "$APP_DIR/.env" ]]; then
    local line
    line="$(grep -E "^${key}=" "$APP_DIR/.env" | tail -n 1 || true)"
    if [[ -n "$line" ]]; then
      local val="${line#*=}"
      val="${val%\"}"
      val="${val#\"}"
      val="${val%\'}"
      val="${val#\'}"
      printf '%s' "$val"
      return 0
    fi
  fi
  printf '%s' "$default_val"
}

ensure_backup_root() {
  if mkdir -p "$BACKUP_ROOT" 2>/dev/null && [[ -w "$BACKUP_ROOT" ]]; then
    return 0
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n mkdir -p "$BACKUP_ROOT" 2>/dev/null; then
    sudo -n chown -R "$(id -un):$(id -gn)" "$BACKUP_ROOT"
    return 0
  fi
  # Fallback ke folder internal bila /var/backups tidak writable tanpa password sudo
  BACKUP_ROOT="$APP_DIR/.backups"
  mkdir -p "$BACKUP_ROOT"
  log_warn "Tidak ada akses tulis ke /var/backups/dimonex, menggunakan fallback: $BACKUP_ROOT"
}

run_backup() {
  ensure_backup_root
  local ts
  ts="$(date +%Y-%m-%d_%H-%M-%S)"
  local dest="$BACKUP_ROOT/backup-$ts"
  mkdir -p "$dest"

  log_info "Membuat backup ke: $dest"

  # 1. Backup .env
  if [[ -f "$APP_DIR/.env" ]]; then
    cp -p "$APP_DIR/.env" "$dest/.env.bak"
    chmod 600 "$dest/.env.bak"
    log_ok "Backup .env tersimpan"
  fi

  # 2. Backup server/data/ (JSON ledger snapshots)
  if [[ -d "$APP_DIR/server/data" ]]; then
    tar -czf "$dest/server-data.tar.gz" -C "$APP_DIR" server/data
    log_ok "Backup server/data tersimpan ($(du -h "$dest/server-data.tar.gz" | cut -f1))"
  fi

  # 3. Backup artefak build saat ini (dist/, server.js, mm-api.js) untuk rollback instan
  local bundle_items=()
  [[ -d "$APP_DIR/dist" ]] && bundle_items+=("dist")
  [[ -f "$APP_DIR/server.js" ]] && bundle_items+=("server.js")
  [[ -f "$APP_DIR/mm-api.js" ]] && bundle_items+=("mm-api.js")
  if [[ ${#bundle_items[@]} -gt 0 ]]; then
    tar -czf "$dest/build-artifacts.tar.gz" -C "$APP_DIR" "${bundle_items[@]}"
    log_ok "Backup artefak build tersimpan ($(du -h "$dest/build-artifacts.tar.gz" | cut -f1))"
  fi

  # 4. Backup PostgreSQL jika container dimonex-postgres berjalan
  if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'dimonex-postgres'; then
    local pg_user pg_db
    pg_user="$(read_env_value POSTGRES_USER dimonex)"
    pg_db="$(read_env_value POSTGRES_DB dimonex)"
    if docker exec dimonex-postgres pg_dump -U "$pg_user" -d "$pg_db" -Fc > "$dest/postgres.dump.tmp" 2>/dev/null; then
      mv "$dest/postgres.dump.tmp" "$dest/postgres.dump"
      log_ok "Backup PostgreSQL ($pg_db) tersimpan ($(du -h "$dest/postgres.dump" | cut -f1))"
    else
      rm -f "$dest/postgres.dump.tmp"
      log_warn "Container dimonex-postgres aktif, tetapi pg_dump gagal dilewati."
    fi
  else
    log_info "Container dimonex-postgres tidak terdeteksi/tidak berjalan — skip pg_dump."
  fi

  # 5. Catat metadata Git & diff lokal
  {
    echo "timestamp=$ts"
    echo "app_dir=$APP_DIR"
    echo "branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
    echo "commit=$(git rev-parse HEAD 2>/dev/null || echo unknown)"
    echo "commit_short=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  } > "$dest/git-state.txt"

  if ! git diff --quiet 2>/dev/null; then
    git diff > "$dest/git-local.patch" || true
  fi

  # 6. Retensi backup (hapus backup lama melebihi KEEP_BACKUPS)
  if [[ "$KEEP_BACKUPS" =~ ^[0-9]+$ ]] && [[ "$KEEP_BACKUPS" -gt 0 ]]; then
    local old_backups
    old_backups="$(ls -1dt "$BACKUP_ROOT"/backup-* 2>/dev/null | tail -n +"$((KEEP_BACKUPS + 1))" || true)"
    if [[ -n "$old_backups" ]]; then
      while IFS= read -r old_dir; do
        [[ -n "$old_dir" && -d "$old_dir" ]] && rm -rf "$old_dir"
      done <<< "$old_backups"
    fi
  fi

  LAST_BACKUP_DIR="$dest"
}

reload_services() {
  # Reload PM2 (Core Engine + MM API)
  if command -v pm2 >/dev/null 2>&1; then
    if pm2 jlist 2>/dev/null | grep -qE '"name":"(dimonex-exchange|dimonex-mm-api)"'; then
      log_info "Reloading PM2 processes (ecosystem.config.cjs)..."
      if [[ -f "$APP_DIR/ecosystem.config.cjs" ]]; then
        pm2 reload ecosystem.config.cjs --env production --update-env
      else
        pm2 reload all --update-env
      fi
      pm2 save >/dev/null 2>&1 || true
      log_ok "PM2 berhasil di-reload"
    elif [[ -f "$APP_DIR/ecosystem.config.cjs" ]]; then
      log_warn "PM2 belum menjalankan proses DIMONEX, memulai via ecosystem.config.cjs..."
      pm2 start ecosystem.config.cjs --env production
      pm2 save >/dev/null 2>&1 || true
    else
      log_warn "Tidak ada proses PM2 DIMONEX yang aktif."
    fi
  else
    log_warn "PM2 tidak ditemukan — lewati reload PM2."
  fi

  # Reload Nginx untuk memastikan static bundle & header terbaru aktif
  if command -v nginx >/dev/null 2>&1; then
    if sudo nginx -t >/dev/null 2>&1 && sudo systemctl reload nginx >/dev/null 2>&1; then
      log_ok "Nginx config valid & berhasil di-reload"
    else
      log_warn "Gagal reload Nginx otomatis (jalankan manual: sudo nginx -t && sudo systemctl reload nginx)"
    fi
  fi
}

check_health() {
  if ! command -v curl >/dev/null 2>&1; then
    log_warn "curl tidak tersedia — skip health check."
    return 0
  fi

  local core_port mm_port
  core_port="$(read_env_value PORT 3000)"
  mm_port="$(read_env_value MM_API_PORT 3001)"

  log_info "Menunggu layanan siap & cek health..."
  local ok_core=false
  local ok_mm=false

  for _ in $(seq 1 15); do
    if ! $ok_core && curl -fsS --max-time 2 "http://127.0.0.1:${core_port}/health" >/dev/null 2>&1; then
      ok_core=true
    fi
    if ! $ok_mm && curl -fsS --max-time 2 "http://127.0.0.1:${mm_port}/health" >/dev/null 2>&1; then
      ok_mm=true
    fi
    if $ok_core && $ok_mm; then
      break
    fi
    sleep 1
  done

  if $ok_core; then
    log_ok "Core Exchange (:${core_port}) -> HEALTHY"
  else
    log_warn "Core Exchange (:${core_port}) belum merespons /health (cek: pm2 logs dimonex-exchange --lines 40)"
  fi

  if $ok_mm; then
    log_ok "MM API (:${mm_port}) -> HEALTHY"
  else
    log_warn "MM API (:${mm_port}) belum merespons /health (cek: pm2 logs dimonex-mm-api --lines 40)"
  fi
}

run_rollback() {
  ensure_backup_root
  local target="$ROLLBACK_PATH"
  if [[ -z "$target" ]]; then
    target="$(ls -1dt "$BACKUP_ROOT"/backup-* 2>/dev/null | head -n 1 || true)"
  fi
  if [[ -z "$target" || ! -d "$target" ]]; then
    log_err "Folder backup untuk rollback tidak ditemukan: ${target:-<kosong>}"
    exit 1
  fi

  log_warn "Memulai ROLLBACK dari: $target"

  if [[ -f "$target/git-state.txt" ]]; then
    local prev_commit
    prev_commit="$(grep -E '^commit=' "$target/git-state.txt" | cut -d= -f2 || true)"
    if [[ -n "$prev_commit" && "$prev_commit" != "unknown" ]]; then
      git checkout -- server.js mm-api.js 2>/dev/null || true
      git checkout "$prev_commit"
      log_ok "Git dikembalikan ke commit $prev_commit"
    fi
  fi

  if [[ -f "$target/.env.bak" ]]; then
    cp -p "$target/.env.bak" "$APP_DIR/.env"
    chmod 600 "$APP_DIR/.env"
    log_ok ".env dipulihkan"
  fi

  if [[ -f "$target/server-data.tar.gz" ]]; then
    tar -xzf "$target/server-data.tar.gz" -C "$APP_DIR"
    log_ok "server/data dipulihkan"
  fi

  if [[ -f "$target/build-artifacts.tar.gz" ]]; then
    tar -xzf "$target/build-artifacts.tar.gz" -C "$APP_DIR"
    log_ok "Artefak build (dist/, server.js, mm-api.js) dipulihkan"
  fi

  if [[ -f "$target/postgres.dump" ]]; then
    log_warn "Backup PostgreSQL tersedia di $target/postgres.dump."
    log_warn "Untuk restore database secara manual (hati-hati menimpa data transaksi setelah backup):"
    log_warn "  docker exec -i dimonex-postgres pg_restore -U dimonex -d dimonex --clean --if-exists < \"$target/postgres.dump\""
  fi

  reload_services
  check_health
  log_ok "Rollback selesai."
}

# -----------------------------
# Eksekusi Utama
# -----------------------------
if $ROLLBACK_MODE; then
  run_rollback
  exit 0
fi

if ! $BACKUP_ONLY && command -v df >/dev/null 2>&1; then
  FREE_MB="$(df -Pm "$APP_DIR" | awk 'NR==2 {print $4}' || echo 0)"
  if [[ "$FREE_MB" =~ ^[0-9]+$ ]] && [[ "$FREE_MB" -lt 300 ]]; then
    log_err "Ruang disk tersisa hanya ${FREE_MB} MB (minimal 300 MB dibutuhkan untuk backup & build)."
    log_err "Bersihkan disk dulu (misal: docker image prune -af && npm cache clean --force && sudo journalctl --vacuum-time=2d)."
    exit 1
  fi
fi

LAST_BACKUP_DIR=""
run_backup

if $BACKUP_ONLY; then
  log_ok "Mode --backup-only selesai. Lokasi backup: $LAST_BACKUP_DIR"
  exit 0
fi

# Tentukan branch target
if [[ -z "$BRANCH" ]]; then
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  if [[ "$BRANCH" == "HEAD" || -z "$BRANCH" ]]; then
    BRANCH="main"
  fi
fi

PREV_SHA="$(git rev-parse HEAD)"
log_info "Mengambil update terbaru dari GitHub (origin/$BRANCH)..."
git fetch origin "$BRANCH"

REMOTE_SHA="$(git rev-parse "origin/$BRANCH")"

if [[ "$PREV_SHA" == "$REMOTE_SHA" ]] && ! $FORCE_UPDATE; then
  log_ok "Kode sudah versi terbaru (${PREV_SHA:0:7}). Tidak ada perubahan untuk di-deploy."
  log_info "Gunakan --force jika tetap ingin rebuild & reload layanan."
  log_info "Backup tersimpan di: $LAST_BACKUP_DIR"
  exit 0
fi

# Tangani perubahan lokal pada file hasil build (server.js / mm-api.js),
# live state (server/data/*), dan tuning RAM lokal (ecosystem.config.cjs)
# Abaikan perubahan permission file (chmod +x) via core.fileMode=false
DIRTY_FILES="$(git -c core.fileMode=false diff --name-only HEAD || true)"
RESTORE_LIVE_DATA=false
RESTORE_ECOSYSTEM=false
if [[ -n "$DIRTY_FILES" ]]; then
  NON_GENERATED=()
  GENERATED_TO_RESET=()
  LIVE_DATA_TO_RESET=()
  while IFS= read -r f; do
    [[ -z "$f" ]] && continue
    case "$f" in
      server.js|mm-api.js)
        GENERATED_TO_RESET+=("$f")
        ;;
      server/data/*)
        LIVE_DATA_TO_RESET+=("$f")
        ;;
      ecosystem.config.cjs)
        RESTORE_ECOSYSTEM=true
        cp -p "$APP_DIR/ecosystem.config.cjs" "$LAST_BACKUP_DIR/ecosystem.config.cjs.local"
        GENERATED_TO_RESET+=("$f")
        ;;
      *)
        NON_GENERATED+=("$f")
        ;;
    esac
  done <<< "$DIRTY_FILES"

  if [[ ${#NON_GENERATED[@]} -gt 0 ]]; then
    log_err "Ada perubahan lokal pada file berikut yang belum di-commit:"
    printf '  - %s\n' "${NON_GENERATED[@]}" >&2
    log_err "Simpan/stash perubahan tersebut terlebih dahulu agar tidak hilang saat update."
    exit 1
  fi

  if [[ ${#GENERATED_TO_RESET[@]} -gt 0 ]]; then
    log_info "Mengamankan sementara file (${GENERATED_TO_RESET[*]}) sebelum git pull (sudah di-backup)."
    git checkout -- "${GENERATED_TO_RESET[@]}"
  fi

  if [[ ${#LIVE_DATA_TO_RESET[@]} -gt 0 ]]; then
    log_info "Mengamankan live runtime state server/data/ sementara sebelum git pull..."
    git checkout -- "${LIVE_DATA_TO_RESET[@]}"
    RESTORE_LIVE_DATA=true
  fi
fi

if [[ "$PREV_SHA" != "$REMOTE_SHA" ]]; then
  log_info "Daftar commit baru:"
  git log --oneline "${PREV_SHA}..origin/${BRANCH}" | head -n 20 || true
  git pull --ff-only origin "$BRANCH"
  log_ok "Git updated: ${PREV_SHA:0:7} -> $(git rev-parse --short HEAD)"
fi

if $RESTORE_LIVE_DATA && [[ -f "$LAST_BACKUP_DIR/server-data.tar.gz" ]]; then
  tar -xzf "$LAST_BACKUP_DIR/server-data.tar.gz" -C "$APP_DIR"
  log_ok "Live server/data/ dipulihkan kembali (saldo & state produksi tetap utuh)"
fi

if $RESTORE_ECOSYSTEM && [[ -f "$LAST_BACKUP_DIR/ecosystem.config.cjs.local" ]]; then
  cp -p "$LAST_BACKUP_DIR/ecosystem.config.cjs.local" "$APP_DIR/ecosystem.config.cjs"
  log_ok "Konfigurasi lokal ecosystem.config.cjs dipulihkan kembali"
fi

NEW_SHA="$(git rev-parse HEAD)"

# Cek apakah install dependencies perlu dijalankan
NEED_INSTALL=false
if $FULL_INSTALL || [[ ! -d "$APP_DIR/node_modules" ]]; then
  NEED_INSTALL=true
elif ! git diff --quiet "$PREV_SHA" "$NEW_SHA" -- package.json package-lock.json bun.lock 2>/dev/null; then
  NEED_INSTALL=true
fi

if $NEED_INSTALL; then
  if [[ -f "$APP_DIR/package-lock.json" ]]; then
    log_info "Menjalankan npm ci (dependencies berubah / belum terpasang)..."
    npm ci --no-audit --no-fund
    log_ok "npm ci selesai"
  else
    log_info "Menjalankan npm install (package-lock.json tidak ada)..."
    npm install --no-audit --no-fund
    log_ok "npm install selesai"
  fi
else
  log_info "Dependencies tidak berubah — skip npm ci/install (gunakan --full-install untuk memaksa)"
fi

# Optimasi memory build untuk EC2 RAM 2–4 GB
if [[ -z "${NODE_OPTIONS:-}" ]] && command -v free >/dev/null 2>&1; then
  TOTAL_MEM_MB="$(free -m | awk '/^Mem:/ {print $2}' || echo 0)"
  TOTAL_SWAP_MB="$(free -m | awk '/^Swap:/ {print $2}' || echo 0)"
  if [[ "$TOTAL_MEM_MB" -gt 0 && "$TOTAL_MEM_MB" -le 4500 ]]; then
    export NODE_OPTIONS="--max-old-space-size=2048"
    log_info "Terdeteksi RAM ${TOTAL_MEM_MB} MB — mengatur NODE_OPTIONS=${NODE_OPTIONS} untuk build"
    if [[ "$TOTAL_SWAP_MB" -eq 0 ]]; then
      log_warn "Swap 0 MB terdeteksi! Disarankan aktifkan 2 GB swap agar Vite build tidak OOM."
    fi
  fi
fi

log_info "Membangun seluruh target produksi (npm run build:all)..."
npm run build:all
log_ok "Build produksi selesai (dist/, dist/landing, dist/exchange, dist/console, server.js, mm-api.js)"

# Verifikasi integritas DB jika PostgreSQL aktif
if ! $SKIP_VERIFY && command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'dimonex-postgres'; then
  log_info "Memverifikasi integritas database PostgreSQL..."
  if npm run db:verify; then
    log_ok "Verifikasi integritas PostgreSQL lulus"
  else
    log_err "Verifikasi database gagal! Layanan tidak di-reload. Cek backup di: $LAST_BACKUP_DIR"
    exit 1
  fi
fi

reload_services
check_health

echo ""
log_ok "================================================================"
log_ok "Update DIMONEX selesai!"
log_ok "Commit aktif : $(git rev-parse --short HEAD) ($BRANCH)"
log_ok "Backup aman  : $LAST_BACKUP_DIR"
log_ok "Jika butuh rollback cepat, jalankan:"
log_ok "  bash scripts/update-dimonex.sh --rollback \"$LAST_BACKUP_DIR\""
log_ok "================================================================"
