import React from 'react';
import {
  BarChart2, Eye, TrendingUp, DollarSign, RefreshCw, Loader2,
  AlertTriangle, CheckCircle2, ExternalLink, Zap, ShieldAlert,
  ArrowUpRight, Info, Calendar, Sparkles, HelpCircle
} from 'lucide-react';
import { formatEasternDateTime, formatEasternTime } from '../../utils/dateFormat';

const TRAFFIC_OWNER_HEADER_LINE = 'Track how shoppers find and view this listing. Refresh pulls updated numbers from eBay (usually one day behind). Cost: $0.00.';
const TRAFFIC_DELAY_NOTE = 'eBay updates traffic numbers about one day behind.';
const TRAFFIC_STALE_TTL_MS = 12 * 60 * 60 * 1000;

export function sanitizeTrafficUiText(input) {
  let out = String(input || '');
  out = out.replace(/\bsell\.analytics\.readonly\b/gi, 'listing traffic access');
  out = out.replace(/\b(?:eBay\s+)?Sell\s+Analytics(?:\s+REST)?\s+API\b/gi, 'eBay traffic reports');
  out = out.replace(/\beBay\s+Analytics(?:\s+API)?\b/gi, 'eBay traffic');
  out = out.replace(/\bBrowse\s+API\b/gi, 'active listings lookup');
  out = out.replace(/\bMarketplace\s+Insights\b/gi, 'sold market data');
  out = out.replace(/\b(?:TOTAL_IMPRESSION_TOTAL|LISTING_IMPRESSION_TOTAL|LISTING_IMPRESSION_SEARCH_RESULTS_PAGE|LISTING_VIEWS_TOTAL|CLICK_THROUGH_RATE|SALES_CONVERSION_RATE)\b/g, 'traffic metrics');
  out = out.replace(/\bHTTP\s+\d{3}\b/gi, 'a temporary error');
  out = out.replace(/\bT-1\b/g, 'one day behind');
  out = out.replace(/\u2014|\u2013/g, '-');
  return out.replace(/\s{2,}/g, ' ').trim();
}

export function getPlainQuotaStatus(quota) {
  if (!quota || typeof quota !== 'object') return null;
  const limit = Number(quota.daily_limit ?? 100);
  const remaining = Math.max(0, Number(quota.remaining ?? limit));
  const used = Math.max(0, Number(quota.used ?? (limit - remaining)));
  const resetsInHours = Number(quota.resets_in_hours);
  const hasResetHours = Number.isFinite(resetsInHours) && resetsInHours >= 0;
  if (remaining <= 0) {
    return {
      isExhausted: true,
      isLow: true,
      used,
      remaining,
      limit,
      label: 'Daily limit reached, resets soon',
      resetNote: hasResetHours ? `Resets in about ${resetsInHours}h.` : 'Resets once a day.'
    };
  }
  return {
    isExhausted: false,
    isLow: remaining <= 30,
    isCritical: remaining <= 10,
    used,
    remaining,
    limit,
    label: `Daily checks left: ${remaining} of ${limit}`,
    resetNote: hasResetHours ? `Resets in about ${resetsInHours}h.` : 'Resets once a day.'
  };
}

export function getTrafficFreshnessStatus(analytics, nowMs = Date.now()) {
  const rawTs = analytics?.fetched_at || '';
  if (!rawTs) {
    return {
      state: 'unknown',
      isStale: false,
      timestamp: '',
      label: 'Not checked yet'
    };
  }
  const tsMs = Date.parse(rawTs);
  const isStale = Boolean(analytics?.stale) || (Number.isFinite(tsMs) && (nowMs - tsMs > TRAFFIC_STALE_TTL_MS));
  const formatted = formatEasternDateTime(rawTs, 'earlier');
  return {
    state: isStale ? 'stale' : 'fresh',
    isStale,
    timestamp: formatted,
    label: `${formatted} (${isStale ? 'Stale' : 'Fresh'})`
  };
}

/**
 * Interactive Explanatory Tooltip Component
 */
function InfoTooltip({ title, children, formula, benchmark, position = 'bottom', align = 'center' }) {
  const alignClasses = {
    center: 'left-1/2 -translate-x-1/2',
    left: 'left-0',
    right: 'right-0'
  }[align] || 'left-1/2 -translate-x-1/2';

  const positionClasses = position === 'top'
    ? 'bottom-full mb-2'
    : 'top-full mt-2';

  return (
    <span className="relative inline-flex items-center group/tip cursor-help select-none" tabIndex={0} role="tooltip">
      <HelpCircle className="w-3.5 h-3.5 text-slate-500 hover:text-amber-400 focus:text-amber-400 transition-colors ml-1 flex-shrink-0" />
      <span className={`absolute ${positionClasses} ${alignClasses} hidden group-hover/tip:flex group-focus-within/tip:flex flex-col w-64 sm:w-72 max-w-[calc(100vw-2rem)] max-h-[85dvh] overflow-y-auto p-3 bg-slate-950/95 border border-slate-700/80 rounded-xl shadow-2xl backdrop-blur-md z-50 pointer-events-none text-left transition-opacity duration-150`}>
        {title && (
          <span className="text-[11px] font-bold text-amber-300 pb-1 mb-1 border-b border-slate-800 flex items-center gap-1.5">
            <Info className="w-3 h-3 text-amber-400 flex-shrink-0" />
            <span>{title}</span>
          </span>
        )}
        <span className="text-[11px] leading-relaxed text-slate-300 font-normal whitespace-normal">
          {children}
        </span>
        {formula && (
          <span className="mt-2 pt-1.5 border-t border-slate-800/80 text-[10px] font-mono text-cyan-300 bg-slate-900/60 px-2 py-1 rounded">
            <strong>Formula:</strong> {formula}
          </span>
        )}
        {benchmark && (
          <span className="mt-1.5 text-[10px] text-slate-400 leading-normal">
            <span className="text-emerald-400 font-semibold">Benchmark:</span> {benchmark}
          </span>
        )}
      </span>
    </span>
  );
}

