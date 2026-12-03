/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * src/apps/console/ConsoleApp.tsx
 * Dedicated Market Maker Console Application for https://console.dimonex.fun
 * Enforces MM/ADMIN/SUPERADMIN RBAC with cross-subdomain HttpOnly cookie SSO.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Building2,
  ExternalLink,
  Globe,
  LogOut,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { ToastProvider } from '../../components/ui/Toast.js';
import { Button } from '../../components/ui/Button.js';
import { StatusBadge } from '../../components/ui/StatusBadge.js';
import { DimonexIcon } from '../../components/ui/DimonexBrand.js';
import { AuthModal } from '../../components/auth/AuthModal.js';
import { MMConsoleView } from '../../components/bot/MMConsoleView.js';
import { TradingPairItem, UserProfile } from '../../types/index.js';
import { apiFetch, safeFetchJson } from '../../lib/safeFetch.js';
import { getCrossAppUrls } from '../../lib/envConfig.js';
import { loadAssetRegistry } from '../../lib/assetRegistry.js';

function ConsoleContent() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [tradingPairs, setTradingPairs] = useState<TradingPairItem[]>([]);
  const [isCheckingSession, setIsCheckingSession] = useState(true);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);

  const crossUrls = useMemo(() => getCrossAppUrls(), []);

  const loadConsoleBootstrap = useCallback(async () => {
    loadAssetRegistry();
    setIsCheckingSession(true);
    const token = localStorage.getItem('dimonex_auth_token');
    try {
      const [meRes, pairsRes] = await Promise.all([
        safeFetchJson<{ user?: UserProfile }>('/api/auth/me', {
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        }),
        safeFetchJson<TradingPairItem[]>('/api/trading/pairs'),
      ]);

      if (pairsRes.ok && Array.isArray(pairsRes.data)) {
        setTradingPairs(pairsRes.data);
      }
      if (meRes.ok && meRes.data?.user) {
        setUser(meRes.data.user);
      } else if (meRes.status === 401) {
        localStorage.removeItem('dimonex_auth_token');
        setUser(null);
      }
    } finally {
      setIsCheckingSession(false);
    }
  }, []);

  useEffect(() => {
    loadConsoleBootstrap();
  }, [loadConsoleBootstrap]);

  const handleLogout = () => {
    const token = localStorage.getItem('dimonex_auth_token');
    apiFetch('/api/auth/logout', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    }).catch(() => {});
    localStorage.removeItem('dimonex_auth_token');
    setUser(null);
  };

  const normalizedRole = (user?.role || '').toUpperCase();
  const isAuthorizedOperator = Boolean(
    user && ['MM', 'ADMIN', 'SUPERADMIN'].includes(normalizedRole)
  );

  return (
    <div className="min-h-screen bg-[#090D12] text-[#E4EBEF] flex flex-col font-sans selection:bg-[#8DA5B1]/25 selection:text-white">
      {/* Compact Operator Top Bar */}
      <header className="sticky top-0 z-40 h-14 bg-[#090D12] border-b border-[#202B34] px-4 lg:px-6 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2.5 shrink-0">
            <DimonexIcon size="md" />
            <span className="text-[15px] font-bold tracking-[0.08em] text-[#E4EBEF] whitespace-nowrap">
              DIMONEX
            </span>
          </div>
          <span className="px-2 py-0.5 rounded-[4px] bg-[#12392F] border border-[#16A879]/40 text-[#35B887] text-[10px] font-mono font-semibold uppercase tracking-wider whitespace-nowrap">
            MM CONSOLE
          </span>
          <span className="hidden md:inline text-xs font-mono tabular-nums text-[#71818B] whitespace-nowrap">
            {tradingPairs.filter(p => !p.isDelisted).length} Active Pairs
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <a
            href={crossUrls.landingUrl}
            className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[7px] bg-[#141C24] border border-[#202B34] hover:border-[#2B3944] text-xs font-medium text-[#A1AFB8] hover:text-[#E4EBEF] transition-colors whitespace-nowrap"
          >
            <Globe className="w-3.5 h-3.5" />
            <span>Landing</span>
          </a>

          <a
            href={crossUrls.exchangeUrl}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[7px] bg-[#17212B] hover:bg-[#1D2832] border border-[#2B3944] text-xs font-semibold text-[#E4EBEF] transition-colors whitespace-nowrap"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-[#8DA5B1]" />
            <span>Back to Exchange</span>
          </a>

          {user ? (
            <div className="flex items-center gap-2 pl-2 border-l border-[#202B34]">
              <div className="hidden md:flex items-center gap-2 px-2.5 py-1 rounded-[7px] bg-[#141C24] border border-[#202B34] text-xs">
                <span className="font-mono text-[#E4EBEF] max-w-[160px] truncate">{user.email}</span>
                <StatusBadge tone={isAuthorizedOperator ? 'success' : 'warning'}>
                  {normalizedRole || 'TRADER'}
                </StatusBadge>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[7px] bg-[#141C24] hover:bg-[#401F27] border border-[#202B34] text-xs font-medium text-[#EA5B65] transition-colors cursor-pointer whitespace-nowrap"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            </div>
          ) : (
            <Button variant="primary" size="sm" onClick={() => setIsAuthModalOpen(true)}>
              Operator Sign In
            </Button>
          )}
        </div>
      </header>

      {/* Main Workspace */}
      <main className="flex-1 flex flex-col min-w-0">
        {isCheckingSession ? (
          <div className="flex-1 flex items-center justify-center p-8">
            <div className="flex items-center gap-2.5 text-sm text-[#A1AFB8]">
              <RefreshCw className="w-4 h-4 animate-spin text-[#8DA5B1]" />
              <span>Verifying DIMONEX operator session...</span>
            </div>
          </div>
        ) : !user ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="max-w-md w-full p-6 rounded-[12px] bg-[#141C24] border border-[#202B34] text-center space-y-4">
              <div className="w-12 h-12 rounded-[10px] bg-[#17212B] border border-[#2B3944] flex items-center justify-center mx-auto text-[#35B887]">
                <Building2 className="w-6 h-6" />
              </div>
              <div className="space-y-1.5">
                <h1 className="text-lg font-semibold text-[#E4EBEF]">
                  DIMONEX Market Maker Console
                </h1>
                <p className="text-xs text-[#A1AFB8] leading-relaxed">
                  Dedicated control plane for HFT ladder execution, liquidity telemetry, risk governance, and fleet monitoring. Sign in with an MM or Admin operator account.
                </p>
              </div>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 pt-1">
                <Button variant="primary" size="md" onClick={() => setIsAuthModalOpen(true)}>
                  Sign In as Operator
                </Button>
                <a
                  href={crossUrls.exchangeUrl}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[7px] bg-[#17212B] hover:bg-[#1D2832] border border-[#2B3944] text-xs font-semibold text-[#E4EBEF] transition-colors"
                >
                  <span>Go to Exchange</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          </div>
        ) : !isAuthorizedOperator ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="max-w-md w-full p-6 rounded-[12px] bg-[#141C24] border border-[#EA5B65]/40 text-center space-y-4">
              <div className="w-12 h-12 rounded-[10px] bg-[#401F27] border border-[#EA5B65]/40 flex items-center justify-center mx-auto text-[#EA5B65]">
                <ShieldAlert className="w-6 h-6" />
              </div>
              <div className="space-y-1.5">
                <h1 className="text-lg font-semibold text-[#E4EBEF]">
                  Operator Access Restricted
                </h1>
                <p className="text-xs text-[#A1AFB8] leading-relaxed">
                  Signed in as <span className="font-mono text-[#E4EBEF]">{user.email}</span> ({normalizedRole || 'TRADER'}). Access to console.dimonex.fun requires MM, ADMIN, or SUPERADMIN privileges.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                <a
                  href={crossUrls.exchangeUrl}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[7px] bg-[#8DA5B1] hover:bg-[#A5BAC4] text-[#090D12] text-xs font-semibold transition-colors"
                >
                  <span>Return to Exchange</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
                <Button variant="danger" size="md" onClick={handleLogout}>
                  Sign Out
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex-1 p-4 lg:p-6 overflow-y-auto">
            <MMConsoleView
              user={user}
              tradingPairs={tradingPairs}
              onOpenAuthModal={() => setIsAuthModalOpen(true)}
              onOpenSecurityView={() => {
                window.location.href = crossUrls.exchangeUrl;
              }}
            />
          </div>
        )}
      </main>

      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
        onAuthSuccess={(_token, authedUser) => {
          setUser(authedUser);
          loadConsoleBootstrap();
        }}
      />
    </div>
  );
}

export function ConsoleApp() {
  return (
    <ToastProvider>
      <ConsoleContent />
    </ToastProvider>
  );
}

export default ConsoleApp;
