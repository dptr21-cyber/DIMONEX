/**
 * DIMONEX Production PM2 Configuration (Alibaba Cloud ECS 8 GB RAM)
 *
 * CRITICAL ARCHITECTURE NOTE:
 * The matching engine maintains an in-memory authoritative order book and single-writer
 * sequence state. NEVER set instances > 1 or exec_mode: 'cluster' for this process.
 * Running multiple stateful writers without partitioned sharding will split the order book
 * and corrupt balances/sequence numbers.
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
      },
    },
  ],
};
