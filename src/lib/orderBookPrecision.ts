/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * src/lib/orderBookPrecision.ts
 * High-precision (up to 18 decimals) string & BigInt price engine for DIMONEX Order Book.
 *
 * STRICT FINANCIAL SAFETY:
 * - Zero IEEE-754 Number / parseFloat / toFixed() conversions for price formatting,
 *   parsing, sorting, grouping, or precision resolution.
 * - Never clips, rounds away, or hides significant digits.
 * - Never emits scientific notation (e.g. 3.21e-16).
 */

export type DisplayPrecision = 'auto' | 2 | 4 | 6 | 8 | 10 | 12 | 14 | 16 | 18;

export const DISPLAY_PRECISION_VALUES = [2, 4, 6, 8, 10, 12, 14, 16, 18] as const;

export const DISPLAY_PRECISION_OPTIONS: Array<{ value: DisplayPrecision; label: string }> = [
  { value: 'auto', label: 'Auto (Recommended)' },
  { value: 2, label: '2 Decimals' },
  { value: 4, label: '4 Decimals' },
  { value: 6, label: '6 Decimals' },
  { value: 8, label: '8 Decimals' },
  { value: 10, label: '10 Decimals' },
  { value: 12, label: '12 Decimals' },
  { value: 14, label: '14 Decimals' },
  { value: 16, label: '16 Decimals' },
  { value: 18, label: '18 Decimals' },
];

export const MAX_ORDERBOOK_DECIMALS = 18;

export function normalizeDisplayPrecision(value: unknown): DisplayPrecision {
  if (value === 'auto' || value === undefined || value === null || value === '') {
    return 'auto';
  }
  const str = String(value).trim().toLowerCase();
  if (str === 'auto') return 'auto';
  if (/^\d+$/.test(str)) {
    const parsed = parseInt(str, 10);
    if ((DISPLAY_PRECISION_VALUES as readonly number[]).includes(parsed)) {
      return parsed as DisplayPrecision;
    }
  }
  return 'auto';
}

export function clampDecimals(decimals: number, min = 0, max = MAX_ORDERBOOK_DECIMALS): number {
  if (!Number.isFinite(decimals)) return min;
  const intVal = Math.trunc(decimals);
  return Math.max(min, Math.min(max, intVal));
}

/**
 * Expand any numeric string (including accidental scientific notation like "3.21e-16")
 * into a canonical plain decimal string without losing precision or using Number().
 */
export function expandPlainDecimal(rawInput: string | bigint): string {
  if (typeof rawInput === 'bigint') {
    return rawInput.toString();
  }
  const cleaned = String(rawInput ?? '').trim().replace(/,/g, '');
  if (!cleaned) return '0';

  // Scientific notation handler using pure string digit shifting (never Number())
  const sciMatch = cleaned.match(/^([+-]?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/);
  if (sciMatch) {
    const sign = sciMatch[1] === '-' ? '-' : '';
    const intDigits = sciMatch[2] || '0';
    const fracDigits = sciMatch[3] || '';
    const exp = parseInt(sciMatch[4], 10);
    const digits = (intDigits + fracDigits).replace(/^0+/, '') || '0';
    if (digits === '0') return '0';

    const decimalPos = intDigits.length - (intDigits.length + fracDigits.length - digits.length);
    // Recompute exact dot position cleanly from original intDigits length
    const allDigits = intDigits + fracDigits;
    const newDotIndex = intDigits.length + exp;

    let plain: string;
    if (newDotIndex <= 0) {
      plain = `0.${'0'.repeat(-newDotIndex)}${allDigits}`;
    } else if (newDotIndex >= allDigits.length) {
      plain = `${allDigits}${'0'.repeat(newDotIndex - allDigits.length)}`;
    } else {
      plain = `${allDigits.slice(0, newDotIndex)}.${allDigits.slice(newDotIndex)}`;
    }

    const [pInt, pFrac = ''] = plain.split('.');
    const cleanInt = pInt.replace(/^0+(?=\d)/, '') || '0';
    const cleanFrac = pFrac.replace(/0+$/, '');
    const result = cleanFrac ? `${cleanInt}.${cleanFrac}` : cleanInt;
    return result === '0' ? '0' : `${sign}${result}`;
  }

  const plainMatch = cleaned.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!plainMatch) {
    return '0';
  }

  const sign = plainMatch[1] === '-' ? '-' : '';
  const intRaw = plainMatch[2] || '0';
  const fracRaw = plainMatch[3] || '';
  if (!intRaw && !fracRaw) return '0';

  const cleanInt = intRaw.replace(/^0+(?=\d)/, '') || '0';
  if (cleanInt === '0' && /^0*$/.test(fracRaw)) {
    return '0';
  }
  return fracRaw ? `${sign}${cleanInt}.${fracRaw}` : `${sign}${cleanInt}`;
}

