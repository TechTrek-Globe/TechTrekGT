import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  History, RefreshCw, Loader2, Filter, AlertTriangle, ChevronDown, ChevronRight
} from 'lucide-react';
import { getGlobalSyncAudit } from '../../utils/auctionApi';
import { OPERATION_LABELS, DIRECTION_LABELS, ACTOR_LABELS } from '../../../functions/utils/syncModel.js';
import { formatEasternDateTime } from '../../utils/dateFormat';
import { groupAuditOperations } from '../../utils/auditDisplay';
import { ExpandableText } from './DiffFieldView';
import { CollapsibleSection } from '../edit/CollapsibleSection';

const PAGE_SIZE = 15;

const RESULT_BADGE = {
  applied: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
  no_changes: 'bg-slate-700/70 text-slate-100 border-slate-500',
  conflict: 'bg-amber-500/15 text-amber-200 border-amber-500/35',
  failed: 'bg-red-500/15 text-red-200 border-red-500/35',
  partial: 'bg-orange-500/15 text-orange-200 border-orange-500/35',
  pending: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
  stuck: 'bg-rose-500/20 text-rose-200 border-rose-500/50'
};

function formatShort(val) {
  if (val === null || val === undefined || val === '') return '(empty)';
  if (typeof val === 'object') {
    try { return JSON.stringify(val); } catch (_) { return String(val); }
  }
  return String(val);
}

/**
 * GlobalActivityPanel - Recent append-only activity across all items (survives deletions).
 * Collapses intent + outcome per operation_id, surfaces stuck operations (>60s),
 * displays Eastern timezone explicitly, and meets WCAG AA contrast on dark slate.
 */
