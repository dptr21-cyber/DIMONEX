/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * src/apps/landing/LandingApp.tsx
 * Public Landing & Marketing Application for https://dimonex.fun
 * Intentionally decoupled from heavy trading terminal, wallet, admin, and MM bundles.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowRight,
  BookOpen,
  Building2,
  ChevronRight,
  ExternalLink,
  Layers,
  Lock,
  LogOut,
  ShieldCheck,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { ToastProvider } from '../../components/ui/Toast.js';
import { Button } from '../../components/ui/Button.js';
import { AssetIcon } from '../../components/ui/AssetIcon.js';
import { PercentageChange } from '../../components/ui/PriceDisplay.js';
import {
  DimonexIcon,
  DIMONEX_HERO_BANNER_SRC,
  DIMONEX_EXCHANGE_BANNER_SRC,
} from '../../components/ui/DimonexBrand.js';
import { AuthModal } from '../../components/auth/AuthModal.js';
import { NewsCarousel } from '../../components/news/NewsCarousel.js';
import { ArticleDetailView } from '../../components/news/ArticleDetailView.js';
import { TradingPairItem, UserProfile } from '../../types/index.js';
import { apiFetch, safeFetchJson } from '../../lib/safeFetch.js';
import { getCrossAppUrls } from '../../lib/envConfig.js';
import { loadAssetRegistry } from '../../lib/assetRegistry.js';
import { formatPairVolume, formatQuotePrice } from '../../lib/formatters.js';

type DocTabId = 'SPOT_API' | 'MM_API' | 'SSO_AUTH';

