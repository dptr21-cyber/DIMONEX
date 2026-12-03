/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * src/lib/envConfig.ts
 * Multi-domain API, WebSocket, and Cross-App URL resolver for:
 * - https://dimonex.fun (Landing)
 * - https://app.dimonex.fun (Main Exchange)
 * - https://console.dimonex.fun (MM Console)
 * - https://api.dimonex.fun (Core + MM API Gateway)
 */

export type AppTarget = 'landing' | 'exchange' | 'console';

function trimTrailingSlash(val?: string): string {
  return (val || '').trim().replace(/\/+$/, '');
}

export function getApiBaseUrl(): string {
  return trimTrailingSlash(import.meta.env.VITE_API_BASE_URL);
}

export function getMmApiBaseUrl(): string {
  return trimTrailingSlash(import.meta.env.VITE_MM_API_BASE_URL) || getApiBaseUrl();
}

export function resolveApiUrl(input: string): string {
  if (!input.startsWith('/')) return input;

  // Rewrite legacy /api/mm/* calls to versioned /api/mm/v1/*
  let normalizedPath = input;
  if (normalizedPath.startsWith('/api/mm/') && !normalizedPath.startsWith('/api/mm/v1/')) {
    normalizedPath = `/api/mm/v1/${normalizedPath.slice('/api/mm/'.length)}`;
  } else if (normalizedPath === '/api/mm') {
    normalizedPath = '/api/mm/v1';
  }

  if (normalizedPath.startsWith('/api/mm/')) {
    const mmBase = getMmApiBaseUrl();
    return mmBase ? `${mmBase}${normalizedPath}` : normalizedPath;
  }

  const apiBase = getApiBaseUrl();
  return apiBase ? `${apiBase}${normalizedPath}` : normalizedPath;
}

export function resolveCoreWsUrl(): string {
  const explicit = trimTrailingSlash(import.meta.env.VITE_WS_CORE_URL || import.meta.env.VITE_WS_URL);
  if (explicit) return explicit;
  if (typeof window === 'undefined') return '';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const apiBase = getApiBaseUrl();
  if (apiBase) {
    try {
      const u = new URL(apiBase);
      return `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}/ws`;
    } catch {}
  }
  return `${proto}//${window.location.host}/ws`;
}

export function resolveMmWsUrl(): string {
  const explicit = trimTrailingSlash(import.meta.env.VITE_WS_MM_URL || import.meta.env.VITE_MM_WS_URL);
  if (explicit) return explicit;
  if (typeof window === 'undefined') return '';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const mmBase = getMmApiBaseUrl();
  if (mmBase) {
    try {
      const u = new URL(mmBase);
      return `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}/ws/mm/v1`;
    } catch {}
  }
  return `${proto}//${window.location.host}/ws/mm/v1`;
}

export function getCrossAppUrls(): {
  landingUrl: string;
  exchangeUrl: string;
  consoleUrl: string;
} {
  const envLanding = trimTrailingSlash(import.meta.env.VITE_LANDING_URL);
  const envExchange = trimTrailingSlash(import.meta.env.VITE_EXCHANGE_URL);
  const envConsole = trimTrailingSlash(import.meta.env.VITE_CONSOLE_URL);

  if (typeof window !== 'undefined') {
    const host = window.location.hostname.toLowerCase();
    const isLocalOrPreview =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.run.app') ||
      host.endsWith('terminal9x.fun');

    if (isLocalOrPreview && !envLanding && !envExchange && !envConsole) {
      const origin = window.location.origin;
      return {
        landingUrl: `${origin}/?app=landing`,
        exchangeUrl: `${origin}/?app=exchange`,
        consoleUrl: `${origin}/?app=console`,
      };
    }
  }

  return {
    landingUrl: envLanding || 'https://dimonex.fun',
    exchangeUrl: envExchange || 'https://app.dimonex.fun',
    consoleUrl: envConsole || 'https://console.dimonex.fun',
  };
}

export function detectAppTarget(): AppTarget {
  const explicit = (import.meta.env.VITE_APP_TARGET || '').trim().toLowerCase();
  if (explicit === 'landing' || explicit === 'exchange' || explicit === 'console') {
    return explicit;
  }

  if (typeof window !== 'undefined') {
    try {
      const param = (new URLSearchParams(window.location.search).get('app') || '').trim().toLowerCase();
      if (param === 'landing' || param === 'exchange' || param === 'console') {
        return param;
      }
    } catch {}

    const host = window.location.hostname.toLowerCase();
    if (host.startsWith('console.')) return 'console';
    if (host === 'dimonex.fun' || host === 'www.dimonex.fun') return 'landing';
    if (host.startsWith('app.')) return 'exchange';
  }

  return 'exchange';
}
