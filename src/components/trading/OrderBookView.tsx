/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * src/components/trading/OrderBookView.tsx
 * High-performance Order Book Depth Visualizer in Obsidian Iridium matte style
 * supporting up to 18-decimal precision without truncation, scientific notation,
 * or floating-point rounding.
 */

import React, { useState, useMemo, useRef, useEffect } from 'react';
import { TradingPairItem, OrderBookDisplayPrecision } from '../../types/index.js';
import {
  formatCrypto,
  safeBigInt,
  parseDecimalToUnits,
} from '../../lib/formatters.js';
import {
  DisplayPrecision,
  DISPLAY_PRECISION_OPTIONS,
  normalizeDisplayPrecision,
  resolveOrderBookPrecision,
  formatExactPrice,
  comparePriceValues,
  decimalToUnitsBigInt,
  computeOrderBookGroupingOptions,
  isDecimalRepresentation,
  expandPlainDecimal,
} from '../../lib/orderBookPrecision.js';
import { D3DepthChart } from './D3DepthChart.js';
import {
  AreaChart as AreaChartIcon,
  Layers,
  Flame,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';

interface UserOrderSummary {
  count: number;
  totalQty: string;
  isBot: boolean;
}

interface Props {
  pair: TradingPairItem;
  depth: {
    bids: [string, string, string][];
    asks: [string, string, string][];
    spread: string;
  };
  myOpenOrderPrices?: Set<string>;
  myOrdersByPrice?: Map<string, UserOrderSummary>;
  userRole?: string;
  compact?: boolean;
  displayPrecision?: OrderBookDisplayPrecision;
  onChangeDisplayPrecision?: (precision: OrderBookDisplayPrecision) => void;
  onSelectPrice: (priceUnits: string) => void;
}

export type OrderBookViewMode = 'SPLIT' | 'DEPTH_D3' | 'HYBRID' | 'BIDS' | 'ASKS';

export interface AggregatedLevel {
  price: string;
  rawPrice: string;
  qty: string;
  cumQty: string;
  orderCount: number;
  densityPercent: number;
  isWall: boolean;
  isTopWall: boolean;
  side: 'BID' | 'ASK';
}

export const OrderBookView: React.FC<Props> = ({
  pair,
  depth,
  myOpenOrderPrices,
  myOrdersByPrice,
  compact = false,
  displayPrecision: controlledDisplayPrecision,
  onChangeDisplayPrecision,
  onSelectPrice,
}) => {
  const [showHeatmap, setShowHeatmapState] = useState<boolean>(() => {
    const saved = localStorage.getItem('dimonex_orderbook_heatmap');
    return saved !== null ? saved === 'true' : true;
  });

  const toggleHeatmap = () => {
    setShowHeatmapState(prev => {
      const next = !prev;
      localStorage.setItem('dimonex_orderbook_heatmap', String(next));
      return next;
    });
  };

  const [viewMode, setViewModeState] = useState<OrderBookViewMode>(() => {
    const saved = localStorage.getItem('dimonex_orderbook_view');
    if (saved && ['SPLIT', 'DEPTH_D3', 'HYBRID', 'BIDS', 'ASKS'].includes(saved)) {
      return saved as OrderBookViewMode;
    }
    return 'SPLIT';
  });

  const setViewMode = (mode: OrderBookViewMode) => {
    setViewModeState(mode);
    localStorage.setItem('dimonex_orderbook_view', mode);
  };

  const [uncontrolledDisplayPrecision, setUncontrolledDisplayPrecision] =
    useState<DisplayPrecision>(() =>
      normalizeDisplayPrecision(localStorage.getItem('dimonex_orderbook_display_precision'))
    );

  const selectedDisplayPrecision: DisplayPrecision =
    controlledDisplayPrecision !== undefined
      ? normalizeDisplayPrecision(controlledDisplayPrecision)
      : uncontrolledDisplayPrecision;

  const handleSelectDisplayPrecision = (rawValue: string) => {
    const next = normalizeDisplayPrecision(rawValue);
    if (controlledDisplayPrecision === undefined) {
      setUncontrolledDisplayPrecision(next);
    }
    try {
      localStorage.setItem('dimonex_orderbook_display_precision', String(next));
    } catch {}
    onChangeDisplayPrecision?.(next);
  };

  const isQuoteIDR = (pair.quoteCurrency || 'IDR').toUpperCase() === 'IDR';
  const quoteDecimals =
    pair.quoteDecimals !== undefined && pair.quoteDecimals !== null
      ? pair.quoteDecimals
      : isQuoteIDR
      ? 2
      : 6;

  // Observe visible prices purely with BigInt/string precision so active significant digits are never clipped
  const observedBookPrices = useMemo(() => {
    const samples: string[] = [];
    if (depth.asks) {
      for (let i = 0; i < Math.min(depth.asks.length, 60); i++) {
        if (depth.asks[i]?.[0]) samples.push(depth.asks[i][0]);
      }
    }
    if (depth.bids) {
      for (let i = 0; i < Math.min(depth.bids.length, 60); i++) {
        if (depth.bids[i]?.[0]) samples.push(depth.bids[i][0]);
      }
    }
    return samples;
  }, [depth.asks, depth.bids]);

  const precisionMeta = useMemo(
    () => resolveOrderBookPrecision(pair, selectedDisplayPrecision, observedBookPrices),
    [pair, selectedDisplayPrecision, observedBookPrices]
  );

  // For IDR quotes in 'auto' mode with zero fractional sen, preserve clean whole-Rupiah styling
  const effectiveRowTargetDecimals =
    isQuoteIDR &&
    selectedDisplayPrecision === 'auto' &&
    precisionMeta.observedMaxPrecision === 0 &&
    precisionMeta.tickPrecision === 0
      ? 0
      : precisionMeta.effectivePrecision;

  const refPriceUnits = useMemo(() => {
    const lp = decimalToUnitsBigInt(pair.lastPrice || '0', quoteDecimals);
    if (lp > 0n) return lp;
    const bestAsk = depth.asks?.[0]?.[0];
    if (bestAsk) return decimalToUnitsBigInt(bestAsk, quoteDecimals);
    const bestBid = depth.bids?.[0]?.[0];
    if (bestBid) return decimalToUnitsBigInt(bestBid, quoteDecimals);
    return 0n;
  }, [pair.lastPrice, depth.asks, depth.bids, quoteDecimals]);

  const aggregationOptions = useMemo(
    () => computeOrderBookGroupingOptions(refPriceUnits, quoteDecimals, isQuoteIDR),
    [refPriceUnits, quoteDecimals, isQuoteIDR]
  );

  const [groupingPrecision, setGroupingPrecisionState] = useState<string>(() => {
    const saved = localStorage.getItem('dimonex_orderbook_precision');
    return saved || 'exact';
  });

  const setGroupingPrecision = (p: string) => {
    setGroupingPrecisionState(p);
    localStorage.setItem('dimonex_orderbook_precision', p);
  };

  useEffect(() => {
    if (!aggregationOptions.some(opt => opt.value === groupingPrecision)) {
      setGroupingPrecisionState('exact');
      localStorage.setItem('dimonex_orderbook_precision', 'exact');
    }
  }, [pair.id, aggregationOptions, groupingPrecision]);

  const stepUnits = useMemo<bigint>(() => {
    if (groupingPrecision === 'exact') return 1n;
    const parsed = parseDecimalToUnits(groupingPrecision, quoteDecimals);
    return parsed > 0n ? parsed : 1n;
  }, [groupingPrecision, quoteDecimals]);

  const asksContainerRef = useRef<HTMLDivElement>(null);

  const aggregateSide = (
    entries: [string, string, string][],
    isAsk: boolean
  ): { price: string; rawPrice: string; qty: string; cumQty: string; orderCount: number; side: 'BID' | 'ASK' }[] => {
    if (!entries || entries.length === 0) return [];

    const bucketMap = new Map<string, { rawPrice: string; qty: bigint; count: number }>();

    for (const [pStr, qStr] of entries) {
      const q = safeBigInt(qStr);
      if (q <= 0n || !pStr) continue;

      const trimmedP = String(pStr).trim();
      const rawIsDecimal = isDecimalRepresentation(trimmedP);

      if (stepUnits <= 1n) {
        // Exact ungrouped level: preserve original price representation and exact numeric key
        const canonicalKey = rawIsDecimal ? expandPlainDecimal(trimmedP) : decimalToUnitsBigInt(trimmedP, quoteDecimals).toString();
        const existing = bucketMap.get(canonicalKey);
        if (existing) {
          existing.qty += q;
          existing.count += 1;
        } else {
          bucketMap.set(canonicalKey, {
            rawPrice: rawIsDecimal ? expandPlainDecimal(trimmedP) : trimmedP,
            qty: q,
            count: 1,
          });
        }
        continue;
      }

      const rawP = decimalToUnitsBigInt(trimmedP, quoteDecimals);
      const bucketP = isAsk
        ? ((rawP + stepUnits - 1n) / stepUnits) * stepUnits
        : (rawP / stepUnits) * stepUnits;

      const bucketKey = bucketP.toString();
      const existing = bucketMap.get(bucketKey);
      if (existing) {
        existing.qty += q;
        existing.count += 1;
      } else {
        bucketMap.set(bucketKey, {
          rawPrice: bucketKey,
          qty: q,
          count: 1,
        });
      }
    }

    // Exact numeric comparison (never lexicographical string sort)
    const sortedBuckets = Array.from(bucketMap.entries()).sort((a, b) => {
      const cmp = comparePriceValues(a[0], b[0]);
      return isAsk ? cmp : -cmp;
    });

    let runningCum = 0n;
    return sortedBuckets.map(([p, data]) => {
      runningCum += data.qty;
      return {
        price: p,
        rawPrice: data.rawPrice,
        qty: data.qty.toString(),
        cumQty: runningCum.toString(),
        orderCount: data.count,
        side: isAsk ? 'ASK' : 'BID',
      };
    });
  };

  const aggregatedAsks = useMemo(
    () => aggregateSide(depth.asks, true),
    [depth.asks, stepUnits, quoteDecimals]
  );
  const aggregatedBids = useMemo(
    () => aggregateSide(depth.bids, false),
    [depth.bids, stepUnits, quoteDecimals]
  );

  const rawDisplayAsks = useMemo(() => {
    const limit = viewMode === 'ASKS' ? 100 : 50;
    return aggregatedAsks.slice(0, limit).reverse();
  }, [aggregatedAsks, viewMode]);

  const rawDisplayBids = useMemo(() => {
    const limit = viewMode === 'BIDS' ? 100 : 50;
    return aggregatedBids.slice(0, limit);
  }, [aggregatedBids, viewMode]);

  const { maxVolume, maxSingleLevelVolume, topResistanceWall, topSupportWall } = useMemo(() => {
    let maxCum = 0n;
    let maxSingle = 0n;
    let topAsk: { price: string; rawPrice: string; qty: bigint } | null = null;
    let topBid: { price: string; rawPrice: string; qty: bigint } | null = null;

    for (const a of rawDisplayAsks) {
      const q = safeBigInt(a.qty);
      const c = safeBigInt(a.cumQty);
      if (c > maxCum) maxCum = c;
      if (q > maxSingle) maxSingle = q;
      if (!topAsk || q > topAsk.qty) topAsk = { price: a.price, rawPrice: a.rawPrice, qty: q };
    }

    for (const b of rawDisplayBids) {
      const q = safeBigInt(b.qty);
      const c = safeBigInt(b.cumQty);
      if (c > maxCum) maxCum = c;
      if (q > maxSingle) maxSingle = q;
      if (!topBid || q > topBid.qty) topBid = { price: b.price, rawPrice: b.rawPrice, qty: q };
    }

    return {
      maxVolume: maxCum > 0n ? maxCum : 1n,
      maxSingleLevelVolume: maxSingle > 0n ? maxSingle : 1n,
      topResistanceWall: topAsk && topAsk.qty > 0n ? topAsk : null,
      topSupportWall: topBid && topBid.qty > 0n ? topBid : null,
    };
  }, [rawDisplayAsks, rawDisplayBids]);

  const displayAsks = useMemo<AggregatedLevel[]>(() => {
    return rawDisplayAsks.map(row => {
      const q = safeBigInt(row.qty);
      const density =
        maxSingleLevelVolume > 0n
          ? Math.min(100, Math.round(Number((q * 100n) / maxSingleLevelVolume)))
          : 0;
      const isTop = topResistanceWall !== null && row.price === topResistanceWall.price;
      const isWall = density >= 70 || isTop;
      return { ...row, densityPercent: density, isWall, isTopWall: isTop };
    });
  }, [rawDisplayAsks, maxSingleLevelVolume, topResistanceWall]);

  const displayBids = useMemo<AggregatedLevel[]>(() => {
    return rawDisplayBids.map(row => {
      const q = safeBigInt(row.qty);
      const density =
        maxSingleLevelVolume > 0n
          ? Math.min(100, Math.round(Number((q * 100n) / maxSingleLevelVolume)))
          : 0;
      const isTop = topSupportWall !== null && row.price === topSupportWall.price;
      const isWall = density >= 70 || isTop;
      return { ...row, densityPercent: density, isWall, isTopWall: isTop };
    });
  }, [rawDisplayBids, maxSingleLevelVolume, topSupportWall]);

  useEffect(() => {
    if (viewMode === 'SPLIT' && asksContainerRef.current) {
      asksContainerRef.current.scrollTop = asksContainerRef.current.scrollHeight;
    }
  }, [pair.id, viewMode]);

  const formatBookPrice = (priceVal: string, includeCurrency = false) =>
    formatExactPrice(priceVal, {
      internalDecimals: precisionMeta.internalDecimals,
      targetDecimals: effectiveRowTargetDecimals,
      isIDR: isQuoteIDR,
      includeCurrency,
      currencySymbol: pair.quoteCurrency,
      preserveSignificantDigits: true,
    });

  const spreadFormatted = useMemo(() => {
    try {
      return formatExactPrice(depth.spread, {
        internalDecimals: precisionMeta.internalDecimals,
        targetDecimals: effectiveRowTargetDecimals,
        isIDR: isQuoteIDR,
        includeCurrency: true,
        currencySymbol: pair.quoteCurrency,
        preserveSignificantDigits: true,
      });
    } catch {
      return depth.spread;
    }
  }, [depth.spread, precisionMeta.internalDecimals, effectiveRowTargetDecimals, isQuoteIDR, pair.quoteCurrency]);

  const getBucketUserOrderSummary = (
    bucketPrice: string,
    isAsk: boolean
  ): UserOrderSummary | null => {
    if (!myOrdersByPrice || myOrdersByPrice.size === 0) return null;
    if (stepUnits <= 1n) {
      return myOrdersByPrice.get(bucketPrice) || null;
    }
    try {
      const bP = decimalToUnitsBigInt(bucketPrice, quoteDecimals);
      const minP = isAsk ? bP - stepUnits + 1n : bP;
      const maxP = isAsk ? bP : bP + stepUnits - 1n;

      let count = 0;
      let totalQty = 0n;
      let isBot = false;

      for (const [pStr, summary] of myOrdersByPrice.entries()) {
        try {
          const p = decimalToUnitsBigInt(pStr, quoteDecimals);
          if (p >= minP && p <= maxP) {
            count += summary.count;
            totalQty += safeBigInt(summary.totalQty);
            if (summary.isBot) isBot = true;
          }
        } catch {}
      }
      return count > 0 ? { count, totalQty: totalQty.toString(), isBot } : null;
    } catch {
      return null;
    }
  };

  // Responsive tabular numeral sizing for high-precision (up to 18 decimal) price strings
  const rowPriceSizeClass =
    precisionMeta.effectivePrecision >= 14
      ? 'text-[10px] sm:text-[10.5px]'
      : precisionMeta.effectivePrecision >= 9
      ? 'text-[11px]'
      : 'text-xs';

  const rowGridClass =
    'grid grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)_minmax(0,1fr)] gap-1.5 px-2.5 sm:px-3 items-center';

  const renderAskRow = (row: AggregatedLevel, idx: number) => {
    const { price, rawPrice, qty, cumQty, orderCount, densityPercent, isWall, isTopWall } = row;
    const depthPercent =
      maxVolume > 0n ? Math.min(100, Number((safeBigInt(cumQty) * 100n) / maxVolume)) : 0;
    const userOrderSummary = getBucketUserOrderSummary(price, true);
    const isMyOrder = Boolean(userOrderSummary);
    const formattedPrice = formatBookPrice(rawPrice, false);

    return (
      <button
        key={`ask-${price}-${idx}`}
        type="button"
        onClick={() => onSelectPrice(rawPrice)}
        title={`Price: ${formattedPrice} ${pair.quoteCurrency}`}
        className={`relative ${rowGridClass} py-0.5 ${rowPriceSizeClass} font-mono tabular-nums text-right hover:bg-[#EA5B65]/12 transition-colors w-full cursor-pointer ${
          isMyOrder ? 'bg-[#EA5B65]/10 border-l-2 border-[#EA5B65]' : ''
        } ${
          showHeatmap && isTopWall
            ? 'border-r-2 border-[#D6A85C] bg-[#2C2415]/30'
            : showHeatmap && isWall
            ? 'border-r border-[#EA5B65]/60'
            : ''
        }`}
      >
        <div
          className="absolute right-0 top-0 bottom-0 bg-[#EA5B65]/10 pointer-events-none"
          style={{ width: `${depthPercent}%` }}
        />

        {showHeatmap && (
          <div
            className={`absolute right-0 top-0 bottom-0 pointer-events-none ${
              isTopWall
                ? 'bg-gradient-to-l from-[#D6A85C]/30 via-[#EA5B65]/25 to-transparent'
                : densityPercent >= 70
                ? 'bg-gradient-to-l from-[#EA5B65]/25 via-[#EA5B65]/12 to-transparent'
                : densityPercent >= 40
                ? 'bg-gradient-to-l from-[#EA5B65]/15 to-transparent'
                : 'bg-gradient-to-l from-[#EA5B65]/6 to-transparent'
            }`}
            style={{ width: `${densityPercent}%` }}
          />
        )}

        <div className="flex items-center gap-1 text-left relative z-10 min-w-0 overflow-x-auto scrollbar-none">
          <span className="font-semibold text-[#EA5B65] whitespace-nowrap" data-testid="orderbook-ask-price">
            {formattedPrice}
          </span>
          {isMyOrder && (
            <span className="text-[9px] px-1 rounded-[3px] bg-[#EA5B65] text-[#090D12] font-sans font-bold shrink-0">
              You
            </span>
          )}
          {showHeatmap && isTopWall && (
            <span className="text-[9px] px-1 rounded-[3px] bg-[#2C2415] text-[#D6A85C] border border-[#D6A85C]/40 font-sans font-semibold flex items-center gap-0.5 shrink-0">
              <Flame className="w-2.5 h-2.5" />
              <span className="hidden sm:inline">WALL</span>
            </span>
          )}
        </div>

        <div className="relative z-10 text-[#E4EBEF] flex items-center justify-end gap-1 min-w-0">
          <span className="whitespace-nowrap">{formatCrypto(qty, pair.baseDecimals)}</span>
          {orderCount > 1 && (
            <span
              className="text-[9px] text-[#A1AFB8] bg-[#17212B] px-1 rounded border border-[#2B3944] font-sans shrink-0"
              title={`${orderCount} orders aggregated`}
            >
              {orderCount}x
            </span>
          )}
        </div>

        <span className="text-[#71818B] relative z-10 text-right whitespace-nowrap min-w-0">
          {formatCrypto(cumQty, pair.baseDecimals)}
        </span>
      </button>
    );
  };

  const renderBidRow = (row: AggregatedLevel, idx: number) => {
    const { price, rawPrice, qty, cumQty, orderCount, densityPercent, isWall, isTopWall } = row;
    const depthPercent =
      maxVolume > 0n ? Math.min(100, Number((safeBigInt(cumQty) * 100n) / maxVolume)) : 0;
    const userOrderSummary = getBucketUserOrderSummary(price, false);
    const isMyOrder = Boolean(userOrderSummary);
    const formattedPrice = formatBookPrice(rawPrice, false);

    return (
      <button
        key={`bid-${price}-${idx}`}
        type="button"
        onClick={() => onSelectPrice(rawPrice)}
        title={`Price: ${formattedPrice} ${pair.quoteCurrency}`}
        className={`relative ${rowGridClass} py-0.5 ${rowPriceSizeClass} font-mono tabular-nums text-right hover:bg-[#16A879]/12 transition-colors w-full cursor-pointer ${
          isMyOrder ? 'bg-[#16A879]/10 border-l-2 border-[#16A879]' : ''
        } ${
          showHeatmap && isTopWall
            ? 'border-r-2 border-[#D6A85C] bg-[#2C2415]/30'
            : showHeatmap && isWall
            ? 'border-r border-[#16A879]/60'
            : ''
        }`}
      >
        <div
          className="absolute right-0 top-0 bottom-0 bg-[#16A879]/10 pointer-events-none"
          style={{ width: `${depthPercent}%` }}
        />

        {showHeatmap && (
          <div
            className={`absolute right-0 top-0 bottom-0 pointer-events-none ${
              isTopWall
                ? 'bg-gradient-to-l from-[#D6A85C]/30 via-[#16A879]/25 to-transparent'
                : densityPercent >= 70
                ? 'bg-gradient-to-l from-[#16A879]/25 via-[#16A879]/12 to-transparent'
                : densityPercent >= 40
                ? 'bg-gradient-to-l from-[#16A879]/15 to-transparent'
                : 'bg-gradient-to-l from-[#16A879]/6 to-transparent'
            }`}
            style={{ width: `${densityPercent}%` }}
          />
        )}

        <div className="flex items-center gap-1 text-left relative z-10 min-w-0 overflow-x-auto scrollbar-none">
          <span className="font-semibold text-[#16A879] whitespace-nowrap" data-testid="orderbook-bid-price">
            {formattedPrice}
          </span>
          {isMyOrder && (
            <span className="text-[9px] px-1 rounded-[3px] bg-[#16A879] text-[#090D12] font-sans font-bold shrink-0">
              You
            </span>
          )}
          {showHeatmap && isTopWall && (
            <span className="text-[9px] px-1 rounded-[3px] bg-[#2C2415] text-[#D6A85C] border border-[#D6A85C]/40 font-sans font-semibold flex items-center gap-0.5 shrink-0">
              <Flame className="w-2.5 h-2.5" />
              <span className="hidden sm:inline">WALL</span>
            </span>
          )}
        </div>

        <div className="relative z-10 text-[#E4EBEF] flex items-center justify-end gap-1 min-w-0">
          <span className="whitespace-nowrap">{formatCrypto(qty, pair.baseDecimals)}</span>
          {orderCount > 1 && (
            <span
              className="text-[9px] text-[#A1AFB8] bg-[#17212B] px-1 rounded border border-[#2B3944] font-sans shrink-0"
              title={`${orderCount} orders aggregated`}
            >
              {orderCount}x
            </span>
          )}
        </div>

        <span className="text-[#71818B] relative z-10 text-right whitespace-nowrap min-w-0">
          {formatCrypto(cumQty, pair.baseDecimals)}
        </span>
      </button>
    );
  };

  const isPriceChangePositive = useMemo(() => {
    const raw = (pair.priceChangePercent24h || pair.priceChange24h || '0').replace(/[%+]/g, '').trim();
    return !raw.startsWith('-');
  }, [pair.priceChange24h, pair.priceChangePercent24h]);

  const renderSpreadBar = () => (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-[#111820] border-y border-[#202B34] text-xs font-mono tabular-nums shrink-0">
      <div className="flex items-center gap-2 min-w-0 overflow-x-auto scrollbar-none">
        <span className="font-semibold text-xs sm:text-sm text-[#E4EBEF] whitespace-nowrap" data-testid="orderbook-last-price">
          {formatBookPrice(pair.lastPrice, true)}
        </span>
        <span
          className={`text-[11px] font-semibold shrink-0 ${
            isPriceChangePositive ? 'text-[#16A879]' : 'text-[#EA5B65]'
          }`}
        >
          {pair.priceChange24h?.endsWith('%')
            ? pair.priceChange24h
            : `${pair.priceChange24h || '0.00'}%`}
        </span>
      </div>
      <div className="text-[11px] text-[#71818B] whitespace-nowrap">
        <span>
          Spread: <strong className="text-[#A1AFB8]">{spreadFormatted}</strong>
        </span>
      </div>
    </div>
  );

  return (
    <div className="flex flex-col bg-[#141C24] border border-[#202B34] rounded-[8px] overflow-hidden h-full">
      {/* Header Controls */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 px-3 py-2 border-b border-[#202B34] bg-[#111820]">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold text-[#E4EBEF] whitespace-nowrap">Order Book</h3>

          <div className="flex items-center bg-[#141C24] p-0.5 rounded-[6px] border border-[#202B34] gap-0.5">
            <button
              type="button"
              title="Bids & Asks"
              onClick={() => setViewMode('SPLIT')}
              className={`p-1 rounded-[4px] cursor-pointer ${
                viewMode === 'SPLIT' ? 'bg-[#1D2832] text-[#E4EBEF]' : 'text-[#71818B] hover:text-[#E4EBEF]'
              }`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <rect x="2" y="2" width="12" height="5" rx="1" fill="#EA5B65" />
                <rect x="2" y="9" width="12" height="5" rx="1" fill="#16A879" />
              </svg>
            </button>

            <button
              type="button"
              title="D3 Depth Curve"
              onClick={() => setViewMode('DEPTH_D3')}
              className={`p-1 rounded-[4px] cursor-pointer ${
                viewMode === 'DEPTH_D3' ? 'bg-[#1D2832] text-[#16A879]' : 'text-[#71818B] hover:text-[#16A879]'
              }`}
            >
              <AreaChartIcon className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              title="Hybrid View"
              onClick={() => setViewMode('HYBRID')}
              className={`p-1 rounded-[4px] cursor-pointer ${
                viewMode === 'HYBRID' ? 'bg-[#1D2832] text-[#8DA5B1]' : 'text-[#71818B] hover:text-[#8DA5B1]'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              title="Bids Only"
              onClick={() => setViewMode('BIDS')}
              className={`p-1 rounded-[4px] cursor-pointer ${
                viewMode === 'BIDS' ? 'bg-[#1D2832]' : 'opacity-60 hover:opacity-100'
              }`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <rect x="2" y="2" width="12" height="3" rx="0.5" fill="#16A879" />
                <rect x="2" y="6.5" width="12" height="3" rx="0.5" fill="#16A879" />
                <rect x="2" y="11" width="12" height="3" rx="0.5" fill="#16A879" />
              </svg>
            </button>

            <button
              type="button"
              title="Asks Only"
              onClick={() => setViewMode('ASKS')}
              className={`p-1 rounded-[4px] cursor-pointer ${
                viewMode === 'ASKS' ? 'bg-[#1D2832]' : 'opacity-60 hover:opacity-100'
              }`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <rect x="2" y="2" width="12" height="3" rx="0.5" fill="#EA5B65" />
                <rect x="2" y="6.5" width="12" height="3" rx="0.5" fill="#EA5B65" />
                <rect x="2" y="11" width="12" height="3" rx="0.5" fill="#EA5B65" />
              </svg>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Display Precision Selector */}
          <div className="flex items-center gap-1">
            <select
              aria-label="Display Precision"
              data-testid="display-precision-select"
              value={String(selectedDisplayPrecision)}
              onChange={e => handleSelectDisplayPrecision(e.target.value)}
              title={`Display Precision (Effective: ${effectiveRowTargetDecimals} decimals)`}
              className="bg-[#141C24] text-[#E4EBEF] border border-[#202B34] hover:border-[#8DA5B1]/60 focus:border-[#8DA5B1] rounded-[5px] px-1.5 py-1 text-[10px] font-mono font-medium outline-none cursor-pointer transition-colors"
            >
              {DISPLAY_PRECISION_OPTIONS.map(opt => (
                <option key={String(opt.value)} value={String(opt.value)} className="bg-[#141C24] text-[#E4EBEF]">
                  {opt.label}
                </option>
              ))}
            </select>
            {precisionMeta.wasAutoAdjusted && (
              <span
                className="text-[9px] font-mono px-1 py-0.5 rounded bg-[#1D2832] text-[#8DA5B1] border border-[#2B3944]"
                title={`Automatically elevated to ${precisionMeta.effectivePrecision} decimals to preserve pair precision`}
              >
                Min {precisionMeta.effectivePrecision}
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={toggleHeatmap}
            className={`flex items-center gap-1 px-2 py-1 rounded-[5px] text-[10px] font-medium border transition-colors cursor-pointer ${
              showHeatmap
                ? 'bg-[#2C2415] text-[#D6A85C] border-[#D6A85C]/40'
                : 'bg-[#141C24] text-[#71818B] border-[#202B34] hover:text-[#E4EBEF]'
            }`}
          >
            <Flame className="w-3 h-3" />
            <span>Heatmap</span>
          </button>

          {viewMode !== 'DEPTH_D3' && (
            <div className="flex items-center bg-[#141C24] p-0.5 rounded-[5px] border border-[#202B34] text-[10px] font-mono">
              {aggregationOptions.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setGroupingPrecision(opt.value)}
                  className={`px-1.5 py-0.5 rounded-[4px] font-semibold transition-colors cursor-pointer ${
                    groupingPrecision === opt.value
                      ? 'bg-[#8DA5B1] text-[#090D12]'
                      : 'text-[#71818B] hover:text-[#E4EBEF]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Tactical Wall Strip */}
      {showHeatmap && (topResistanceWall || topSupportWall) && viewMode !== 'DEPTH_D3' && (
        <div className="grid grid-cols-2 gap-2 px-3 py-1 bg-[#090D12] border-b border-[#202B34] text-[10px] font-mono tabular-nums">
          <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto scrollbar-none">
            <TrendingDown className="w-3 h-3 text-[#EA5B65] shrink-0" />
            {topResistanceWall ? (
              <button
                type="button"
                onClick={() => onSelectPrice(topResistanceWall.rawPrice)}
                className="flex items-center gap-1 text-[#EA5B65] hover:underline font-semibold whitespace-nowrap cursor-pointer"
              >
                <span>{formatBookPrice(topResistanceWall.rawPrice, false)}</span>
                <span className="text-[#71818B] font-normal">
                  ({formatCrypto(topResistanceWall.qty.toString(), pair.baseDecimals)})
                </span>
              </button>
            ) : (
              <span className="text-[#53616A]">-</span>
            )}
          </div>

          <div className="flex items-center justify-end gap-1.5 min-w-0 overflow-x-auto scrollbar-none">
            <TrendingUp className="w-3 h-3 text-[#16A879] shrink-0" />
            {topSupportWall ? (
              <button
                type="button"
                onClick={() => onSelectPrice(topSupportWall.rawPrice)}
                className="flex items-center gap-1 text-[#16A879] hover:underline font-semibold whitespace-nowrap cursor-pointer"
              >
                <span>{formatBookPrice(topSupportWall.rawPrice, false)}</span>
                <span className="text-[#71818B] font-normal">
                  ({formatCrypto(topSupportWall.qty.toString(), pair.baseDecimals)})
                </span>
              </button>
            ) : (
              <span className="text-[#53616A]">-</span>
            )}
          </div>
        </div>
      )}

      {viewMode === 'DEPTH_D3' && (
        <div className="flex-1 p-2">
          <D3DepthChart
            pair={pair}
            depth={depth}
            myOpenOrderPrices={myOpenOrderPrices}
            onSelectPrice={onSelectPrice}
            height={420}
          />
        </div>
      )}

      {viewMode === 'HYBRID' && (
        <div className="flex flex-col flex-1 overflow-hidden">
          <div className="p-2 border-b border-[#202B34]">
            <D3DepthChart
              pair={pair}
              depth={depth}
              myOpenOrderPrices={myOpenOrderPrices}
              onSelectPrice={onSelectPrice}
              height={170}
              compact
            />
          </div>
          <div className={`${rowGridClass} py-1 text-[10px] text-[#71818B] font-medium border-b border-[#202B34] bg-[#111820]/60`}>
            <span className="text-left">Price ({pair.quoteCurrency})</span>
            <span className="text-right">Size ({pair.baseCurrency})</span>
            <span className="text-right">Total</span>
          </div>
          <div
            ref={asksContainerRef}
            className="flex-1 overflow-y-auto max-h-[140px] py-1 space-y-px"
            style={{ overscrollBehavior: 'contain' }}
          >
            {displayAsks.slice(-15).map((row, idx) => renderAskRow(row, idx))}
          </div>
          {renderSpreadBar()}
          <div
            className="flex-1 overflow-y-auto max-h-[140px] py-1 space-y-px"
            style={{ overscrollBehavior: 'contain' }}
          >
            {displayBids.slice(0, 15).map((row, idx) => renderBidRow(row, idx))}
          </div>
        </div>
      )}

      {viewMode !== 'DEPTH_D3' && viewMode !== 'HYBRID' && (
        <div className={`${rowGridClass} py-1.5 text-[11px] text-[#71818B] font-medium border-b border-[#202B34] bg-[#111820]/60`}>
          <span className="text-left">Price ({pair.quoteCurrency})</span>
          <span className="text-right">Size ({pair.baseCurrency})</span>
          <span className="text-right">Total</span>
        </div>
      )}

      {viewMode === 'SPLIT' && (
        <>
          <div
            ref={asksContainerRef}
            className={`flex-1 overflow-y-auto py-1 space-y-px ${compact ? 'max-h-[126px]' : 'max-h-[196px]'}`}
            style={{ overscrollBehavior: 'contain' }}
          >
            {displayAsks.length === 0 && (
              <div className="py-6 text-center text-[11px] text-[#71818B] font-mono">
                No open ask orders
              </div>
            )}
            {displayAsks.map((row, idx) => renderAskRow(row, idx))}
          </div>
          {renderSpreadBar()}
          <div
            className={`flex-1 overflow-y-auto py-1 space-y-px ${compact ? 'max-h-[126px]' : 'max-h-[196px]'}`}
            style={{ overscrollBehavior: 'contain' }}
          >
            {displayBids.length === 0 && (
              <div className="py-6 text-center text-[11px] text-[#71818B] font-mono">
                No open bid orders
              </div>
            )}
            {displayBids.map((row, idx) => renderBidRow(row, idx))}
          </div>
        </>
      )}

      {viewMode === 'ASKS' && (
        <div className="flex flex-col flex-1">
          <div
            ref={asksContainerRef}
            className="flex-1 overflow-y-auto max-h-[440px] py-1 space-y-px"
            style={{ overscrollBehavior: 'contain' }}
          >
            {displayAsks.length === 0 && (
              <div className="py-12 text-center text-[11px] text-[#71818B] font-mono">
                No open ask orders
              </div>
            )}
            {displayAsks.map((row, idx) => renderAskRow(row, idx))}
          </div>
          {renderSpreadBar()}
        </div>
      )}

      {viewMode === 'BIDS' && (
        <div className="flex flex-col flex-1">
          {renderSpreadBar()}
          <div
            className="flex-1 overflow-y-auto max-h-[440px] py-1 space-y-px"
            style={{ overscrollBehavior: 'contain' }}
          >
            {displayBids.length === 0 && (
              <div className="py-12 text-center text-[11px] text-[#71818B] font-mono">
                No open bid orders
              </div>
            )}
            {displayBids.map((row, idx) => renderBidRow(row, idx))}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between px-3 py-1.5 bg-[#090D12] border-t border-[#202B34] text-[10px] text-[#71818B] font-mono">
        <span>
          {displayAsks.length} Asks · {displayBids.length} Bids
        </span>
        <span className="text-[#A1AFB8]">
          {selectedDisplayPrecision === 'auto'
            ? `Auto (${effectiveRowTargetDecimals} dec)`
            : `${effectiveRowTargetDecimals} Decimals${precisionMeta.wasAutoAdjusted ? ' (Min Enforced)' : ''}`}{' '}
          · {groupingPrecision === 'exact' ? 'Exact' : `Group ${groupingPrecision}`}
        </span>
      </div>
    </div>
  );
};
