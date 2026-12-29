import React, { useState, useEffect } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { InventoryProvider } from './context/InventoryContext';
import { CommandPaletteProvider } from './context/CommandPaletteContext';
import { AuthPage } from './components/AuthPage';
import { AppLayout } from './components/AppLayout';
function lazyWithRetry(componentImport) {
  return React.lazy(async () => {
    try {
      return await componentImport();
    } catch (error) {
      const isChunkError =
        error?.message?.includes('dynamically imported module') ||
        error?.message?.includes('Failed to fetch') ||
        error?.name === 'ChunkLoadError';

      if (isChunkError && typeof window !== 'undefined') {
        const lastAttempt = Number(sessionStorage.getItem('outpost_chunk_reload_attempt') || '0');
        const now = Date.now();
        if (!lastAttempt || now - lastAttempt > 10000) {
          sessionStorage.setItem('outpost_chunk_reload_attempt', String(now));
          window.location.reload();
          return new Promise(() => {});
        }
      }
      throw error;
    }
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    const lastAttempt = Number(sessionStorage.getItem('outpost_chunk_reload_attempt') || '0');
    const now = Date.now();
    if (!lastAttempt || now - lastAttempt > 10000) {
      sessionStorage.setItem('outpost_chunk_reload_attempt', String(now));
      window.location.reload();
    }
  });
}

import { getApiUrl } from './utils/api';
import { apiFetch } from './utils/auctionApi';

const DashboardView = lazyWithRetry(() => import('./components/DashboardView').then(m => ({ default: m.DashboardView })));
const AttentionView = lazyWithRetry(() => import('./components/AttentionView').then(m => ({ default: m.AttentionView })));
const InventoryHubView = lazyWithRetry(() => import('./components/InventoryHubView').then(m => ({ default: m.InventoryHubView })));
const SalesLogView = lazyWithRetry(() => import('./components/SalesLogView').then(m => ({ default: m.SalesLogView })));
const SettingsView = lazyWithRetry(() => import('./components/SettingsView').then(m => ({ default: m.SettingsView })));
const AdminView = lazyWithRetry(() => import('./components/AdminView').then(m => ({ default: m.AdminView })));

const VIEWS = ['dashboard', 'attention', 'inventory', 'sales', 'settings', 'admin', 'reset-password', 'verify-email'];

