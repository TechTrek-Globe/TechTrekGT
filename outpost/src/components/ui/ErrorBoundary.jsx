import React from 'react';
import { AlertCircle, RefreshCw, LogOut } from 'lucide-react';

function createCorrelationId(prefix = 'err') {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${ts}-${rand}`;
}

function isChunkLoadError(error) {
  const msg = String(error?.message || '');
  return (
    msg.includes('dynamically imported module') ||
    msg.includes('Failed to fetch') ||
    error?.name === 'ChunkLoadError'
  );
}

function sanitizeErrorMessage(error) {
  const raw = String(error?.message || error || 'Unknown rendering error');
  return raw.slice(0, 240);
}

async function defaultSignOut() {
  try {
    if (typeof fetch === 'function') {
      await fetch('/outpost/api/auth/logout', {
        method: 'POST',
        credentials: 'include'
      });
    }
  } catch {
    // Redirect even if network sign-out fails
  }
  if (typeof window !== 'undefined') {
    window.location.assign('/outpost');
  }
}

export class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      correlationId: null
    };
    this.handleReload = this.handleReload.bind(this);
    this.handleSignOut = this.handleSignOut.bind(this);
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      error,
      correlationId: createCorrelationId('ui')
    };
  }

  componentDidCatch(error) {
    const correlationId = this.state.correlationId || createCorrelationId('ui');
    if (!this.state.correlationId) {
      this.setState({ correlationId });
    }
    console.error({
      scope: 'outpost_ui_error_boundary',
      correlation_id: correlationId,
      error_name: String(error?.name || 'Error'),
      error_message: sanitizeErrorMessage(error)
    });

    if (isChunkLoadError(error) && typeof window !== 'undefined') {
      const lastAttempt = Number(sessionStorage.getItem('outpost_chunk_reload_attempt') || '0');
      const now = Date.now();
      if (!lastAttempt || now - lastAttempt > 10000) {
        sessionStorage.setItem('outpost_chunk_reload_attempt', String(now));
        window.location.reload();
      }
    }
  }

  handleReload() {
    this.setState({ hasError: false, error: null, correlationId: null });
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  }

  async handleSignOut() {
    if (typeof this.props.onSignOut === 'function') {
      try {
        await this.props.onSignOut();
        return;
      } catch {
        // Fall through to default redirect sign-out
      }
    }
    await defaultSignOut();
  }

  render() {
    if (this.state.hasError) {
      const chunkErr = isChunkLoadError(this.state.error);
      const refId = this.state.correlationId || 'ui-unknown';

      return (
        <div
          role="alert"
          data-testid="app-error-boundary-fallback"
          className="min-h-[320px] flex items-center justify-center p-6 bg-slate-950 text-slate-200"
        >
          <div className="w-full max-w-md glass-card rounded-2xl p-6 border border-red-500/30 space-y-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-red-400 flex-shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-base font-bold text-white">
                  {chunkErr ? 'New Outpost version available' : 'Something went wrong loading Outpost'}
                </h2>
                <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                  {chunkErr
                    ? 'A newer version of Outpost was deployed while this tab was open. Reload to continue.'
                    : 'Your inventory and sales data are safe. Reload the page or sign out and sign back in.'}
                </p>
              </div>
            </div>

            <div className="px-3 py-2 rounded-lg bg-slate-900/90 border border-slate-800 text-[11px] font-mono text-slate-400">
              Reference ID: <span className="text-slate-200 select-all">{refId}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={this.handleReload}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reload</span>
              </button>
              <button
                type="button"
                onClick={this.handleSignOut}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign out</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export class TileErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      hasError: false,
      correlationId: null
    };
    this.handleRetry = this.handleRetry.bind(this);
  }

  static getDerivedStateFromError() {
    return {
      hasError: true,
      correlationId: createCorrelationId('tile')
    };
  }

  componentDidCatch(error) {
    const correlationId = this.state.correlationId || createCorrelationId('tile');
    if (!this.state.correlationId) {
      this.setState({ correlationId });
    }
    const tileTitle = String(this.props.title || 'This section');
    console.error({
      scope: 'outpost_tile_error_boundary',
      tile: tileTitle,
      correlation_id: correlationId,
      error_name: String(error?.name || 'Error'),
      error_message: sanitizeErrorMessage(error)
    });
  }

  handleRetry() {
    this.setState({ hasError: false, correlationId: null });
  }

  render() {
    if (this.state.hasError) {
      const tileTitle = this.props.title || 'This section';
      const refId = this.state.correlationId || 'tile-unknown';
      return (
        <div
          role="alert"
          data-testid="tile-error-boundary-fallback"
          className="glass-card rounded-xl p-3 border border-amber-500/30 bg-amber-950/20 text-slate-200 flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-amber-200">
                {tileTitle} could not be displayed right now.
              </p>
              <p className="text-[10.5px] text-slate-400 font-mono">
                Ref: {refId}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={this.handleRetry}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            <span>Retry</span>
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