export function isDecimalRepresentation(val: string | bigint): boolean {
  if (typeof val === 'bigint') return false;
  const s = String(val ?? '').trim();
  return s.includes('.') || /[eE][+-]?\d+/.test(s);
}

/**
 * Convert an exact integer-unit string (or bigint) into a plain decimal string
 * given `internalDecimals` using pure string slicing (zero Number()).
 */
export function unitsToPlainDecimal(unitsInput: string | bigint, internalDecimals: number): string {
  if (typeof unitsInput === 'string' && isDecimalRepresentation(unitsInput)) {
    return expandPlainDecimal(unitsInput);
  }

  const rawStr = typeof unitsInput === 'bigint' ? unitsInput.toString() : String(unitsInput ?? '').trim();
  if (!rawStr) return '0';

  let value: bigint;
  try {
    value = BigInt(rawStr);
  } catch {
    return '0';
  }

  const dec = Math.max(0, Math.trunc(internalDecimals || 0));
  if (dec === 0) return value.toString();
  if (value === 0n) return '0';

  const isNeg = value < 0n;
  const absStr = (isNeg ? -value : value).toString().padStart(dec + 1, '0');
  const intPart = absStr.slice(0, -dec) || '0';
  const fracPart = absStr.slice(-dec);
  return `${isNeg ? '-' : ''}${intPart}.${fracPart}`;
}

/**
 * Convert a plain decimal string (up to 18 decimals) or integer string
 * into scaled BigInt units using pure string padding (zero Number()).
 */
export function decimalToUnitsBigInt(value: string | bigint, internalDecimals: number): bigint {
  if (typeof value === 'bigint') return value;
  const trimmed = String(value ?? '').trim().replace(/,/g, '');
  if (!trimmed) return 0n;

  if (!isDecimalRepresentation(trimmed) && /^[+-]?\d+$/.test(trimmed)) {
    try {
      return BigInt(trimmed);
    } catch {
      return 0n;
    }
  }

  const plain = expandPlainDecimal(trimmed);
  const isNeg = plain.startsWith('-');
  const unsigned = isNeg ? plain.slice(1) : plain;
  const [intRaw = '0', fracRaw = ''] = unsigned.split('.');
  const dec = Math.max(0, Math.trunc(internalDecimals || 0));
  const cleanInt = intRaw.replace(/^0+(?=\d)/, '') || '0';
  const paddedFrac = dec === 0 ? '' : fracRaw.slice(0, dec).padEnd(dec, '0');
  try {
    const absUnits = BigInt(`${cleanInt}${paddedFrac}`);
    return isNeg ? -absUnits : absUnits;
  } catch {
    return 0n;
  }
}

/**
 * Exact numeric comparison of two plain decimal strings (never lexicographical).
 */
export function compareDecimalStrings(aInput: string, bInput: string): -1 | 0 | 1 {
  const a = expandPlainDecimal(aInput);
  const b = expandPlainDecimal(bInput);

  const aNeg = a.startsWith('-') && a !== '-0';
  const bNeg = b.startsWith('-') && b !== '-0';
  if (aNeg !== bNeg) return aNeg ? -1 : 1;

  const [aIntRaw = '0', aFracRaw = ''] = (aNeg ? a.slice(1) : a).split('.');
  const [bIntRaw = '0', bFracRaw = ''] = (bNeg ? b.slice(1) : b).split('.');

  const aInt = aIntRaw.replace(/^0+(?=\d)/, '') || '0';
  const bInt = bIntRaw.replace(/^0+(?=\d)/, '') || '0';

  let cmp = 0;
  if (aInt.length !== bInt.length) {
    cmp = aInt.length < bInt.length ? -1 : 1;
  } else if (aInt !== bInt) {
    cmp = aInt < bInt ? -1 : 1;
  } else {
    const maxFracLen = Math.max(aFracRaw.length, bFracRaw.length);
    const aFrac = aFracRaw.padEnd(maxFracLen, '0');
    const bFrac = bFracRaw.padEnd(maxFracLen, '0');
    if (aFrac !== bFrac) {
      cmp = aFrac < bFrac ? -1 : 1;
    }
  }

  if (cmp === 0) return 0;
  return (aNeg ? -cmp : cmp) as -1 | 0 | 1;
}