/**
 * Pure SVG Sparkline Component
 */
function MiniSparkline({ data = [], color = '#f59e0b', height = 36, width = 120 }) {
  if (!data || data.length < 2) {
    return <div className="h-9 w-full bg-slate-900/50 rounded flex items-center justify-center text-[10px] text-slate-600">No trend data</div>;
  }

  const max = Math.max(...data, 1);
  const min = Math.min(...data, 0);
  const range = max - min || 1;
  const padding = 3;
  const innerHeight = height - padding * 2;
  const innerWidth = width - padding * 2;

  const points = data.map((val, idx) => {
    const x = padding + (idx / (data.length - 1)) * innerWidth;
    const y = height - padding - ((val - min) / range) * innerHeight;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-9 overflow-visible">
      <defs>
        <linearGradient id={`grad-${color.replace('#', '')}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.25" />
          <stop offset="100%" stopColor={color} stopOpacity="0.0" />
        </linearGradient>
      </defs>
      <polygon
        points={`${padding},${height - padding} ${points} ${width - padding},${height - padding}`}
        fill={`url(#grad-${color.replace('#', '')})`}
      />
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
      />
    </svg>
  );
}

/**
 * Pure SVG Stacked Bar Chart for Daily Impressions (Promoted + Organic) & Page Views Line
 */
function ImpressionsAndViewsChart({ dates = [], impressions = [], promotedSeries = [], pageViews = [] }) {
  if (!dates || dates.length === 0) {
    return (
      <div className="h-64 flex flex-col items-center justify-center text-slate-500 text-xs">
        <BarChart2 className="w-8 h-8 text-slate-600 mb-2" />
        <span>No daily impressions data recorded for this date range.</span>
      </div>
    );
  }

  const chartWidth = 720;
  const chartHeight = 220;
  const paddingLeft = 45;
  const paddingRight = 45;
  const paddingTop = 25;
  const paddingBottom = 35;
  const plotWidth = chartWidth - paddingLeft - paddingRight;
  const plotHeight = chartHeight - paddingTop - paddingBottom;

  const maxImpression = Math.max(...impressions, 10);
  const maxPageView = Math.max(...pageViews, 5);

  const n = dates.length;
  const barWidth = Math.max(3, Math.min(18, (plotWidth / n) * 0.7));
  const slotWidth = plotWidth / n;

  // Grid steps (4 horizontal guide lines)
  const yTicks = [0, 0.33, 0.66, 1.0];

  // Page views polyline points
  const viewPoints = pageViews.map((pv, idx) => {
    const x = paddingLeft + idx * slotWidth + slotWidth / 2;
    const y = paddingTop + plotHeight - (pv / maxPageView) * plotHeight;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  return (
    <div className="w-full overflow-x-auto scrollbar-thin scrollbar-thumb-slate-800">
      <div className="min-w-[580px]">
        <svg viewBox={`0 0 ${chartWidth} ${chartHeight}`} className="w-full h-auto text-slate-400 select-none">
          {/* Horizontal Grid Lines */}
          {yTicks.map((ratio, idx) => {
            const y = paddingTop + plotHeight - ratio * plotHeight;
            const impVal = Math.round(ratio * maxImpression);
            const viewVal = Math.round(ratio * maxPageView);
            return (
              <g key={idx} className="text-[10px] font-mono">
                <line
                  x1={paddingLeft}
                  y1={y}
                  x2={chartWidth - paddingRight}
                  y2={y}
                  stroke="#1e293b"
                  strokeDasharray={idx === 0 ? "none" : "3,3"}
                  strokeWidth="1"
                />
                {/* Left Y Axis (Impressions) */}
                <text x={paddingLeft - 8} y={y + 3} textAnchor="end" fill="#94a3b8" className="text-[9px]">
                  {impVal}
                </text>
                {/* Right Y Axis (Page Views) */}
                <text x={chartWidth - paddingRight + 8} y={y + 3} textAnchor="start" fill="#38bdf8" className="text-[9px]">
                  {viewVal}
                </text>
              </g>
            );
          })}

          {/* Stacked Bars for each day */}
          {dates.map((dateStr, idx) => {
            const totalImp = impressions[idx] || 0;
            const promImp = promotedSeries[idx] || 0;
            const orgImp = Math.max(0, totalImp - promImp);

            const x = paddingLeft + idx * slotWidth + (slotWidth - barWidth) / 2;

            const totalHeight = (totalImp / maxImpression) * plotHeight;
            const promHeight = (promImp / maxImpression) * plotHeight;
            const orgHeight = totalHeight - promHeight;

            const totalY = paddingTop + plotHeight - totalHeight;
            const promY = paddingTop + plotHeight - promHeight;
            const pv = pageViews[idx] || 0;

            const isKeyDate = idx === 0 || idx === Math.floor(n / 2) || idx === n - 1 || idx % Math.ceil(n / 6) === 0;

            return (
              <g key={dateStr}>
                {/* Organic Base Bar */}
                {orgHeight > 0 && (
                  <rect
                    x={x}
                    y={totalY}
                    width={barWidth}
                    height={orgHeight}
                    fill="#334155"
                    rx="1.5"
                    className="hover:fill-slate-400 transition-colors"
                  >
                    <title>{`${dateStr}: ${totalImp} Total Impressions (${orgImp} Organic, ${promImp} Promoted) | ${pv} Page Views`}</title>
                  </rect>
                )}

                {/* Promoted Top Bar */}
                {promHeight > 0 && (
                  <rect
                    x={x}
                    y={totalY + orgHeight}
                    width={barWidth}
                    height={promHeight}
                    fill="#f59e0b"
                    rx="1.5"
                    className="hover:fill-amber-300 transition-colors"
                  >
                    <title>{`${dateStr}: ${totalImp} Total Impressions (${orgImp} Organic, ${promImp} Promoted) | ${pv} Page Views`}</title>
                  </rect>
                )}

                {/* Zero bar placeholder */}
                {totalHeight === 0 && (
                  <rect
                    x={x}
                    y={paddingTop + plotHeight - 1}
                    width={barWidth}
                    height={1}
                    fill="#1e293b"
                  >
                    <title>{`${dateStr}: 0 Impressions | ${pv} Page Views`}</title>
                  </rect>
                )}

                {/* X Axis Date Label */}
                {isKeyDate && (
                  <text
                    x={x + barWidth / 2}
                    y={chartHeight - 10}
                    textAnchor="middle"
                    fill="#64748b"
                    className="text-[9px] font-mono"
                  >
                    {dateStr.slice(5)}
                  </text>
                )}
              </g>
            );
          })}

          {/* Page Views Overlay Line */}
          {pageViews.length > 1 && (
            <>
              <polyline
                fill="none"
                stroke="#0284c7"
                strokeWidth="4"
                strokeOpacity="0.3"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={viewPoints}
              />
              <polyline
                fill="none"
                stroke="#38bdf8"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={viewPoints}
              />
              {/* Dot markers on page views */}
              {pageViews.map((pv, idx) => {
                if (pv === 0 && n > 20) return null;
                const cx = paddingLeft + idx * slotWidth + slotWidth / 2;
                const cy = paddingTop + plotHeight - (pv / maxPageView) * plotHeight;
                return (
                  <circle
                    key={idx}
                    cx={cx}
                    cy={cy}
                    r={pv > 0 ? 3 : 1.5}
                    fill="#38bdf8"
                    stroke="#0f172a"
                    strokeWidth="1"
                    className="hover:r-4 transition-all"
                  >
                    <title>{`${dates[idx]}: ${pv} Page Views`}</title>
                  </circle>
                );
              })}
            </>
          )}
        </svg>
      </div>
    </div>
  );
}

/**
 * Pure SVG Dual Line Chart for CTR & Sales Conversion Rate Trends
 */
function ConversionAndCtrChart({ dates = [], ctrSeries = [], conversionSeries = [] }) {
  if (!dates || dates.length === 0) return null;

  // Defensively ensure series values are decimal fractions (<= 1.0)
  const safeCtrSeries = (ctrSeries || []).map(v => (v > 1.0 ? v / 100 : v));
  const safeConversionSeries = (conversionSeries || []).map(v => (v > 1.0 ? v / 100 : v));

  const chartWidth = 720;
  const chartHeight = 180;
  const paddingLeft = 45;
  const paddingRight = 45;
  const paddingTop = 20;
  const paddingBottom = 35;
  const plotWidth = chartWidth - paddingLeft - paddingRight;
  const plotHeight = chartHeight - paddingTop - paddingBottom;

  const maxRate = Math.max(
    Math.max(...safeCtrSeries, 0),
    Math.max(...safeConversionSeries, 0),
    0.05
  );

  const n = dates.length;
  const slotWidth = plotWidth / n;

  const ctrPoints = safeCtrSeries.map((val, idx) => {
    const x = paddingLeft + idx * slotWidth + slotWidth / 2;
    const y = paddingTop + plotHeight - (val / maxRate) * plotHeight;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  const convPoints = safeConversionSeries.map((val, idx) => {
    const x = paddingLeft + idx * slotWidth + slotWidth / 2;
    const y = paddingTop + plotHeight - (val / maxRate) * plotHeight;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  const yTicks = [0, 0.5, 1.0];

  return (
    <div className="w-full overflow-x-auto scrollbar-thin scrollbar-thumb-slate-800">
      <div className="min-w-[580px]">
        <svg viewBox={`0 0 ${chartWidth} ${chartHeight}`} className="w-full h-auto text-slate-400 select-none">
          {/* Guide Lines */}
          {yTicks.map((ratio, idx) => {
            const y = paddingTop + plotHeight - ratio * plotHeight;
            const pctLabel = `${(ratio * maxRate * 100).toFixed(1)}%`;
            return (
              <g key={idx} className="text-[9px] font-mono">
                <line
                  x1={paddingLeft}
                  y1={y}
                  x2={chartWidth - paddingRight}
                  y2={y}
                  stroke="#1e293b"
                  strokeDasharray={idx === 0 ? "none" : "3,3"}
                  strokeWidth="1"
                />
                <text x={paddingLeft - 8} y={y + 3} textAnchor="end" fill="#94a3b8">
                  {pctLabel}
                </text>
              </g>
            );
          })}

          {/* Polyline: CTR (Purple) */}
          <polyline
            fill="none"
            stroke="#a855f7"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={ctrPoints}
          />

          {/* Polyline: Conversion Rate (Emerald) */}
          <polyline
            fill="none"
            stroke="#10b981"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={convPoints}
          />

          {/* Markers */}
          {dates.map((d, idx) => {
            const cx = paddingLeft + idx * slotWidth + slotWidth / 2;
            const ctr = safeCtrSeries[idx] || 0;
            const conv = safeConversionSeries[idx] || 0;
            const cyCtr = paddingTop + plotHeight - (ctr / maxRate) * plotHeight;
            const cyConv = paddingTop + plotHeight - (conv / maxRate) * plotHeight;

            const isKeyDate = idx === 0 || idx === Math.floor(n / 2) || idx === n - 1 || idx % Math.ceil(n / 6) === 0;

            return (
              <g key={idx}>
                {ctr > 0 && (
                  <circle cx={cx} cy={cyCtr} r="2.5" fill="#c084fc">
                    <title>{`${d}: CTR ${(ctr * 100).toFixed(2)}%`}</title>
                  </circle>
                )}
                {conv > 0 && (
                  <circle cx={cx} cy={cyConv} r="2.5" fill="#34d399">
                    <title>{`${d}: Conversion Rate ${(conv * 100).toFixed(2)}%`}</title>
                  </circle>
                )}
                {isKeyDate && (
                  <text
                    x={cx}
                    y={chartHeight - 10}
                    textAnchor="middle"
                    fill="#64748b"
                    className="text-[9px] font-mono"
                  >
                    {d.slice(5)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

/**
 * EditTabPerformance Component
 */
export function EditTabPerformance({
  item,
  form,
  analytics,
  loadingAnalytics,
  analyticsError,
  analyticsRange,
  setAnalyticsRange,
  onFetchAnalytics
}) {
  const [showCharts, setShowCharts] = React.useState(false);
  const [chartView, setChartView] = React.useState('traffic');
  const isLinked = Boolean(form.ebay_listing_id);

  if (!isLinked) {
    return (
      <div className="p-8 rounded-2xl bg-slate-900/60 border border-slate-800 text-center space-y-4">
        <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-400 mx-auto flex items-center justify-center">
          <AlertTriangle className="w-6 h-6" />
        </div>
        <div className="space-y-1">
          <h4 className="text-sm font-bold text-white">Item Not Connected to eBay</h4>
          <p data-testid="traffic-owner-header" className="text-xs text-slate-300 max-w-md mx-auto">
            {TRAFFIC_OWNER_HEADER_LINE}
          </p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Connect this inventory piece to an active eBay listing in the <strong className="text-amber-300 font-semibold">Listing</strong> tab to see views, search appearances, and click rate.
          </p>
        </div>
      </div>
    );
  }

  const needsReauth = analytics?.needsReauth === true;
  const permissionMissing = needsReauth || analytics?.capability_flags?.traffic === false;
  const quotaStatus = getPlainQuotaStatus(analytics?.quota);
  const freshnessStatus = getTrafficFreshnessStatus(analytics);
  const isQuotaLimited = Boolean(analytics?.quota_limited || quotaStatus?.isExhausted);
  const showDegradedBanner = Boolean(
    !permissionMissing && !isQuotaLimited && analytics && (analytics.degraded || freshnessStatus.isStale)
  );
  const sanitizedError = sanitizeTrafficUiText(analyticsError);
  const rawWatchers = analytics?.watchers ?? item?.watch_count ?? form?.watch_count;
  const hasWatchers = rawWatchers !== undefined && rawWatchers !== null && Number.isFinite(Number(rawWatchers));

  return (
    <div className="space-y-3">
      {/* 1. Compact Header Toolbar & Range Filter */}
      <div className="p-3 rounded-xl bg-slate-900/90 border border-slate-800 space-y-2">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-3 flex-wrap">
            <div className="flex items-center gap-1.5">
              <BarChart2 className="w-4 h-4 text-amber-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Listing Traffic &amp; Performance
              </span>
              <InfoTooltip
                title="Listing Traffic Updates"
                position="bottom"
                align="left"
              >
                Shows search appearances, shopper views, click rate, and purchase rate from eBay. {TRAFFIC_DELAY_NOTE}
              </InfoTooltip>
            </div>

            {/* Plain-English Daily Quota Status Badge */}
            {quotaStatus && (
              <span
                data-testid="traffic-quota-status"
                className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-0.5 rounded-lg border shadow-sm ${
                  quotaStatus.isExhausted || quotaStatus.isCritical
                    ? 'bg-rose-500/10 text-rose-300 border-rose-500/30'
                    : quotaStatus.isLow
                      ? 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                      : 'bg-slate-800/80 text-emerald-300 border-slate-700/80'
                }`}
              >
                <Zap className={`w-3 h-3 ${quotaStatus.isExhausted || quotaStatus.isCritical ? 'text-rose-400 animate-pulse' : 'text-amber-400'}`} />
                <span>{quotaStatus.label}</span>
                <InfoTooltip
                  title="Daily Refresh Limit"
                  position="bottom"
                  align="center"
                >
                  eBay limits how often listing traffic can be refreshed each day. {quotaStatus.resetNote} Saved traffic numbers stay visible between refreshes.
                </InfoTooltip>
              </span>
            )}

            {/* Watchers pill only when watcher data is already present */}
            {hasWatchers && (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-lg bg-slate-800/80 text-slate-200 border border-slate-700/80">
                <span>Watchers: <strong className="text-white">{Number(rawWatchers).toLocaleString()}</strong></span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Time Range Selector */}
            <div className="flex items-center gap-1.5">
              <div className="flex items-center bg-slate-950 p-1 rounded-lg border border-slate-800 text-xs">
                {[30, 60, 90].map(r => (
                  <button
                    key={r}
                    type="button"
                    disabled={loadingAnalytics}
                    onClick={() => {
                      setAnalyticsRange(r);
                      onFetchAnalytics(r, false);
                    }}
                    className={`px-2.5 py-1 rounded font-bold transition-all inline-flex items-center gap-1 ${
                      analyticsRange === r
                        ? 'bg-amber-500 text-slate-950 shadow-sm'
                        : 'text-slate-400 hover:text-white disabled:opacity-50'
                    }`}
                  >
                    {loadingAnalytics && analyticsRange === r && (
                      <Loader2 className="w-3 h-3 animate-spin text-slate-950 flex-shrink-0" />
                    )}
                    <span>{r} Days</span>
                  </button>
                ))}
              </div>
              <InfoTooltip
                title="Date Window"
                position="bottom"
                align="right"
              >
                Totals for the last 30, 60, or 90 days. {TRAFFIC_DELAY_NOTE}
              </InfoTooltip>
            </div>

            {/* Refresh Button */}
            <button
              type="button"
              disabled={loadingAnalytics}
              onClick={() => onFetchAnalytics(analyticsRange, true)}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold text-amber-300 hover:text-white bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 transition-all flex items-center gap-1.5 disabled:opacity-50"
              title="Refresh traffic numbers from eBay"
            >
              {loadingAnalytics ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              <span>{loadingAnalytics ? 'Updating...' : 'Refresh Traffic'}</span>
            </button>
          </div>
        </div>

        {/* Plain-English Owner Header Line + Freshness & Delay Notes */}
        <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <p data-testid="traffic-owner-header" className="text-slate-300">
            {TRAFFIC_OWNER_HEADER_LINE}
          </p>
          <div className="flex flex-wrap items-center gap-2 text-slate-400">
            <span data-testid="traffic-freshness-status" className="inline-flex items-center gap-1">
              <Calendar className="w-3 h-3 text-slate-500 flex-shrink-0" />
              <span>
                Last checked:{' '}
                <strong className={freshnessStatus.state === 'fresh' ? 'text-emerald-300 font-semibold' : 'text-amber-300 font-semibold'}>
                  {freshnessStatus.label}
                </strong>
              </span>
            </span>
            <span className="text-slate-700">|</span>
            <span data-testid="traffic-delay-note" className="text-slate-400">
              {TRAFFIC_DELAY_NOTE}
            </span>
          </div>
        </div>
      </div>

      {/* 2. Permission Missing Non-Blocking Banner */}
      {permissionMissing && (
        <div
          data-testid="traffic-permission-banner"
          className="p-4 rounded-xl bg-purple-950/40 border border-purple-500/40 flex items-start gap-3"
        >
          <ShieldAlert className="w-5 h-5 text-purple-400 flex-shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h5 className="text-xs font-bold text-purple-300">Listing Traffic Access Needed</h5>
            <p className="text-xs text-slate-300">
              Update your eBay permissions in <strong className="text-white">Settings &gt; Integrations</strong> to pull views, search appearances, and click rate. Any saved traffic numbers stay visible below.
            </p>
            <a
              href="/outpost/settings"
              className="inline-flex items-center gap-1 text-xs text-purple-400 hover:text-purple-300 font-bold underline pt-1"
            >
              Go to Settings &gt; Integrations <ArrowUpRight className="w-3 h-3" />
            </a>
          </div>
        </div>
      )}

      {/* 2b. Completed Sale Telemetry Banner */}
      {(form.status === 'Sold' || item?.status === 'Sold') && analytics && (
        <div className="p-3.5 rounded-xl bg-emerald-950/30 border border-emerald-500/30 flex items-center justify-between flex-wrap gap-2 text-xs">
          <div className="flex items-center gap-2 text-emerald-300">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
            <span className="font-bold flex items-center gap-1">
              <span>Completed Sale Traffic</span>
              <InfoTooltip
                title="Completed Listing Traffic"
                position="bottom"
                align="left"
              >
                Because this item has sold, these numbers show its final search appearances, views, and purchase rate from when it was live on eBay.
              </InfoTooltip>
            </span>
            <span className="text-slate-300 font-normal">
              Saved lifetime traffic ({analytics.total_impressions || 0} search appearances, {analytics.total_page_views || 0} views, {analytics.units_sold || 1} confirmed order).
            </span>
          </div>
          <span className="text-[11px] font-mono font-bold text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
            {((analytics.sales_conversion_rate || 0)).toFixed(2)}% Purchase Rate
          </span>
        </div>
      )}

      {/* 2c. Daily Limit Reached Non-Blocking Banner */}
      {analytics && isQuotaLimited && (
        <div
          data-testid="traffic-quota-banner"
          className="p-3.5 rounded-xl bg-amber-950/40 border border-amber-500/40 flex items-start gap-3"
        >
          <Info className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="text-xs space-y-1">
            <span className="font-bold text-amber-300">Daily limit reached, resets soon</span>
            <p className="text-slate-300">
              {quotaStatus?.resetNote ? `${quotaStatus.resetNote} ` : ''}Saved traffic numbers stay available below while you wait.
            </p>
          </div>
        </div>
      )}

      {/* 2d. Stale / Degraded Non-Blocking Banner */}
      {showDegradedBanner && (
        <div
          data-testid="traffic-degraded-banner"
          className="p-3.5 rounded-xl bg-amber-950/30 border border-amber-500/30 flex items-start gap-2.5"
        >
          <Info className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="text-xs space-y-1">
            <span className="font-bold text-amber-300">
              {freshnessStatus.isStale ? 'Showing Saved Traffic Numbers (Stale)' : 'Traffic Refresh Temporarily Unavailable'}
            </span>
            <p className="text-slate-300">
              {sanitizeTrafficUiText(analytics?.degraded_message) || `Showing saved traffic numbers from earlier. ${TRAFFIC_DELAY_NOTE}`}
            </p>
          </div>
        </div>
      )}

      {/* Partial / Missing Traffic Data Banner (Active listings only, not shown if quota notice active) */}
      {!(form.status === 'Sold' || item?.status === 'Sold') && analytics && !isQuotaLimited && analytics.data_complete === false && (analytics.missing_dates || []).length > 0 && (
        <div className="p-3.5 rounded-xl bg-amber-950/30 border border-amber-500/30 flex items-start gap-2.5">
          <Info className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="text-xs space-y-1">
            <span className="font-bold text-amber-300">Partial Traffic Data</span>
            <p className="text-slate-300">
              eBay reported no activity for {analytics.missing_dates.length} date{analytics.missing_dates.length === 1 ? '' : 's'} in this range ({analytics.missing_dates.slice(0, 3).join(', ')}{analytics.missing_dates.length > 3 ? '...' : ''}). Missing dates are left blank without guessing.
            </p>
          </div>
        </div>
      )}

      {/* 3. Non-Blocking Error Banner */}
      {analyticsError && !permissionMissing && (
        <div className="p-4 rounded-xl bg-amber-950/35 border border-amber-500/35 space-y-3">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 text-xs text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0" />
              <span className="font-semibold">{sanitizedError || 'Traffic numbers could not be updated right now.'}</span>
            </div>
            <button
              type="button"
              disabled={loadingAnalytics}
              onClick={() => onFetchAnalytics(analyticsRange, true)}
              className="px-2.5 py-1 rounded bg-amber-900/50 hover:bg-amber-800/70 border border-amber-500/40 text-xs text-amber-100 font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Try Again</span>
            </button>
          </div>
          {(sanitizedError.toLowerCase().includes('unauthorized') || sanitizedError.toLowerCase().includes('token')) && (
            <div className="text-xs text-slate-300 pt-1 space-y-1.5 border-t border-amber-500/20">
              <p>Your Outpost login session has expired. Please sign in again to refresh your traffic numbers.</p>
              <a
                href="/outpost/login"
                className="inline-flex items-center gap-1 text-xs font-bold text-amber-400 hover:text-amber-300 underline"
              >
                Log In to Outpost
              </a>
            </div>
          )}
        </div>
      )}

      {/* 4. Loading Spinner */}
      {loadingAnalytics && !analytics && (
        <div className="py-16 text-center space-y-3">
          <Loader2 className="w-8 h-8 animate-spin text-amber-400 mx-auto" />
          <p className="text-xs text-slate-400 font-medium">Loading listing traffic numbers from eBay...</p>
        </div>
      )}

      {/* 4b. Non-Blocking Empty / Unavailable State */}
      {!analytics && !loadingAnalytics && !permissionMissing && (
        <div
          data-testid="traffic-empty-banner"
          className="p-8 rounded-2xl bg-slate-900/60 border border-slate-800 text-center space-y-4"
        >
          <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-400 mx-auto flex items-center justify-center">
            <AlertTriangle className="w-6 h-6" />
          </div>
          <div className="space-y-1.5">
            <h4 className="text-sm font-bold text-white">Traffic Numbers Temporarily Unavailable</h4>
            <p className="text-xs text-slate-400 max-w-md mx-auto">
              {sanitizedError.toLowerCase().includes('limit')
                ? 'Daily limit reached, resets soon. Try again after the daily reset.'
                : 'No traffic numbers are ready for this listing yet. Try again shortly to check eBay.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onFetchAnalytics(analyticsRange, true)}
            className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs inline-flex items-center gap-2 shadow-lg transition-all"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Check Again</span>
          </button>
        </div>
      )}

      {/* 5. Analytics KPI Cards Grid */}
      {analytics && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            {/* Search Appearances Card */}
            <div className="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-semibold uppercase tracking-wider text-[10px] flex items-center gap-0.5">
                  <span>Search Appearances</span>
                  <InfoTooltip
                    title="Total Search Appearances"
                    position="bottom"
                    align="left"
                    benchmark="More appearances mean stronger search visibility. Clear titles and item details help buyers find your listing."
                  >
                    How many times your listing appeared to shoppers across eBay search results, category browse pages, and related item sections.
                  </InfoTooltip>
                </span>
                <span className="text-amber-400 font-mono text-[10px] flex items-center gap-0.5">
                  <span>Search &amp; Browse</span>
                  <InfoTooltip
                    title="Search vs. Browse Appearances"
                    position="bottom"
                    align="left"
                  >
                    Search: Natural search result slots. Browse / Ad: Category browse pages, related item sections, and promoted placements.
                  </InfoTooltip>
                </span>
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-xl font-black text-white font-mono">
                  {(analytics.total_impressions || 0).toLocaleString()}
                </span>
                <div className="flex items-center gap-1.5 text-[10px]">
                  <span className="text-amber-400 font-bold font-mono">
                    {(analytics.promoted_impressions || 0).toLocaleString()} <span className="text-slate-500 font-normal">Browse/Ad</span>
                  </span>
                  <span className="text-slate-600">|</span>
                  <span className="text-slate-400 font-mono">
                    {(analytics.organic_impressions || 0).toLocaleString()} <span className="text-slate-500 font-normal">Search</span>
                  </span>
                </div>
              </div>
              <MiniSparkline data={analytics.impressions} color="#f59e0b" />
            </div>

            {/* Total Views Card */}
            <div className="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-semibold uppercase tracking-wider text-[10px] flex items-center gap-0.5">
                  <span>Views</span>
                  <InfoTooltip
                    title="Shopper Views"
                    position="bottom"
                    align="center"
                    formula="Total listing visits"
                    benchmark="More views relative to search appearances show that your main photo, title, and price attract clicks."
                  >
                    How many times shoppers opened your listing page to inspect photos, description, shipping, and details.
                  </InfoTooltip>
                </span>
                <Eye className="w-3.5 h-3.5 text-sky-400" />
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-xl font-black text-sky-400 font-mono">
                  {(analytics.total_page_views || 0).toLocaleString()}
                </span>
                <span className="text-[10px] text-slate-500 flex items-center gap-0.5">
                  <span>{analytics.range_days || analyticsRange || 30}d Total</span>
                  <InfoTooltip
                    title="Period Views"
                    position="bottom"
                    align="center"
                  >
                    Total shopper visits recorded during the selected {analytics.range_days || analyticsRange || 30}-day window.
                  </InfoTooltip>
                </span>
              </div>
              <MiniSparkline data={analytics.page_views} color="#38bdf8" />
            </div>

            {/* Click Rate Card */}
            <div className="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-semibold uppercase tracking-wider text-[10px] flex items-center gap-0.5">
                  <span>Click Rate</span>
                  <InfoTooltip
                    title="Click Rate"
                    position="bottom"
                    align="center"
                    formula="(Views / Search Appearances) x 100"
                    benchmark="1.5% to 3.5% is typical on eBay. Higher rates mean your main photo and price stand out."
                  >
                    The share of search appearances that turned into shopper clicks on your listing.
                  </InfoTooltip>
                </span>
                <TrendingUp className="w-3.5 h-3.5 text-purple-400" />
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-xl font-black text-purple-300 font-mono">
                  {(analytics.click_through_rate || 0).toFixed(2)}%
                </span>
                <span className="text-[10px] text-slate-500 flex items-center gap-0.5">
                  <span>Views / Appearances</span>
                </span>
              </div>
              <MiniSparkline data={(analytics.ctr_series || []).map(v => (v > 1.0 ? v : v * 100))} color="#a855f7" />
            </div>

            {/* Purchase Rate Card */}
            <div className="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-semibold uppercase tracking-wider text-[10px] flex items-center gap-0.5">
                  <span>Purchase Rate</span>
                  <InfoTooltip
                    title="Purchase Rate"
                    position="bottom"
                    align="right"
                    formula="(Confirmed Orders / Views) x 100"
                    benchmark="1.0% to 3.0% is typical on eBay. For 1-of-1 items, one sale equals 100% divided by total views."
                  >
                    The share of shoppers who opened this listing and completed a purchase.
                  </InfoTooltip>
                </span>
                <DollarSign className="w-3.5 h-3.5 text-emerald-400" />
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-xl font-black text-emerald-400 font-mono">
                  {(analytics.sales_conversion_rate || 0).toFixed(2)}%
                </span>
                <span className="text-[10px] text-slate-500 flex items-center gap-0.5">
                  <span>{analytics.units_sold ? `${analytics.units_sold} Order${analytics.units_sold === 1 ? '' : 's'} / Views` : 'Orders / Views'}</span>
                  <InfoTooltip
                    title="Confirmed Orders"
                    position="bottom"
                    align="right"
                  >
                    Matched to confirmed eBay sales so completed orders are counted accurately.
                  </InfoTooltip>
                </span>
              </div>
              <MiniSparkline data={(analytics.conversion_series || []).map(v => (v > 1.0 ? v : v * 100))} color="#10b981" />
            </div>
          </div>

          {/* 6. Chart 1: Search Appearances & Views Time Series */}
          {(() => {
            const rawStart = analytics.listing_start_date || form?.date_listed || item?.date_listed || item?.created_at || '';
            const startMatch = String(rawStart).trim().match(/^(\d{4}-\d{2}-\d{2})/);
            const listingStartIso = startMatch ? startMatch[1] : null;
            const rawDates = Array.isArray(analytics.dates) ? analytics.dates : [];
            const clip = (arr) => (Array.isArray(arr) ? arr : []).map((v, idx) => (listingStartIso && rawDates[idx] && rawDates[idx] < listingStartIso ? 0 : v));
            const safeImpressions = clip(analytics.impressions);
            const safePromoted = clip(analytics.promoted_impressions_series);
            const safePageViews = clip(analytics.page_views);
            const safeCtr = clip(analytics.ctr_series);
            const safeConv = clip(analytics.conversion_series);
            const hasAnyTraffic = (analytics.total_impressions || 0) > 0 || (analytics.total_page_views || 0) > 0;
            const showEmptyState = analytics.pre_listing_only || !hasAnyTraffic;

            return (
              <div className="rounded-xl bg-slate-900/90 border border-slate-800 overflow-hidden">
                <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    aria-expanded={showCharts}
                    onClick={() => setShowCharts(v => !v)}
                    className="text-xs font-bold text-slate-200 hover:text-amber-300 flex items-center gap-1.5 cursor-pointer"
                  >
                    <BarChart2 className="w-3.5 h-3.5 text-amber-400" />
                    <span>{showCharts ? 'Hide Daily Traffic Charts' : 'Show Daily Traffic Charts'}</span>
                    <span className="text-[10px] text-slate-500 font-normal">({analytics.range_days || analyticsRange || 30}d)</span>
                  </button>
                  {showCharts && !showEmptyState && (
                    <div className="flex items-center bg-slate-950 p-0.5 rounded-lg border border-slate-800 text-[10.5px]">
                      <button
                        type="button"
                        onClick={() => setChartView('traffic')}
                        className={`px-2 py-0.5 rounded font-semibold cursor-pointer ${chartView === 'traffic' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-white'}`}
                      >
                        Appearances &amp; Views
                      </button>
                      <button
                        type="button"
                        onClick={() => setChartView('rates')}
                        className={`px-2 py-0.5 rounded font-semibold cursor-pointer ${chartView === 'rates' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-white'}`}
                      >
                        Click &amp; Purchase Rates
                      </button>
                    </div>
                  )}
                </div>

                {showCharts && (
                <div className="p-3 pt-2 border-t border-slate-800 space-y-2.5">
                {chartView === 'traffic' ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="space-y-0.5">
                      <h5 className="text-xs font-bold text-white flex items-center gap-2 flex-wrap">
                        <span>Search Appearances &amp; Views</span>
                        {analytics.daily_is_estimated && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                            Estimated Daily Split
                          </span>
                        )}
                        <InfoTooltip
                          title="Search Appearances vs. Views"
                          position="bottom"
                          align="left"
                        >
                          Bars show promoted (amber) and organic (slate) search appearances. The blue line tracks shopper views on the right axis. Dates before listing start stay at zero.
                        </InfoTooltip>
                        <span className="text-[10px] text-slate-500 font-normal">({analytics.period_start} to {analytics.period_end} | {analytics.range_days || analyticsRange || 30} Days)</span>
                      </h5>
                    </div>

                    {/* Legend */}
                    <div className="flex items-center gap-4 text-[11px] font-semibold">
                      <div className="flex items-center gap-1.5">
                        <span className="w-2.5 h-2.5 rounded-sm bg-amber-500" />
                        <span className="text-slate-300">Promoted</span>
                        <InfoTooltip title="Promoted Appearances" position="bottom" align="center">
                          Appearances from promoted ad placements on eBay.
                        </InfoTooltip>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="w-2.5 h-2.5 rounded-sm bg-slate-600" />
                        <span className="text-slate-300">Organic</span>
                        <InfoTooltip title="Organic Appearances" position="bottom" align="center">
                          Natural search and browse appearances without ad fees.
                        </InfoTooltip>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="w-2.5 h-0.5 bg-sky-400" />
                        <span className="text-sky-400">Views (Right Axis)</span>
                        <InfoTooltip title="Shopper Views" position="bottom" align="right">
                          Shopper visits to this listing page, shown on the right vertical axis.
                        </InfoTooltip>
                      </div>
                    </div>
                  </div>

                  {analytics.daily_is_estimated && (
                    <div className="px-3 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-200 flex items-start gap-2">
                      <Info className="w-3.5 h-3.5 text-amber-400 flex-shrink-0 mt-0.5" />
                      <span>
                        <strong>Estimated daily split:</strong> eBay provides period totals for listings, so bars spread those totals across active days{listingStartIso ? ` since ${listingStartIso}` : ''}. Pre-listing dates stay at zero.
                      </span>
                    </div>
                  )}

                  {showEmptyState ? (
                    <div className="h-36 rounded-xl bg-slate-950/60 border border-slate-800 flex flex-col items-center justify-center text-center px-4 gap-1.5">
                      <BarChart2 className="w-6 h-6 text-slate-600" />
                      <p className="text-xs font-semibold text-slate-300">No listing traffic recorded yet for this window</p>
                      <p className="text-[11px] text-slate-500 max-w-md">
                        {analytics.pre_listing_only
                          ? `This item was listed on ${listingStartIso}. ${TRAFFIC_DELAY_NOTE} Numbers will appear after the first full day.`
                          : 'Zero search appearances and zero views were reported by eBay for this window.'}
                      </p>
                    </div>
                  ) : (
                    <ImpressionsAndViewsChart
                      dates={rawDates}
                      impressions={safeImpressions}
                      promotedSeries={safePromoted}
                      pageViews={safePageViews}
                    />
                  )}
                </div>
                ) : (
                  !showEmptyState && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <h5 className="text-xs font-bold text-white flex items-center gap-2">
                        <span>Click Rate &amp; Purchase Rate</span>
                        <InfoTooltip
                          title="Click and Purchase Trends"
                          position="bottom"
                          align="left"
                          benchmark="Spikes in purchase rate mark the dates when buyer orders completed."
                        >
                          Compares click interest (purple) against completed purchases (emerald) over time.
                        </InfoTooltip>
                      </h5>

                      <div className="flex items-center gap-4 text-[11px] font-semibold">
                        <div className="flex items-center gap-1.5">
                          <span className="w-2.5 h-0.5 bg-purple-400" />
                          <span className="text-purple-400">Click Rate (%)</span>
                          <InfoTooltip title="Daily Click Rate" position="bottom" align="center">
                            Estimated daily share of appearances that turned into visits.
                          </InfoTooltip>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="w-2.5 h-0.5 bg-emerald-400" />
                          <span className="text-emerald-400">Purchase Rate (%)</span>
                          <InfoTooltip title="Daily Purchase Rate" position="bottom" align="right">
                            Estimated daily share of visitors who bought the item.
                          </InfoTooltip>
                        </div>
                      </div>
                    </div>

                    <ConversionAndCtrChart
                      dates={rawDates}
                      ctrSeries={safeCtr}
                      conversionSeries={safeConv}
                    />
                  </div>
                  )
                )}
                </div>
                )}
              </div>
            );
          })()}

          {/* 8. Summary Callout & External Hub Link */}
          <div className="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 flex items-center justify-between flex-wrap gap-3 text-xs">
            <div className="flex items-center gap-2 text-slate-400 flex-wrap">
              <Sparkles className="w-4 h-4 text-amber-400 flex-shrink-0" />
              <span>
                {analytics.cached ? (
                  <>Saved snapshot (checked {formatEasternTime(analytics.fetched_at)}).</>
                ) : (
                  <>Updated traffic numbers loaded from eBay.</>
                )}
                {' '}
                {analytics.click_through_rate >= 5.0 ? (
                  <strong className="text-emerald-300 font-semibold">Strong click rate shows good shopper interest.</strong>
                ) : (
                  <span className="text-slate-400">A sharper main photo and clear title can lift click rate.</span>
                )}
              </span>
              {quotaStatus && (
                <>
                  <span className="text-slate-600">|</span>
                  <span className="text-slate-300">
                    <strong className={quotaStatus.isExhausted || quotaStatus.isCritical ? 'text-rose-300 font-semibold' : 'text-emerald-400 font-semibold'}>{quotaStatus.label}</strong> ({quotaStatus.resetNote})
                  </span>
                </>
              )}
            </div>

            <a
              href={`https://www.ebay.com/sh/performance/traffic?listing_id=${form.ebay_listing_id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[11px] text-amber-400 hover:text-amber-300 font-bold underline"
            >
              <span>Open in eBay</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </>
      )}
    </div>
  );
}
