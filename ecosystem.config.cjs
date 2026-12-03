/**
 * DIMONEX Production PM2 Configuration (Alibaba Cloud ECS 8 GB RAM)
 *
 * CRITICAL ARCHITECTURE NOTE:
 * 1. dimonex-exchange (Core Engine): Maintains in-memory authoritative order book and
 *    single-writer sequence state. NEVER set instances > 1 or exec_mode: 'cluster'.
 * 2. dimonex-mm-api (MM Console Control Plane): Serves /api/mm/v1/* and /ws/mm/v1.
 *    Independently restartable without interrupting the Core Engine.
 */
module.exports = {
  apps: [
    {
      name: 'dimonex-exchange',
      cwd: '/var/www/dimonex/DIMONEX',
      script: 'server.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '4G',
      node_args: '--max-old-space-size=4096',
      kill_timeout: 15000,
      listen_timeout: 10000,
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      env_production: {
        NODE_ENV: 'production',
        PORT: 3000,
        ALLOW_SIMULATED_DEPOSITS: 'false',
        DISABLE_DEV_SEED: 'true',
        ENABLE_DISK_MIRROR: 'true',
        MAX_BOOK_ORDERS_PER_PAIR: 50000,
        COOKIE_DOMAIN: '.dimonex.fun',
      },
    },
    {
      name: 'dimonex-mm-api',
      cwd: '/var/www/dimonex/DIMONEX',
      script: 'mm-api.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      node_args: '--max-old-space-size=1024',
      kill_timeout: 10000,
      listen_timeout: 8000,
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      env_production: {
        NODE_ENV: 'production',
        MM_API_PORT: 3001,
        CORE_INTERNAL_URL: 'http://127.0.0.1:3000',
        COOKIE_DOMAIN: '.dimonex.fun',
      },
    },
  ],
};