/**
 * Compare two price values that may be raw BigInt unit strings or decimal strings.
 */
export function comparePriceValues(a: string | bigint, b: string | bigint): -1 | 0 | 1 {
  const aIsDec = isDecimalRepresentation(a);
  const bIsDec = isDecimalRepresentation(b);

  if (!aIsDec && !bIsDec) {
    try {
      const biA = typeof a === 'bigint' ? a : BigInt(String(a).trim() || '0');
      const biB = typeof b === 'bigint' ? b : BigInt(String(b).trim() || '0');
      return biA < biB ? -1 : biA > biB ? 1 : 0;
    } catch {
      // fall through to decimal compare
    }
  }

  return compareDecimalStrings(
    typeof a === 'bigint' ? a.toString() : String(a),
    typeof b === 'bigint' ? b.toString() : String(b)
  );
}

/**
 * Count significant fractional decimal places (after trimming trailing zeros).
 * Example:
 *  "0.000000000000000321" -> 18
 *  "0.000000000000001000" -> 15
 *  "1.000000000000000001" -> 18
 *  "68500.250000"         -> 2
 */
export function countSignificantFractionalDecimals(plainDecimalStr: string): number {
  const plain = expandPlainDecimal(plainDecimalStr);
  const dotIdx = plain.indexOf('.');
  if (dotIdx === -1) return 0;
  const frac = plain.slice(dotIdx + 1).replace(/0+$/, '');
  return frac.length;
}

/**
 * Determine minimum fractional decimal places required to represent a pair's tickSize.
 * Supports both integer unit tickSize (e.g. "1" with internalDecimals=18 -> 18 decimals,
 * "10000" with internalDecimals=6 -> 2 decimals, "100" with internalDecimals=2 -> 0 decimals)
 * and plain decimal string tickSize (e.g. "0.000000000000000001" -> 18).
 */
export function getTickSizeDecimals(
  tickSize: string | undefined,
  internalDecimals: number
): number {
  if (!tickSize) return 0;
  const trimmed = String(tickSize).trim();
  if (!trimmed || trimmed === '0') return 0;

  if (isDecimalRepresentation(trimmed)) {
    return clampDecimals(countSignificantFractionalDecimals(trimmed));
  }

  if (!/^\d+$/.test(trimmed)) return 0;
  try {
    const tickUnits = BigInt(trimmed);
    if (tickUnits <= 0n) return 0;
    const plain = unitsToPlainDecimal(tickUnits, internalDecimals);
    return clampDecimals(countSignificantFractionalDecimals(plain));
  } catch {
    return 0;
  }
}

export interface PairPrecisionConfigInput {
  quoteCurrency?: string;
  quoteDecimals?: number | null;
  priceDecimals?: number | null;
  tickSize?: string;
  lastPrice?: string;
}

export interface PrecisionResolutionResult {
  internalDecimals: number;
  configuredPrecision: number;
  tickPrecision: number;
  observedMaxPrecision: number;
  minimumRequiredPrecision: number;
  selectedPrecision: DisplayPrecision;
  effectivePrecision: number;
  wasAutoAdjusted: boolean;
}

export function getPairInternalDecimals(pair: PairPrecisionConfigInput | undefined | null): number {
  const isIDR = (pair?.quoteCurrency || 'IDR').toUpperCase() === 'IDR';
  if (pair?.quoteDecimals !== undefined && pair?.quoteDecimals !== null) {
    return clampDecimals(pair.quoteDecimals);
  }
  return isIDR ? 2 : 6;
}

/**
 * Resolve effective Order Book Display Precision for any trading pair.
 *
 * Guarantees:
 * - 'auto' reads the configured pair precision and expands if active prices/tickSize require more.
 * - Manual selections never clip or lose valid tick increments or observed significant digits.
 */