function LandingContent() {
  const initialSlug =
    typeof window !== 'undefined' && window.location.pathname.startsWith('/news/')
      ? decodeURIComponent(window.location.pathname.slice('/news/'.length))
      : '';

  const [activeArticleSlug, setActiveArticleSlug] = useState<string>(initialSlug);
  const [pairs, setPairs] = useState<TradingPairItem[]>([]);
  const [isLoadingPairs, setIsLoadingPairs] = useState<boolean>(true);
  const [marketFilter, setMarketFilter] = useState<'ALL' | 'IDR' | 'USDT'>('ALL');
  const [docTab, setDocTab] = useState<DocTabId>('SPOT_API');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);

  const crossUrls = useMemo(() => getCrossAppUrls(), []);

  const loadLandingData = useCallback(async () => {
    loadAssetRegistry();
    setIsLoadingPairs(true);
    try {
      const pairsRes = await safeFetchJson<TradingPairItem[]>('/api/trading/pairs');
      if (pairsRes.ok && Array.isArray(pairsRes.data)) {
        setPairs(pairsRes.data);
      }
    } finally {
      setIsLoadingPairs(false);
    }

    const token = localStorage.getItem('dimonex_auth_token');
    try {
      const meRes = await safeFetchJson<{ user?: UserProfile }>('/api/auth/me', {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (meRes.ok && meRes.data?.user) {
        setUser(meRes.data.user);
      } else if (meRes.status === 401) {
        localStorage.removeItem('dimonex_auth_token');
        setUser(null);
      }
    } catch {
      // Unauthenticated public visitor
    }
  }, []);

  useEffect(() => {
    loadLandingData();
  }, [loadLandingData]);

  const handleOpenArticle = (slug: string) => {
    setActiveArticleSlug(slug);
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', `/news/${encodeURIComponent(slug)}`);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleCloseArticle = () => {
    setActiveArticleSlug('');
    if (typeof window !== 'undefined' && window.location.pathname.startsWith('/news/')) {
      window.history.pushState({}, '', '/');
    }
  };

  const handleLogout = () => {
    const token = localStorage.getItem('dimonex_auth_token');
    apiFetch('/api/auth/logout', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    }).catch(() => {});
    localStorage.removeItem('dimonex_auth_token');
    setUser(null);
  };

  const featuredPairs = useMemo(() => {
    const preferred = ['BTC-IDR', 'ETH-IDR', 'SOL-IDR', 'BTC-USDT', 'ETH-USDT'];
    const map = new Map(pairs.map(p => [p.id, p]));
    const list: TradingPairItem[] = [];
    for (const id of preferred) {
      const match = map.get(id);
      if (match) list.push(match);
    }
    for (const p of pairs) {
      if (list.length >= 5) break;
      if (!list.some(item => item.id === p.id)) list.push(p);
    }
    return list;
  }, [pairs]);

  const filteredMarkets = useMemo(() => {
    const active = pairs.filter(p => !p.isDelisted);
    if (marketFilter === 'IDR') return active.filter(p => p.quoteCurrency === 'IDR').slice(0, 8);
    if (marketFilter === 'USDT') return active.filter(p => p.quoteCurrency === 'USDT').slice(0, 8);
    return active.slice(0, 8);
  }, [pairs, marketFilter]);

  const isMmOperator = Boolean(
    user && ['MM', 'ADMIN', 'SUPERADMIN'].includes((user.role || '').toUpperCase())
  );

  return (
    <div className="min-h-screen bg-[#090D12] text-[#E4EBEF] flex flex-col font-sans selection:bg-[#8DA5B1]/25 selection:text-white">
      {/* Top Bar — 3-Zone Contract */}
      <header className="sticky top-0 z-40 h-16 bg-[#090D12]/95 backdrop-blur-md border-b border-[#202B34] px-4 lg:px-8 flex items-center justify-between gap-8">
        <a
          href="#top"
          onClick={e => {
            if (activeArticleSlug) {
              e.preventDefault();
              handleCloseArticle();
            }
          }}
          className="flex items-center gap-2.5 whitespace-nowrap shrink-0"
        >
          <DimonexIcon size="md" />
          <span className="text-base font-bold tracking-[0.08em] text-[#E4EBEF]">DIMONEX</span>
        </a>

        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-[#A1AFB8]">
          <a href="#markets" onClick={handleCloseArticle} className="hover:text-[#E4EBEF] transition-colors whitespace-nowrap shrink-0">
            Markets
          </a>
          <a href="#features" onClick={handleCloseArticle} className="hover:text-[#E4EBEF] transition-colors whitespace-nowrap shrink-0">
            Architecture
          </a>
          <a href="#news" onClick={handleCloseArticle} className="hover:text-[#E4EBEF] transition-colors whitespace-nowrap shrink-0">
            Announcements
          </a>
          <a href="#docs" onClick={handleCloseArticle} className="hover:text-[#E4EBEF] transition-colors whitespace-nowrap shrink-0">
            Documentation
          </a>
        </nav>

        <div className="flex items-center gap-2.5 shrink-0">
          {user ? (
            <>
              {isMmOperator && (
                <a
                  href={crossUrls.consoleUrl}
                  className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[7px] bg-[#141C24] border border-[#16A879]/40 hover:border-[#16A879] text-xs font-semibold text-[#35B887] transition-colors whitespace-nowrap shrink-0"
                >
                  <Building2 className="w-3.5 h-3.5" />
                  <span>MM Console</span>
                </a>
              )}
              <a
                href={crossUrls.exchangeUrl}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[7px] bg-[#8DA5B1] hover:bg-[#A5BAC4] text-[#090D12] text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
              >
                <span>Open Exchange</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
              <button
                type="button"
                onClick={handleLogout}
                title="Sign Out"
                className="p-2 rounded-[7px] bg-[#141C24] border border-[#202B34] hover:border-[#2B3944] text-[#A1AFB8] hover:text-[#EA5B65] transition-colors cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setIsAuthModalOpen(true)}
                className="px-3.5 py-2 rounded-[7px] bg-[#141C24] hover:bg-[#17212B] border border-[#2B3944] text-xs font-semibold text-[#E4EBEF] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign In
              </button>
              <a
                href={crossUrls.exchangeUrl}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[7px] bg-[#8DA5B1] hover:bg-[#A5BAC4] text-[#090D12] text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
              >
                <span>Launch Exchange</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </a>
            </>
          )}
        </div>
      </header>

      <main id="top" className="flex-1 w-full max-w-[1280px] mx-auto px-4 lg:px-8 py-8 space-y-12">
        {activeArticleSlug ? (
          <ArticleDetailView
            slug={activeArticleSlug}
            onBack={handleCloseArticle}
            onOpenArticle={handleOpenArticle}
          />
        ) : (
          <>
            {/* 1. HERO SECTION */}
            <section className="rounded-[12px] bg-[#141C24] border border-[#202B34] overflow-hidden">
              <div className="relative w-full bg-[#070A0F] border-b border-[#202B34]">
                <img
                  src={DIMONEX_HERO_BANNER_SRC}
                  alt="DIMONEX Institutional Cryptocurrency Exchange"
                  referrerPolicy="no-referrer"
                  className="w-full max-h-[260px] object-contain object-center mx-auto select-none"
                  draggable={false}
                />
              </div>

              <div className="p-6 lg:p-10 grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
                <div className="lg:col-span-7 flex flex-col justify-between space-y-6">
                  <div className="space-y-4">
                    <p className="text-xs font-mono text-[#8DA5B1] tracking-wide">
                      DIMONEX Institutional Exchange · Spot IDR &amp; USDT Markets
                    </p>
                    <h1
                      className="font-bold text-[#E4EBEF] tracking-tight leading-[1.12] max-w-2xl"
                      style={{ fontSize: 'clamp(2.25rem, 4vw, 3.5rem)', textWrap: 'balance' as any }}
                    >
                      Precision in Every Trade.
                    </h1>
                    <p className="text-sm sm:text-base text-[#A1AFB8] max-w-xl leading-relaxed">
                      Direct Indonesian Rupiah (IDR) and Tether USD (USDT) spot and futures execution backed by a zero-float BigInt atomic ledger and deterministic FIFO order matching.
                    </p>
                  </div>

                  <div className="space-y-5">
                    <div className="flex flex-wrap items-center gap-3">
                      <a
                        href={crossUrls.exchangeUrl}
                        className="inline-flex items-center gap-2 px-5 py-2.5 rounded-[7px] bg-[#8DA5B1] hover:bg-[#A5BAC4] text-[#090D12] text-sm font-semibold transition-colors whitespace-nowrap shrink-0"
                      >
                        <TrendingUp className="w-4 h-4" />
                        <span>Launch Exchange Terminal</span>
                      </a>
                      {!user && (
                        <Button
                          variant="secondary"
                          size="lg"
                          onClick={() => setIsAuthModalOpen(true)}
                        >
                          Create Account
                        </Button>
                      )}
                      {isMmOperator && (
                        <a
                          href={crossUrls.consoleUrl}
                          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-[7px] bg-[#17212B] hover:bg-[#1D2832] border border-[#2B3944] text-sm font-semibold text-[#35B887] transition-colors whitespace-nowrap shrink-0"
                        >
                          <Building2 className="w-4 h-4" />
                          <span>MM Console</span>
                        </a>
                      )}
                    </div>

                    <div className="pt-4 grid grid-cols-3 gap-4 border-t border-[#202B34] font-mono tabular-nums">
                      <div>
                        <span className="block text-sm sm:text-base font-semibold text-[#E4EBEF]">
                          {pairs.length > 0 ? `${pairs.filter(p => !p.isDelisted).length} Pairs` : 'Live'}
                        </span>
                        <span className="text-xs text-[#71818B] font-sans">Active Spot Markets</span>
                      </div>
                      <div>
                        <span className="block text-sm sm:text-base font-semibold text-[#E4EBEF]">
                          Zero-Float
                        </span>
                        <span className="text-xs text-[#71818B] font-sans">BigInt Double-Entry</span>
                      </div>
                      <div>
                        <span className="block text-sm sm:text-base font-semibold text-[#35B887]">
                          Sub-ms FIFO
                        </span>
                        <span className="text-xs text-[#71818B] font-sans">In-Memory Matching</span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Live Reference Markets Panel */}
                <div className="lg:col-span-5 rounded-[10px] bg-[#111820] border border-[#2B3944] p-5 flex flex-col justify-between space-y-4">
                  <div className="flex items-center justify-between pb-3 border-b border-[#202B34]">
                    <div>
                      <span className="text-sm font-semibold text-[#E4EBEF] block">Live Order Books</span>
                      <span className="text-xs text-[#71818B]">Authoritative Exchange Feed</span>
                    </div>
                    <a
                      href={crossUrls.exchangeUrl}
                      className="text-xs font-medium text-[#8DA5B1] hover:text-[#E4EBEF] inline-flex items-center gap-1"
                    >
                      <span>Trade</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </a>
                  </div>

                  <div className="space-y-2 flex-1">
                    {isLoadingPairs && featuredPairs.length === 0 ? (
                      <div className="py-10 text-center text-xs text-[#71818B]">
                        Loading live market feeds...
                      </div>
                    ) : featuredPairs.length === 0 ? (
                      <div className="py-10 text-center text-xs text-[#71818B]">
                        Markets are initializing. Launch Exchange to view live depth.
                      </div>
                    ) : (
                      featuredPairs.map(pair => {
                        const chg = pair.priceChangePercent24h || pair.priceChange24h?.replace('+', '') || '0';
                        return (
                          <a
                            key={pair.id}
                            href={crossUrls.exchangeUrl}
                            className="flex items-center justify-between p-2.5 rounded-[7px] bg-[#141C24] hover:bg-[#17212B] border border-[#202B34] hover:border-[#2B3944] transition-colors"
                          >
                            <div className="flex items-center gap-2.5">
                              <AssetIcon symbol={pair.baseCurrency} logoUrl={pair.baseLogoUrl || undefined} size="xs" />
                              <div>
                                <span className="text-xs font-mono font-semibold text-[#E4EBEF] block">
                                  {pair.symbol || `${pair.baseCurrency}/${pair.quoteCurrency}`}
                                </span>
                                <span className="text-[11px] text-[#71818B]">
                                  Vol {formatPairVolume(pair.quoteVolume24h || '0', pair.quoteCurrency, pair.quoteDecimals)}
                                </span>
                              </div>
                            </div>
                            <div className="text-right font-mono tabular-nums">
                              <span className="text-xs font-semibold text-[#E4EBEF] block">
                                {formatQuotePrice(pair.lastPrice, pair.quoteCurrency, pair.quoteDecimals, true)}
                              </span>
                              <PercentageChange value={chg} size="xs" />
                            </div>
                          </a>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </section>

            {/* 2. LIVE MARKETS DIRECTORY */}
            <section id="markets" className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-[#E4EBEF] flex items-center gap-2">
                    <Activity className="w-4 h-4 text-[#8DA5B1]" />
                    <span>Exchange Markets</span>
                  </h2>
                  <p className="text-xs text-[#71818B] mt-0.5">
                    Real-time spot liquidity across IDR and USDT settlement quotes.
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-1 p-1 rounded-[8px] bg-[#141C24] border border-[#202B34]">
                    {(['ALL', 'IDR', 'USDT'] as const).map(tab => (
                      <button
                        key={tab}
                        type="button"
                        onClick={() => setMarketFilter(tab)}
                        className={`px-3 py-1 rounded-[6px] text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                          marketFilter === tab
                            ? 'bg-[#1D2832] text-[#E4EBEF] border border-[#2B3944]'
                            : 'text-[#A1AFB8] hover:text-[#E4EBEF]'
                        }`}
                      >
                        {tab === 'ALL' ? 'All Quotes' : `${tab} Markets`}
                      </button>
                    ))}
                  </div>
                  <a
                    href={crossUrls.exchangeUrl}
                    className="text-xs font-medium text-[#8DA5B1] hover:text-[#E4EBEF] inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    <span>All Markets</span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>

              <div className="rounded-[10px] bg-[#141C24] border border-[#202B34] overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-[#111820] border-b border-[#202B34] text-[11px] font-mono uppercase tracking-wider text-[#71818B]">
                      <tr>
                        <th className="py-3 px-4">Pair</th>
                        <th className="py-3 px-4 text-right">Last Price</th>
                        <th className="py-3 px-4 text-right">24h Change</th>
                        <th className="py-3 px-4 text-right hidden sm:table-cell">24h Volume</th>
                        <th className="py-3 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#202B34] font-mono tabular-nums">
                      {filteredMarkets.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-8 text-center text-[#71818B] font-sans">
                            {isLoadingPairs ? 'Synchronizing spot pairs...' : 'No active markets match this filter.'}
                          </td>
                        </tr>
                      ) : (
                        filteredMarkets.map(pair => {
                          const chg = pair.priceChangePercent24h || pair.priceChange24h?.replace('+', '') || '0';
                          return (
                            <tr key={pair.id} className="hover:bg-[#17212B]/60 transition-colors">
                              <td className="py-3 px-4">
                                <div className="flex items-center gap-2.5">
                                  <AssetIcon symbol={pair.baseCurrency} logoUrl={pair.baseLogoUrl || undefined} size="xs" />
                                  <div>
                                    <span className="font-semibold text-[#E4EBEF] block">
                                      {pair.symbol || `${pair.baseCurrency}/${pair.quoteCurrency}`}
                                    </span>
                                    <span className="text-[10px] text-[#71818B] font-sans">
                                      {pair.quoteCurrency} Quote
                                    </span>
                                  </div>
                                </div>
                              </td>
                              <td className="py-3 px-4 text-right font-semibold text-[#E4EBEF]">
                                {formatQuotePrice(pair.lastPrice, pair.quoteCurrency, pair.quoteDecimals, true)}
                              </td>
                              <td className="py-3 px-4 text-right">
                                <PercentageChange value={chg} size="xs" />
                              </td>
                              <td className="py-3 px-4 text-right text-[#A1AFB8] hidden sm:table-cell">
                                {formatPairVolume(pair.quoteVolume24h || pair.volume24h || '0', pair.quoteCurrency, pair.quoteDecimals)}
                              </td>
                              <td className="py-3 px-4 text-right font-sans">
                                <a
                                  href={crossUrls.exchangeUrl}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[6px] bg-[#17212B] hover:bg-[#1D2832] border border-[#2B3944] text-xs font-medium text-[#E4EBEF] transition-colors whitespace-nowrap"
                                >
                                  <span>Trade</span>
                                  <ArrowRight className="w-3 h-3" />
                                </a>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* 3. NEWS & ANNOUNCEMENTS */}
            <section id="news">
              <NewsCarousel onOpenArticle={handleOpenArticle} />
            </section>

            {/* 4. CORE ARCHITECTURE & INSTITUTIONAL CAPABILITIES */}
            <section id="features" className="rounded-[12px] bg-[#141C24] border border-[#202B34] p-6 lg:p-8 space-y-6">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-5 border-b border-[#202B34]">
                <div className="space-y-1 max-w-2xl">
                  <h2 className="text-xl font-semibold text-[#E4EBEF]">
                    Separated Core Engine &amp; Control Plane Architecture
                  </h2>
                  <p className="text-sm text-[#A1AFB8]">
                    Financial settlement and order matching run inside an isolated single-writer core process while telemetry, analytics, and operator tools scale independently.
                  </p>
                </div>
                <div className="shrink-0 w-full md:w-72 rounded-[8px] bg-[#070A0F] border border-[#2B3944] overflow-hidden">
                  <img
                    src={DIMONEX_EXCHANGE_BANNER_SRC}
                    alt="DIMONEX Core Infrastructure"
                    referrerPolicy="no-referrer"
                    className="w-full h-24 object-cover object-center select-none"
                    draggable={false}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="md:col-span-2 p-5 rounded-[10px] bg-[#111820] border border-[#202B34] space-y-2.5">
                  <div className="flex items-center gap-2 text-[#8DA5B1]">
                    <Zap className="w-4 h-4" />
                    <span className="text-xs font-mono">01 · Core Matching Engine</span>
                  </div>
                  <h3 className="text-base font-semibold text-[#E4EBEF]">
                    01. Deterministic Price-Time FIFO Execution
                  </h3>
                  <p className="text-xs sm:text-sm text-[#A1AFB8] leading-relaxed">
                    In-memory order books process Spot and Perpetual Futures with strict tick/lot validation, PostgreSQL transaction durability, and real-time WebSocket order book deltas.
                  </p>
                </div>

                <div className="p-5 rounded-[10px] bg-[#111820] border border-[#202B34] space-y-2.5">
                  <div className="flex items-center gap-2 text-[#35B887]">
                    <ShieldCheck className="w-4 h-4" />
                    <span className="text-xs font-mono">02 · Ledger Invariant</span>
                  </div>
                  <h3 className="text-base font-semibold text-[#E4EBEF]">
                    02. Zero-Float BigInt Accounting
                  </h3>
                  <p className="text-xs sm:text-sm text-[#A1AFB8] leading-relaxed">
                    Every trade, fee sweep, staking payout, and withdrawal balances identically across double-entry journal lines.
                  </p>
                </div>

                <div className="p-5 rounded-[10px] bg-[#111820] border border-[#202B34] space-y-2.5">
                  <div className="flex items-center gap-2 text-[#6D9FE8]">
                    <Layers className="w-4 h-4" />
                    <span className="text-xs font-mono">03 · Isolated MM Plane</span>
                  </div>
                  <h3 className="text-base font-semibold text-[#E4EBEF]">
                    03. Dedicated MM API &amp; WS Gateway
                  </h3>
                  <p className="text-xs sm:text-sm text-[#A1AFB8] leading-relaxed">
                    Telemetry streams, Redis read models, FX feeds, and bot orchestration run on an independently restartable control plane.
                  </p>
                </div>

                <div className="md:col-span-2 p-5 rounded-[10px] bg-[#111820] border border-[#202B34] space-y-2.5">
                  <div className="flex items-center gap-2 text-[#D6A85C]">
                    <Lock className="w-4 h-4" />
                    <span className="text-xs font-mono">04 · Cross-Domain Authentication</span>
                  </div>
                  <h3 className="text-base font-semibold text-[#E4EBEF]">
                    04. Unified Subdomain SSO &amp; Role Isolation
                  </h3>
                  <p className="text-xs sm:text-sm text-[#A1AFB8] leading-relaxed">
                    Signed HttpOnly session cookies and Redis-backed revocation synchronize trader and operator sessions seamlessly across dimonex.fun, app.dimonex.fun, and console.dimonex.fun.
                  </p>
                </div>
              </div>
            </section>

            {/* 5. API & PLATFORM DOCUMENTATION */}
            <section id="docs" className="rounded-[12px] bg-[#141C24] border border-[#202B34] p-6 lg:p-8 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h2 className="text-lg font-semibold text-[#E4EBEF] flex items-center gap-2">
                    <BookOpen className="w-4 h-4 text-[#8DA5B1]" />
                    <span>Platform Endpoints &amp; Domain Routing</span>
                  </h2>
                  <p className="text-xs text-[#71818B] mt-0.5">
                    Production API gateway and WebSocket namespaces served by api.dimonex.fun.
                  </p>
                </div>

                <div className="flex items-center gap-1 p-1 rounded-[8px] bg-[#111820] border border-[#202B34]">
                  {(
                    [
                      { id: 'SPOT_API', label: 'Spot & Futures API' },
                      { id: 'MM_API', label: 'MM Control Plane v1' },
                      { id: 'SSO_AUTH', label: 'SSO & Domains' },
                    ] as const
                  ).map(t => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setDocTab(t.id)}
                      className={`px-3 py-1.5 rounded-[6px] text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                        docTab === t.id
                          ? 'bg-[#1D2832] text-[#E4EBEF] border border-[#2B3944]'
                          : 'text-[#A1AFB8] hover:text-[#E4EBEF]'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>

              {docTab === 'SPOT_API' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs font-mono">
                  <div className="p-4 rounded-[8px] bg-[#111820] border border-[#202B34] space-y-2">
                    <span className="text-[#8DA5B1] font-semibold block">REST Market &amp; Execution</span>
                    <div className="space-y-1 text-[#A1AFB8]">
                      <div>GET /api/trading/pairs</div>
                      <div>GET /api/trading/depth/:pairId</div>
                      <div>GET /api/trading/trades/:pairId</div>
                      <div>POST /api/trading/order</div>
                      <div>GET /api/wallet/balances</div>
                    </div>
                  </div>
                  <div className="p-4 rounded-[8px] bg-[#111820] border border-[#202B34] space-y-2">
                    <span className="text-[#35B887] font-semibold block">Core WebSocket Stream (/ws)</span>
                    <div className="space-y-1 text-[#A1AFB8]">
                      <div>wss://api.dimonex.fun/ws</div>
                      <div>channel: depth:&lt;pairId&gt;</div>
                      <div>channel: trades:&lt;pairId&gt;</div>
                      <div>channel: ticker</div>
                      <div>channel: orders:&lt;userId&gt;</div>
                    </div>
                  </div>
                </div>
              )}

              {docTab === 'MM_API' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs font-mono">
                  <div className="p-4 rounded-[8px] bg-[#111820] border border-[#202B34] space-y-2">
                    <span className="text-[#8DA5B1] font-semibold block">MM Console REST (/api/mm/v1/*)</span>
                    <div className="space-y-1 text-[#A1AFB8]">
                      <div>GET /api/mm/v1/overview</div>
                      <div>GET /api/mm/v1/bots &amp; /bots/:id/analytics</div>
                      <div>GET /api/mm/v1/telemetry</div>
                      <div>GET /api/mm/v1/risk &amp; /activity-logs</div>
                      <div>POST /api/mm/v1/bots/:id/start | /stop</div>
                    </div>
                  </div>
                  <div className="p-4 rounded-[8px] bg-[#111820] border border-[#202B34] space-y-2">
                    <span className="text-[#35B887] font-semibold block">MM Telemetry Stream (/ws/mm/v1)</span>
                    <div className="space-y-1 text-[#A1AFB8]">
                      <div>wss://api.dimonex.fun/ws/mm/v1</div>
                      <div>snapshot / telemetry updates</div>
                      <div>fx-status &amp; bot-overview push</div>
                      <div>activity-log real-time stream</div>
                      <div>RBAC enforced (MM / ADMIN / SUPERADMIN)</div>
                    </div>
                  </div>
                </div>
              )}

              {docTab === 'SSO_AUTH' && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                  <a
                    href={crossUrls.landingUrl}
                    className="p-4 rounded-[8px] bg-[#111820] border border-[#202B34] hover:border-[#2B3944] space-y-1 transition-colors"
                  >
                    <span className="font-mono font-semibold text-[#E4EBEF] block">dimonex.fun</span>
                    <span className="text-[#A1AFB8] block">Public Portal, News &amp; Account Onboarding</span>
                  </a>
                  <a
                    href={crossUrls.exchangeUrl}
                    className="p-4 rounded-[8px] bg-[#111820] border border-[#202B34] hover:border-[#2B3944] space-y-1 transition-colors"
                  >
                    <span className="font-mono font-semibold text-[#E4EBEF] block">app.dimonex.fun</span>
                    <span className="text-[#A1AFB8] block">Spot, Futures, Wallets, Earn &amp; Copy Trading</span>
                  </a>
                  <a
                    href={crossUrls.consoleUrl}
                    className="p-4 rounded-[8px] bg-[#111820] border border-[#202B34] hover:border-[#2B3944] space-y-1 transition-colors"
                  >
                    <span className="font-mono font-semibold text-[#35B887] block">console.dimonex.fun</span>
                    <span className="text-[#A1AFB8] block">Market Maker Fleet, HFT Telemetry &amp; Risk Console</span>
                  </a>
                </div>
              )}
            </section>
          </>
        )}
      </main>

      {/* Quiet Institutional Footer */}
      <footer className="border-t border-[#202B34] bg-[#090D12] py-5 px-4 lg:px-8">
        <div className="max-w-[1280px] mx-auto flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-[#71818B]">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-[#E4EBEF] tracking-wider">DIMONEX</span>
            <span>·</span>
            <span>Precision in Every Trade</span>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <a href={crossUrls.exchangeUrl} className="hover:text-[#E4EBEF] transition-colors">
              Exchange Terminal
            </a>
            <a href={crossUrls.consoleUrl} className="hover:text-[#E4EBEF] transition-colors">
              MM Console
            </a>
            <a href="#docs" className="hover:text-[#E4EBEF] transition-colors">
              API Docs
            </a>
          </div>
        </div>
      </footer>

      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
        onAuthSuccess={(_token, authedUser) => {
          setUser(authedUser);
          loadLandingData();
        }}
      />
    </div>
  );
}

export function LandingApp() {
  return (
    <ToastProvider>
      <LandingContent />
    </ToastProvider>
  );
}

export default LandingApp;
