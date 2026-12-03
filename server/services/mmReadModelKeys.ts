/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * server/services/mmReadModelKeys.ts
 * Pure Redis key and Pub/Sub channel constants shared between DIMONEX Core
 * and DIMONEX MM API without importing ExchangeDatabase or MatchingEngine.
 */

export const MM_REDIS_KEYS = {
  telemetry: (windowSec: number, pairId: string) => `mm:rm:telemetry:${windowSec}:${pairId}`,
  bots: 'mm:rm:bots:all',
  risk: 'mm:rm:risk',
  thresholds: 'mm:rm:thresholds',
  externalFeeds: 'mm:rm:external_feeds',
  fx: 'mm:rm:fx',
  pairs: 'mm:rm:pairs',
};

export const MM_PUBSUB_CHANNELS = {
  telemetry: 'dimonex:mm:telemetry',
  botUpdate: 'dimonex:mm:bot_update',
  botLog: 'dimonex:mm:bot_log',
  risk: 'dimonex:mm:risk',
  threshold: 'dimonex:mm:threshold',
  fx: 'dimonex:mm:fx',
};