export function resolveOrderBookPrecision(
  pair: PairPrecisionConfigInput | undefined | null,
  selectedDisplayPrecision: DisplayPrecision,
  observedPrices: Array<string | undefined> = []
): PrecisionResolutionResult {
  const isIDR = (pair?.quoteCurrency || 'IDR').toUpperCase() === 'IDR';
  const internalDecimals = getPairInternalDecimals(pair);
  const tickPrecision = getTickSizeDecimals(pair?.tickSize, internalDecimals);

  let observedMaxPrecision = 0;
  const samples = pair?.lastPrice ? [pair.lastPrice, ...observedPrices] : observedPrices;
  for (const raw of samples) {
    if (!raw) continue;
    const plain = isDecimalRepresentation(raw)
      ? expandPlainDecimal(raw)
      : unitsToPlainDecimal(raw, internalDecimals);
    const sig = countSignificantFractionalDecimals(plain);
    if (sig > observedMaxPrecision) {
      observedMaxPrecision = sig;
    }
    if (observedMaxPrecision >= MAX_ORDERBOOK_DECIMALS) {
      observedMaxPrecision = MAX_ORDERBOOK_DECIMALS;
      break;
    }
  }

  let configuredPrecision: number;
  if (pair?.priceDecimals !== undefined && pair?.priceDecimals !== null) {
    configuredPrecision = clampDecimals(pair.priceDecimals);
  } else if (isIDR) {
    configuredPrecision = clampDecimals(internalDecimals);
  } else if (pair?.tickSize && tickPrecision > 0) {
    // Respect pair's tick precision (minimum 2 decimals for USDT/crypto quote) alongside high-precision internalDecimals
    configuredPrecision = clampDecimals(
      internalDecimals > 8 ? Math.max(internalDecimals, tickPrecision) : Math.max(2, tickPrecision)
    );
  } else {
    configuredPrecision = clampDecimals(internalDecimals);
  }

  const minimumRequiredPrecision = clampDecimals(Math.max(tickPrecision, observedMaxPrecision));

  let effectivePrecision: number;
  let wasAutoAdjusted = false;

  if (selectedDisplayPrecision === 'auto') {
    effectivePrecision = clampDecimals(Math.max(configuredPrecision, minimumRequiredPrecision));
  } else {
    const requested = clampDecimals(selectedDisplayPrecision);
    if (requested < minimumRequiredPrecision) {
      effectivePrecision = minimumRequiredPrecision;
      wasAutoAdjusted = true;
    } else {
      effectivePrecision = requested;
    }
  }

  return {
    internalDecimals,
    configuredPrecision,
    tickPrecision,
    observedMaxPrecision,
    minimumRequiredPrecision,
    selectedPrecision: selectedDisplayPrecision,
    effectivePrecision,
    wasAutoAdjusted,
  };
}