export function GlobalActivityPanel() {
  const [records, setRecords] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [actor, setActor] = useState('');
  const [direction, setDirection] = useState('');
  const [expandedOps, setExpandedOps] = useState({});
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await getGlobalSyncAudit({ actor, direction, limit: 100 });
      setRecords(Array.isArray(res.records) ? res.records : []);
      setTotal(Number(res.total || 0));
    } catch (e) {
      setError(e?.message || 'Failed to load recent activity.');
    } finally {
      setLoading(false);
    }
  }, [actor, direction]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [actor, direction]);

  const operations = useMemo(() => groupAuditOperations(records), [records]);
  const visibleOperations = useMemo(() => operations.slice(0, visibleCount), [operations, visibleCount]);
  const remainingOps = Math.max(0, operations.length - visibleOperations.length);
  const latestAt = operations[0]?.display_at || records[0]?.created_at || null;
  const summaryText = `${total || records.length} entries${latestAt ? `, latest ${formatEasternDateTime(latestAt)}` : ''}`;

  const toggleExpand = (opId) => {
    setExpandedOps(prev => ({ ...prev, [opId]: !prev[opId] }));
  };

  return (
    <CollapsibleSection
      testId="settings-activity-log"
      title="Activity Log"
      icon={History}
      defaultOpen={false}
      summary={summaryText}
      className="bg-slate-900 border-slate-700"
      bodyClassName="space-y-3 text-xs"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div className="text-slate-200 font-semibold text-xs">
          Recent Activity Log ({operations.length} ops / {total} records)
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Filter className="w-3.5 h-3.5 text-slate-300 hidden sm:block" />
          <select value={actor} onChange={e => setActor(e.target.value)} aria-label="Filter activity by actor" className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-100">
            <option value="">All actors</option>
            <option value="jon_ui">Jon (UI)</option>
            <option value="muse_api">Muse API</option>
            <option value="system_job">System Job</option>
            <option value="ebay_webhook">eBay Webhook</option>
          </select>
          <select value={direction} onChange={e => setDirection(e.target.value)} aria-label="Filter activity by direction" className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-100">
            <option value="">All directions</option>
            <option value="ebay_to_outpost">eBay -&gt; Outpost</option>
            <option value="outpost_to_ebay">Outpost -&gt; eBay</option>
            <option value="read_only">Read-only compare</option>
            <option value="local_only">Outpost only</option>
          </select>
          <button type="button" onClick={load} disabled={loading} className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-600 cursor-pointer" aria-label="Refresh activity log">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="p-2 rounded-lg bg-red-500/15 border border-red-500/30 text-red-100 flex items-center gap-2">
          <AlertTriangle className="w-3.5 h-3.5 text-red-300" /> {error}
        </div>
      )}

      {loading ? (
        <div className="py-6 flex items-center justify-center gap-2 text-slate-200">
          <Loader2 className="w-4 h-4 animate-spin text-amber-400" /> Loading activity...
        </div>
      ) : operations.length === 0 ? (
        <div className="py-6 text-center text-slate-200">No audit records match the current filter.</div>
      ) : (
        <div className="space-y-2 max-h-[28rem] overflow-y-auto">
          {visibleOperations.map(rec => {
            const isExpanded = Boolean(expandedOps[rec.operation_id]);
            const badgeLabel = rec.needs_attention
              ? 'Needs attention: stuck operation'
              : (rec.operation === 'pull_ebay_comps' && rec.display_result !== 'failed' && rec.display_result !== 'conflict'
                ? 'Comps fetched (preview)'
                : rec.display_result);
            return (
              <div
                key={rec.operation_id}
                className={`p-2.5 rounded-lg bg-slate-950/80 border space-y-1.5 ${
                  rec.needs_attention ? 'border-rose-500/50' : 'border-slate-800'
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-1">
                  <div className="flex items-start gap-1.5 min-w-0">
                    <button
                      type="button"
                      onClick={() => toggleExpand(rec.operation_id)}
                      aria-expanded={isExpanded}
                      aria-label={`${isExpanded ? 'Collapse' : 'Expand'} details for ${rec.operation_id}`}
                      className="mt-0.5 p-0.5 rounded text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer flex-shrink-0"
                    >
                      {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    </button>
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-bold text-white">{OPERATION_LABELS[rec.operation] || rec.operation}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-100 border border-slate-600">{DIRECTION_LABELS[rec.direction] || rec.direction}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-500/30">{ACTOR_LABELS[rec.actor] || rec.actor}</span>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded font-bold border ${RESULT_BADGE[rec.display_result] || RESULT_BADGE.no_changes}`}>{badgeLabel}</span>
                      </div>
                      <div className="text-[11px] text-slate-200 truncate">
                        {rec.title_snapshot || rec.item_id || '(store-wide)'} {rec.sku_snapshot ? `(${rec.sku_snapshot})` : ''}
                      </div>
                    </div>
                  </div>
                  <span className="text-[11px] font-mono text-slate-300 sm:text-right flex-shrink-0 pl-5 sm:pl-0">
                    {formatEasternDateTime(rec.display_at)}
                  </span>
                </div>

                {rec.needs_attention && (
                  <div className="p-1.5 rounded bg-rose-950/60 border border-rose-500/40 text-rose-100 text-[11px]">
                    Stuck operation ({rec.operation_id}): intent logged {rec.stuck_age_seconds}s ago with no outcome. Verify live eBay state.
                  </div>
                )}

                <div className="text-[10px] font-mono text-slate-300 break-all pl-5">
                  op: {rec.operation_id}{rec.ebay_listing_id ? ` | #${rec.ebay_listing_id}` : ''} | fields: {(rec.changes || []).map(c => c.field).join(', ') || 'none'}
                </div>

                {isExpanded && (
                  <div className="space-y-1.5 pt-2 border-t border-slate-800/80 pl-1 sm:pl-5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                      <div className="p-1.5 rounded bg-slate-900 border border-slate-800">
                        <span className="text-slate-300 font-semibold block">Intent time</span>
                        <span className="font-mono text-white">{rec.intent_at ? formatEasternDateTime(rec.intent_at) : 'Single-phase write'}</span>
                      </div>
                      <div className="p-1.5 rounded bg-slate-900 border border-slate-800">
                        <span className="text-slate-300 font-semibold block">Outcome time</span>
                        <span className="font-mono text-white">{rec.outcome_at ? formatEasternDateTime(rec.outcome_at) : 'Pending / missing outcome'}</span>
                      </div>
                    </div>
                    {(rec.changes || []).map((ch, idx) => (
                      <div key={idx} className="p-1.5 rounded bg-slate-900 border border-slate-800 font-mono text-[11px] break-words">
                        <span className="text-amber-300 font-semibold">{ch.field}</span>:{' '}
                        <ExpandableText text={formatShort(ch.before)} limit={100} className="text-slate-300" />
                        {' -> '}
                        <ExpandableText text={formatShort(ch.after)} limit={100} className="text-emerald-300" />
                      </div>
                    ))}
                    {rec.ebay_error && (
                      <div className="p-1.5 rounded bg-red-950/50 border border-red-500/30 text-red-100 text-[11px] font-mono break-words">
                        eBay error {rec.ebay_error.error_id || ''} (HTTP {rec.ebay_error.http_status || '?'}): {rec.ebay_error.message}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {remainingOps > 0 && (
            <button
              type="button"
              data-testid="activity-log-show-more"
              onClick={() => setVisibleCount(v => v + PAGE_SIZE)}
              className="w-full py-2 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
            >
              Show more ({remainingOps} left)
            </button>
          )}
        </div>
      )}
    </CollapsibleSection>
  );
}