export function getViewFromPathname(pathname) {
  const cleanPath = String(pathname || '').split('?')[0].split('#')[0];
  const path = cleanPath.toLowerCase().replace(/\/$/, '');
  for (const v of VIEWS) {
    if (path === `/outpost/${v}` || path === `/auction/${v}`) return v;
  }
  return 'dashboard';
}

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }
  componentDidCatch(error, errorInfo) {
    console.error("ErrorBoundary caught error:", error, errorInfo);
    const isChunkError =
      error?.message?.includes('dynamically imported module') ||
      error?.message?.includes('Failed to fetch') ||
      error?.name === 'ChunkLoadError';
    if (isChunkError && typeof window !== 'undefined') {
      const lastAttempt = Number(sessionStorage.getItem('outpost_chunk_reload_attempt') || '0');
      const now = Date.now();
      if (!lastAttempt || now - lastAttempt > 10000) {
        sessionStorage.setItem('outpost_chunk_reload_attempt', String(now));
        window.location.reload();
      }
    }
  }
  render() {
    if (this.state.hasError) {
      const isChunkError =
        this.state.error?.message?.includes('dynamically imported module') ||
        this.state.error?.message?.includes('Failed to fetch') ||
        this.state.error?.name === 'ChunkLoadError';

      return (
        <div className="p-6 max-w-xl mx-auto my-8 glass-card rounded-2xl border border-red-500/30 text-slate-200">
          <div className="flex items-center gap-3 text-red-400 font-bold text-lg mb-2">
            <span>{isChunkError ? 'New Outpost Version Available' : 'Component Rendering Error'}</span>
          </div>
          <p className="text-xs font-mono text-red-300 bg-red-950/60 p-3 rounded-lg mb-4 overflow-x-auto">
            {isChunkError
              ? 'A newer version of Outpost was deployed while this tab was open. Refreshing to load the latest components.'
              : (this.state.error?.toString() || 'Unknown error occurred')}
          </p>
          <button
            onClick={() => { this.setState({ hasError: false }); window.location.reload(); }}
            className="btn-primary py-2 px-4 text-xs font-semibold"
          >
            {isChunkError ? 'Refresh Outpost' : 'Reload Page'}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function MainContent({ pathname, navigateTo }) {
  const { user, isAuthenticated, isLoading } = useAuth();
  const [activeView, setActiveView] = useState(() => getViewFromPathname(pathname));
  const [verifyNotification, setVerifyNotification] = useState(null);

  // Inspect search params for email verification flow (T-13 / Problem C & Items 9-10)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token');
    const verified = params.get('verified');
    const normalized = (pathname || '').toLowerCase().replace(/\/$/, '');

    if (verified === 'true') {
      setVerifyNotification({ type: 'success', message: 'Your email address has been successfully verified.' });
      const cleanUrl = window.location.pathname;
      window.history.replaceState({}, '', cleanUrl);
    } else if ((normalized.includes('/verify-email') || params.get('action') === 'verify') && token) {
      // POST client-side verification to avoid leaking token in history / referrers
      apiFetch('/api/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ token })
      })
        .then((data) => {
          setVerifyNotification({ type: 'success', message: data?.message || 'Email verified successfully.' });
          window.history.replaceState({}, '', '/outpost?verified=true');
        })
        .catch((err) => {
          setVerifyNotification({ type: 'error', message: err?.message || 'Verification link is invalid or expired.' });
          window.history.replaceState({}, '', '/outpost');
        });
    }
  }, [pathname]);

  // Sync view from URL
  useEffect(() => {
    if (isLoading) return;
    const normalized = (pathname || '').toLowerCase().replace(/\/$/, '');
    if (!isAuthenticated) {
      if (
        normalized !== '/outpost' &&
        normalized !== '/auction' &&
        normalized !== '/outpost/reset-password' &&
        normalized !== '/auction/reset-password' &&
        normalized !== '/outpost/verify-email' &&
        normalized !== '/auction/verify-email'
      ) {
        window.history.replaceState({}, '', '/outpost');
        navigateTo('/outpost');
      }
      return;
    }
    if (normalized === '/outpost' || normalized === '/auction') {
      navigateTo('/outpost/dashboard');
      return;
    }
    const v = getViewFromPathname(normalized);
    
    if (v === 'admin') {
      const adminEmail = import.meta.env.VITE_ADMIN_EMAIL || 'jgk1865@gmail.com';
      const isAdmin = user?.role === 'admin' || Boolean(user?.is_admin) || (adminEmail && user?.email?.toLowerCase() === adminEmail.toLowerCase());
      if (!isAdmin) {
        setActiveView('dashboard');
        window.history.replaceState({}, '', '/outpost/dashboard');
        return;
      }
    }

    if (v === 'dashboard' && (normalized === '/outpost/pricing' || normalized === '/auction/pricing')) {
      console.info('Pricing view has been consolidated into Inventory. Redirecting...');
      setActiveView('inventory');
      window.history.replaceState({}, '', '/outpost/inventory');
      return;
    }
    if (v && v !== activeView) setActiveView(v);
  }, [pathname, isAuthenticated, isLoading]);

  // Reset reload attempt latch once the app is stably rendered
  useEffect(() => {
    if (isAuthenticated && !isLoading) {
      const timer = setTimeout(() => {
        if (typeof window !== 'undefined') {
          sessionStorage.removeItem('outpost_chunk_reload_attempt');
        }
      }, 3000);
      return () => clearTimeout(timer);
    }
  }, [isAuthenticated, isLoading, activeView]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <div className="w-8 h-8 border-2 border-amber-500/30 border-t-amber-400 rounded-full animate-spin" />
          <p className="text-slate-500 text-xs font-mono tracking-widest uppercase">Verifying session...</p>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    const normalized = (pathname || '').toLowerCase().replace(/\/$/, '');
    const isReset = normalized === '/outpost/reset-password' || normalized === '/auction/reset-password';
    return (
      <AuthPage
        initialMode={isReset ? 'forgot' : 'signin'}
        verifyNotification={verifyNotification}
        onAuthSuccess={() => navigateTo('/outpost/dashboard')}
      />
    );
  }

  const handleNavigate = (view) => {
    const [baseView] = String(view || '').split('?');
    setActiveView(baseView);
    navigateTo(`/outpost/${view}`);
  };

  return (
    <InventoryProvider key={user?.id}>
      <AppLayout activeView={activeView} onNavigate={handleNavigate}>
        {verifyNotification && (
          <div className={`p-3 text-xs flex items-center justify-between border-b ${
            verifyNotification.type === 'success'
              ? 'bg-emerald-950/80 border-emerald-500/30 text-emerald-300'
              : 'bg-red-950/80 border-red-500/30 text-red-300'
          }`}>
            <span>{verifyNotification.message}</span>
            <button onClick={() => setVerifyNotification(null)} className="text-slate-400 hover:text-white ml-2">✕</button>
          </div>
        )}
        {user && !user.emailVerified && (
          <div className="bg-amber-950/80 border-b border-amber-500/30 px-4 py-2 text-xs text-amber-200 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse"></span>
              <span>Your email address ({user.email}) is unverified. Check your inbox for the verification link.</span>
            </div>
          </div>
        )}
        <ErrorBoundary key={activeView}>
          <React.Suspense fallback={
            <div className="flex items-center justify-center p-12">
              <div className="w-8 h-8 border-2 border-amber-500/30 border-t-amber-400 rounded-full animate-spin" />
            </div>
          }>
            {activeView === 'dashboard' && <DashboardView onNavigate={handleNavigate} />}
            {activeView === 'attention' && <AttentionView onNavigate={handleNavigate} />}
            {activeView === 'inventory' && <InventoryHubView onNavigate={handleNavigate} />}
            {activeView === 'sales' && <SalesLogView onNavigate={handleNavigate} />}
            {activeView === 'settings' && <SettingsView />}
            {activeView === 'admin' && <AdminView />}
          </React.Suspense>
        </ErrorBoundary>
      </AppLayout>
    </InventoryProvider>
  );
}

export default function App() {
  const [pathname, setPathname] = useState(
    () => typeof window !== 'undefined' ? window.location.pathname : '/outpost'
  );

  useEffect(() => {
    const handlePopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigateTo = (path) => {
    if (typeof window !== 'undefined') {
      const currentFull = `${window.location.pathname}${window.location.search}`;
      if (currentFull !== path) {
        window.history.pushState({}, '', path);
      }
      setPathname(String(path || '').split('?')[0].split('#')[0]);
    }
  };

  return (
    <AuthProvider>
      <CommandPaletteProvider>
        <MainContent pathname={pathname} navigateTo={navigateTo} />
      </CommandPaletteProvider>
    </AuthProvider>
  );
}
