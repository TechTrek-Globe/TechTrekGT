import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { getApiUrl } from '../utils/api';
import { clearOfflineReadCaches, clearLocalDataOnLogout } from '../utils/documentStorage';

/** @type {React.Context<any>} */
const AuthContext = createContext(null);

/**
 * @param {{ children: React.ReactNode }} props
 */
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [isRememberMe, setIsRememberMe] = useState(() => {
    try {
      return sessionStorage.getItem('wayfinder_remember_me') !== 'false';
    } catch (_) {
      return true;
    }
  });

  // Inactivity timeout handler (honours rememberMe / SSO cookie sessions)
  useEffect(() => {
    if (!isAuthenticated) return;
    if (isRememberMe) return;

    const INACTIVITY_TIMEOUT = 15 * 60 * 1000; // 15 minutes
    let timer;

    const resetTimer = () => {
      clearTimeout(timer);
      sessionStorage.setItem('wayfinder_last_activity', Date.now().toString());
      timer = setTimeout(() => {
        logout();
        setIsAuthModalOpen(true);
      }, INACTIVITY_TIMEOUT);
    };

    const activityEvents = ['mousedown', 'keydown', 'scroll', 'touchstart', 'click'];
    activityEvents.forEach(event => {
      window.addEventListener(event, resetTimer, { passive: true });
    });

    resetTimer();

    return () => {
      clearTimeout(timer);
      activityEvents.forEach(event => {
        window.removeEventListener(event, resetTimer);
      });
    };
  }, [isAuthenticated, isRememberMe]);

  // Proactive session refresh on tab re-focus and every 90 minutes
  useEffect(() => {
    if (!isAuthenticated) return;
    const REFRESH_INTERVAL_MS = 90 * 60 * 1000;
    const refreshSession = async () => {
      try {
        await fetch(getApiUrl('/api/auth/me'), { credentials: 'include' });
      } catch (_) {}
    };
    const intervalId = setInterval(refreshSession, REFRESH_INTERVAL_MS);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') refreshSession();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [isAuthenticated]);

  const login = async (email, password, rememberMe = false) => {
    try {
      const res = await fetch(getApiUrl('/api/auth/login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, password, rememberMe })
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const error = new Error(data.error || `Login failed (HTTP ${res.status})`);
        error.code = data.code;
        error.requiresVerification = data.requiresVerification;
        error.email = data.email || email;
        throw error;
      }

      try {
        sessionStorage.setItem('wayfinder_remember_me', String(rememberMe));
      } catch (_) {}
      setIsRememberMe(Boolean(rememberMe));
      setIsAuthenticated(true);
      setUser(data.user);
      setIsAuthModalOpen(false);
      return data;
    } catch (err) {
      throw err;
    }
  };

  const register = async (name, email, password, securityQuestion, securityAnswer, rememberMe = false, inviteToken = null) => {
    try {
      const res = await fetch(getApiUrl('/api/auth/register'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ name, email, password, securityQuestion, securityAnswer, rememberMe, inviteToken })
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Registration failed (HTTP ${res.status})`);
      }

      if (data.requiresVerification) {
        return data;
      }

      try {
        sessionStorage.setItem('wayfinder_remember_me', String(rememberMe));
      } catch (_) {}
      setIsRememberMe(Boolean(rememberMe));
      setIsAuthenticated(true);
      setUser(data.user);
      setIsAuthModalOpen(false);
      return data;
    } catch (err) {
      throw err;
    }
  };

  const verifyEmail = async (email, code) => {
    const res = await fetch(getApiUrl('/api/auth/verify-email'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, code })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Verification failed (HTTP ${res.status})`);
    }
    return data;
  };

  const resendVerification = async (email) => {
    const res = await fetch(getApiUrl('/api/auth/resend-verification'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to resend verification (HTTP ${res.status})`);
    }
    return data;
  };

  const getSecurityQuestion = async (email) => {
    const res = await fetch(getApiUrl('/api/auth/security-question'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to fetch security question (HTTP ${res.status})`);
    }
    return data;
  };

  const forgotPassword = async (email, securityAnswer) => {
    const res = await fetch(getApiUrl('/api/auth/forgot-password'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, securityAnswer })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to generate reset code (HTTP ${res.status})`);
    }
    return data;
  };

  const resetPassword = async (email, token, newPassword) => {
    const res = await fetch(getApiUrl('/api/auth/reset-password'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, token, newPassword })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to reset password (HTTP ${res.status})`);
    }
    return data;
  };

  const logout = useCallback(async () => {
    sessionStorage.removeItem('wayfinder_last_activity');
    try { sessionStorage.removeItem('wayfinder_remember_me'); } catch (_) {}
    setIsRememberMe(true);
    setIsAuthenticated(false);
    setUser(null);
    await clearLocalDataOnLogout();
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', '/wayfinder');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
    try {
      await fetch(getApiUrl('/api/auth/logout'), { method: 'POST', credentials: 'include' });
    } catch (e) {}
  }, []);

  const deleteAccount = async () => {
    try {
      const res = await fetch(getApiUrl('/api/auth/delete-account'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Failed to delete account (HTTP ${res.status})`);
      }
      sessionStorage.removeItem('wayfinder_last_activity');
      setIsAuthenticated(false);
      setUser(null);
      await clearLocalDataOnLogout();
      if (typeof window !== 'undefined') {
        window.history.pushState({}, '', '/wayfinder/poland-christmas-2026');
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
      return data;
    } catch (err) {
      throw err;
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleAuthExpired = () => {
      sessionStorage.removeItem('wayfinder_last_activity');
      setIsAuthenticated(false);
      setUser(null);
      setIsAuthModalOpen(true);
      void clearOfflineReadCaches();
    };
    window.addEventListener('wayfinder:auth-expired', handleAuthExpired);
    return () => window.removeEventListener('wayfinder:auth-expired', handleAuthExpired);
  }, []);

  // Check auth status on load
  useEffect(() => {
    const checkAuth = async () => {
      try {
        const res = await fetch(getApiUrl('/api/auth/me'), {
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include'
        });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data.user) {
            setUser(data.user);
            setIsAuthenticated(true);
            setIsAuthModalOpen(false);
          }
        } else if (res.status === 401 || res.status === 403) {
          void clearOfflineReadCaches();
        }
      } catch (e) {
        // Not authenticated
      } finally {
        setIsLoading(false);
      }
    };
    checkAuth();
  }, []);

  return (
    <AuthContext.Provider value={{
      user,
      isAuthenticated,
      isLoading,
      isAuthModalOpen,
      setIsAuthModalOpen,
      login,
      register,
      getSecurityQuestion,
      forgotPassword,
      resetPassword,
      verifyEmail,
      resendVerification,
      deleteAccount,
      logout
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
