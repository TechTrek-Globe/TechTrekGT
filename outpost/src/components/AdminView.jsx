import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../utils/auctionApi';
import { formatEasternDate } from '../utils/dateFormat';
import { Users, Package, AlertTriangle, ShieldCheck, CheckCircle2, Lock, ChevronLeft, ChevronRight, Database } from 'lucide-react';

export function AdminView() {
  const { user } = useAuth();
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(50);
  const fetchRequestIdRef = useRef(0);

  // Fallback check, though App.jsx should protect the route
  const adminEmail = import.meta.env.VITE_ADMIN_EMAIL || 'jgk1865@gmail.com';
  const isAdmin = user?.role === 'admin' || Boolean(user?.is_admin) || (adminEmail && user?.email?.toLowerCase() === adminEmail.toLowerCase());

  useEffect(() => {
    let active = true;
    if (!isAdmin) {
      setError('Forbidden: Admin access only.');
      setLoading(false);
      return;
    }

    setLoading(true);
    setError('');
    const reqId = ++fetchRequestIdRef.current;

    const fetchStats = async () => {
      try {
        const data = await apiFetch(`/api/admin/stats?page=${page}&limit=${limit}`);
        if (active && reqId === fetchRequestIdRef.current) setStats(data);
      } catch (err) {
        if (active && reqId === fetchRequestIdRef.current) setError(err.message);
      } finally {
        if (active && reqId === fetchRequestIdRef.current) setLoading(false);
      }
    };

    fetchStats();
    return () => {
      active = false;
    };
  }, [isAdmin, page, limit]);

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center min-h-[50vh]">
        <div className="animate-pulse flex flex-col items-center gap-3">
          <div className="w-10 h-10 border-4 border-amber-500 border-t-transparent rounded-full animate-spin"></div>
          <p className="text-slate-400 text-sm font-medium">Loading System Stats...</p>
        </div>
      </div>
    );
  }

  if (error || !isAdmin) {
    return (
      <div className="flex-1 p-6">
        <div className="max-w-2xl mx-auto bg-red-500/10 border border-red-500/20 rounded-2xl p-6 flex flex-col items-center justify-center text-center">
          <AlertTriangle className="w-12 h-12 text-red-400 mb-3" />
          <h2 className="text-xl font-bold text-red-300 mb-2">Access Denied</h2>
          <p className="text-slate-400 text-sm">{error || 'You do not have permission to view this page.'}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <header className="mb-6">
        <div className="flex items-center gap-3 mb-1">
          <div className="p-2 bg-amber-500/20 rounded-xl border border-amber-500/30">
            <ShieldCheck className="w-6 h-6 text-amber-400" />
          </div>
          <h1 className="text-2xl font-black text-slate-100 tracking-tight">Admin Dashboard</h1>
        </div>
        <p className="text-sm text-slate-400 font-medium ml-12">
          System-wide user and inventory overview
        </p>
      </header>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-6 flex-shrink-0">
        <div className="bg-slate-900/60 border border-slate-800/60 rounded-2xl p-5 flex flex-col justify-between">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-blue-500/20 rounded-lg">
              <Users className="w-5 h-5 text-blue-400" />
            </div>
            <h3 className="text-sm font-semibold text-slate-300">Total Users</h3>
          </div>
          <p className="text-3xl font-black text-slate-100 mt-2">{stats.total_users || 0}</p>
        </div>
        
        <div className="bg-slate-900/60 border border-slate-800/60 rounded-2xl p-5 flex flex-col justify-between">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-emerald-500/20 rounded-lg">
              <CheckCircle2 className="w-5 h-5 text-emerald-400" />
            </div>
            <h3 className="text-sm font-semibold text-slate-300">Active Accounts</h3>
          </div>
          <p className="text-3xl font-black text-slate-100 mt-2">{stats.active_users || 0}</p>
        </div>
        
        <div className="bg-slate-900/60 border border-slate-800/60 rounded-2xl p-5 flex flex-col justify-between">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-red-500/20 rounded-lg">
              <Lock className="w-5 h-5 text-red-400" />
            </div>
            <h3 className="text-sm font-semibold text-slate-300">Locked Accounts</h3>
          </div>
          <p className="text-3xl font-black text-slate-100 mt-2">{stats.locked_users || 0}</p>
        </div>

        <div className="bg-slate-900/60 border border-slate-800/60 rounded-2xl p-5 flex flex-col justify-between">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-amber-500/20 rounded-lg">
              <Package className="w-5 h-5 text-amber-400" />
            </div>
            <h3 className="text-sm font-semibold text-slate-300">Total Items Stored</h3>
          </div>
          <p className="text-3xl font-black text-slate-100 mt-2">{stats.total_items || 0}</p>
        </div>
      </div>

      {/* Database Health & Retention */}
      {stats?.db_health && (
        <div className="bg-slate-900/60 border border-slate-800/60 rounded-2xl p-5 mb-6 flex-shrink-0 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-cyan-500/20 rounded-lg">
                <Database className="w-5 h-5 text-cyan-400" />
              </div>
              <div>
                <h2 className="text-base font-bold text-slate-100">Database Health &amp; Retention</h2>
                <p className="text-xs text-slate-400">
                  outpost-db storage headroom and table growth telemetry
                </p>
              </div>
            </div>
            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold border self-start sm:self-auto ${
              stats.db_health.status === 'critical'
                ? 'bg-red-500/15 text-red-300 border-red-500/35'
                : stats.db_health.status === 'warning'
                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                  : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
            }`}>
              {stats.db_health.status === 'ok' ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
              {String(stats.db_health.status || 'unknown').toUpperCase()}
              {stats.db_health.usage_pct != null ? ` (${stats.db_health.usage_pct}%)` : ''}
            </span>
          </div>

          {stats.db_health.warning_message && (
            <div className={`p-3 rounded-xl border text-xs flex items-start gap-2 ${
              stats.db_health.status === 'critical'
                ? 'bg-red-500/10 border-red-500/30 text-red-200'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-200'
            }`}>
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <span>{stats.db_health.warning_message}</span>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300 font-mono">
              <span>
                Used: <strong className="text-white">{stats.db_health.database_size_mb != null ? `${stats.db_health.database_size_mb} MB` : 'N/A'}</strong> / {stats.db_health.limit_mb} MB
              </span>
              <span>
                Headroom: <strong className="text-white">{stats.db_health.headroom_mb != null ? `${stats.db_health.headroom_mb} MB` : 'N/A'}</strong>
              </span>
            </div>
            <div className="h-2.5 rounded-full bg-slate-800 overflow-hidden">
              <div
                className={`h-full transition-all ${
                  stats.db_health.status === 'critical'
                    ? 'bg-red-500'
                    : stats.db_health.status === 'warning'
                      ? 'bg-amber-500'
                      : 'bg-emerald-500'
                }`}
                style={{ width: `${Math.min(100, Math.max(0, Number(stats.db_health.usage_pct || 0)))}%` }}
              />
            </div>
            {stats.db_health.retention_policy && (
              <p className="text-[11px] text-slate-400">
                Keep policy: reconcile {stats.db_health.retention_policy.reconcile_keep_runs} runs ({stats.db_health.retention_policy.reconcile_full_diff_runs} compacted diffs, {stats.db_health.retention_policy.reconcile_max_age_days}d), account-deletion webhooks {stats.db_health.retention_policy.webhook_deletion_processed_days}d, other webhooks/history/runs {stats.db_health.retention_policy.webhook_other_days}d, closed attention {stats.db_health.retention_policy.attention_closed_days}d. Owner data, sync_audit, and snapshots are never pruned.
              </p>
            )}
          </div>

          {Array.isArray(stats.db_health.tables) && stats.db_health.tables.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-slate-800/70">
              <table className="w-full text-left text-xs whitespace-nowrap">
                <thead className="bg-slate-950/60">
                  <tr>
                    <th className="px-3 py-2 font-semibold text-slate-400 uppercase tracking-wider">Table</th>
                    <th className="px-3 py-2 font-semibold text-slate-400 uppercase tracking-wider">Policy</th>
                    <th className="px-3 py-2 font-semibold text-slate-400 uppercase tracking-wider text-right">Rows</th>
                    <th className="px-3 py-2 font-semibold text-slate-400 uppercase tracking-wider text-right">Payload MB</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/40">
                  {stats.db_health.tables.map((t) => (
                    <tr key={t.table} className="hover:bg-slate-800/30">
                      <td className="px-3 py-1.5 font-mono text-slate-200">{t.table}</td>
                      <td className="px-3 py-1.5 text-slate-400">{String(t.category || '').replace(/_/g, ' ')}</td>
                      <td className="px-3 py-1.5 font-mono text-slate-200 text-right">{t.row_count != null ? t.row_count.toLocaleString() : 'N/A'}</td>
                      <td className="px-3 py-1.5 font-mono text-slate-200 text-right">{t.payload_mb != null ? Number(t.payload_mb).toFixed(2) : 'N/A'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* User Table */}
      <div className="bg-slate-900/60 border border-slate-800/60 rounded-2xl flex-1 flex flex-col min-h-0 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/60 bg-slate-950/40">
          <h2 className="text-base font-bold text-slate-200">User Accounts List</h2>
        </div>
        <div className="overflow-x-auto overflow-y-auto flex-1">
          <table className="w-full text-left text-sm whitespace-nowrap">
            <thead className="bg-slate-900/80 sticky top-0 backdrop-blur-sm shadow-sm z-10">
              <tr>
                <th className="px-5 py-3 font-semibold text-slate-400 text-xs uppercase tracking-wider">Email</th>
                <th className="px-5 py-3 font-semibold text-slate-400 text-xs uppercase tracking-wider">Name</th>
                <th className="px-5 py-3 font-semibold text-slate-400 text-xs uppercase tracking-wider">Status</th>
                <th className="px-5 py-3 font-semibold text-slate-400 text-xs uppercase tracking-wider text-right">Items Stored</th>
                <th className="px-5 py-3 font-semibold text-slate-400 text-xs uppercase tracking-wider text-right">Joined</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/40">
              {stats.users?.map((u) => (
                <tr key={u.id} className="hover:bg-slate-800/40 transition-colors">
                  <td className="px-5 py-3 text-slate-300 font-medium">{u.email}</td>
                  <td className="px-5 py-3 text-slate-400">{u.name}</td>
                  <td className="px-5 py-3">
                    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold ${
                      u.status === 'Active' 
                        ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' 
                        : 'bg-red-500/10 text-red-400 border border-red-500/20'
                    }`}>
                      {u.status === 'Active' ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                      {u.status || 'Active'}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-slate-300 font-bold text-right">{u.item_count || 0}</td>
                  <td className="px-5 py-3 text-slate-300 text-right text-xs">
                    {formatEasternDate(u.created_at)}
                  </td>
                </tr>
              ))}
              {(!stats.users || stats.users.length === 0) && (
                <tr>
                  <td colSpan="5" className="px-5 py-8 text-center text-slate-500">No users found.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Controls */}
        {stats?.pagination && stats.pagination.pages > 1 && (
          <div className="px-5 py-3 border-t border-slate-800/60 bg-slate-950/40 flex items-center justify-between text-xs text-slate-400">
            <div>
              Showing {((stats.pagination.page - 1) * stats.pagination.limit) + 1} to{' '}
              {Math.min(stats.pagination.page * stats.pagination.limit, stats.pagination.total)} of{' '}
              {stats.pagination.total} users
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={stats.pagination.page <= 1}
                onClick={() => setPage(p => Math.max(1, p - 1))}
                className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 border border-slate-700 disabled:opacity-40 hover:bg-slate-700 transition-all flex items-center gap-1"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                Previous
              </button>
              <span className="font-mono text-slate-300 px-1">
                Page {stats.pagination.page} of {stats.pagination.pages}
              </span>
              <button
                type="button"
                disabled={stats.pagination.page >= stats.pagination.pages}
                onClick={() => setPage(p => Math.min(stats.pagination.pages, p + 1))}
                className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 border border-slate-700 disabled:opacity-40 hover:bg-slate-700 transition-all flex items-center gap-1"
              >
                Next
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