function formatGroupedInteger(intPartStr: string, separator: ',' | '.'): string {
  const clean = intPartStr.replace(/^0+(?=\d)/, '') || '0';
  return clean.replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

export interface FormatExactPriceOptions {
  internalDecimals: number;
  targetDecimals: number;
  isRawUnits?: boolean;
  isIDR?: boolean;
  includeCurrency?: boolean;
  currencySymbol?: string;
  preserveSignificantDigits?: boolean;
  trimTrailingZeros?: boolean;
}

/**
 * Format any price (integer unit string, bigint, plain decimal string, or scientific string)
 * with exact precision up to 18 decimals. ZERO Number() / parseFloat() / toFixed().
 */
export function formatExactPrice(
  value: string | bigint,
  options: FormatExactPriceOptions
): string {
  const {
    internalDecimals,
    targetDecimals,
    isRawUnits = !isDecimalRepresentation(value),
    isIDR = false,
    includeCurrency = false,
    currencySymbol = isIDR ? 'IDR' : 'USDT',
    preserveSignificantDigits = true,
    trimTrailingZeros = false,
  } = options;

  const plain = isRawUnits
    ? unitsToPlainDecimal(value, internalDecimals)
    : expandPlainDecimal(value);

  const isNeg = plain.startsWith('-') && plain !== '-0';
  const unsigned = isNeg ? plain.slice(1) : plain;
  const [intRaw = '0', fracRaw = ''] = unsigned.split('.');

  const cleanInt = intRaw.replace(/^0+(?=\d)/, '') || '0';
  const sigFrac = fracRaw.replace(/0+$/, '');
  const clampedTarget = clampDecimals(targetDecimals);

  let finalDecimals: number;
  if (trimTrailingZeros) {
    finalDecimals = preserveSignificantDigits
      ? clampDecimals(Math.max(sigFrac.length, Math.min(clampedTarget, fracRaw.length)))
      : sigFrac.length;
  } else {
    finalDecimals = preserveSignificantDigits
      ? clampDecimals(Math.max(clampedTarget, sigFrac.length))
      : clampedTarget;
  }

  let displayFrac: string;
  if (finalDecimals === 0) {
    displayFrac = '';
  } else if (trimTrailingZeros) {
    displayFrac = sigFrac.padEnd(Math.min(clampedTarget, sigFrac.length), '0');
  } else {
    displayFrac = fracRaw.slice(0, finalDecimals).padEnd(finalDecimals, '0');
  }

  // IDR keeps existing Rp prefix + Indonesian thousand/decimal conventions when cleanly formatting
  if (isIDR) {
    const groupedIdrInt = formatGroupedInteger(cleanInt, '.');
    const idrBody = displayFrac ? `${groupedIdrInt},${displayFrac}` : groupedIdrInt;
    const signedIdr = `${isNeg ? '-' : ''}${idrBody}`;
    return includeCurrency ? `Rp ${signedIdr}` : signedIdr;
  }

  const groupedInt = formatGroupedInteger(cleanInt, ',');
  const numberPart = displayFrac
    ? `${isNeg ? '-' : ''}${groupedInt}.${displayFrac}`
    : `${isNeg ? '-' : ''}${groupedInt}`;

  return includeCurrency && currencySymbol
    ? `${numberPart} ${currencySymbol}`
    : numberPart;
}

export interface GroupingOption {
  label: string;
  value: string;
}

/**
 * Pure BigInt Order Book grouping step options supporting 0..18 decimals.
 * Never converts prices to Number.
 */
export function computeOrderBookGroupingOptions(
  refPriceUnits: bigint,
  internalDecimals: number,
  isIDR: boolean
): GroupingOption[] {
  const options: GroupingOption[] = [{ label: 'Exact', value: 'exact' }];
  const dec = clampDecimals(internalDecimals);

  if (isIDR) {
    const scale = 10n ** BigInt(dec);
    const wholeIdr = scale > 0n ? refPriceUnits / scale : refPriceUnits;
    if (wholeIdr > 0n && wholeIdr < 10000n) {
      options.push(
        { label: '1', value: '1' },
        { label: '10', value: '10' },
        { label: '100', value: '100' },
        { label: '1K', value: '1000' }
      );
    } else {
      options.push(
        { label: '10', value: '10' },
        { label: '100', value: '100' },
        { label: '1K', value: '1000' },
        { label: '10K', value: '10000' }
      );
    }
    return options;
  }

  // Determine exact decimal magnitude purely from BigInt digit length vs internalDecimals
  // e.g. refPriceUnits = 321n, internalDecimals = 18 -> digits=3, order = 3 - 18 = -15 (~1e-16)
  // Step options become 1e-18, 1e-17, 1e-16, 1e-15 (filtered to valid >= 10^-dec)
  const digitsLen = refPriceUnits > 0n ? refPriceUnits.toString().length : 0;
  const approxExponent = refPriceUnits > 0n ? digitsLen - 1 - dec : -Math.min(dec, 4);

  // Ideal base grouping starts 2 decimal orders below the leading digit, strictly above 1 unit (-dec)
  const minExp = dec > 0 ? -dec + 1 : 0;
  const maxExp = Math.max(0, approxExponent);
  const startExp = Math.max(minExp, Math.min(maxExp, approxExponent - 2));

  for (let i = 0; i < 4; i++) {
    const exp = startExp + i;
    if (exp < minExp) continue;
    let stepStr: string;
    if (exp >= 0) {
      stepStr = `1${'0'.repeat(exp)}`;
    } else {
      stepStr = `0.${'0'.repeat(-exp - 1)}1`;
    }
    const label = exp <= -7 ? `1e${exp}` : stepStr;
    options.push({ label, value: stepStr });
  }

  return options;
}
