import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { getApiUrl, apiFetch, setCsrfToken, getCsrfToken } from '../utils/api';

import { isNetworkError } from '../utils/networkError';
import { getCurrentUserId } from '../utils/indexedDB';
import { logState } from '../utils/logger';

/** @type {React.Context<any>} */
const AuthContext = createContext(null);

/**
 * @param {{ children: React.ReactNode }} props
 */
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [csrfToken, setCsrfTokenState] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [currentUserId, setCurrentUserId] = useState(null);
  const [rememberedUser, setRememberedUser] = useState(null);
  const [turnstileConfig, setTurnstileConfig] = useState({ enabled: false, siteKey: null });
  const logoutRef = useRef(null);

  const fetchRememberedUser = async () => {
    try {
      const res = await apiFetch('/api/auth/remembered-user');
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data?.remembered === true) {
          setRememberedUser({
            displayName: data.displayName || '',
            maskedEmail: data.maskedEmail || ''
          });
          return;
        }
      }
      setRememberedUser(null);
    } catch {
      setRememberedUser(null);
    }
  };

  const clearRememberedUser = () => {
    setRememberedUser(null);
  };

  const forgetDevice = async () => {
    try {
      await apiFetch('/api/auth/forget-device', { method: 'POST' });
    } catch {
      // ignore network failure and fail closed locally
    } finally {
      setRememberedUser(null);
    }
  };

  // Fetch Turnstile bot verification configuration
  useEffect(() => {
    let isMounted = true;
    apiFetch('/api/auth/turnstile-config')
      .then(res => res.json())
      .then(data => {
        if (isMounted && data?.success) {
          setTurnstileConfig({ enabled: Boolean(data.enabled), siteKey: data.siteKey || null });
        }
      })
      .catch(() => {});
    return () => { isMounted = false; };
  }, []);

  // Fetch server-signed returning-user trusted-device info on mount
  useEffect(() => {
    fetchRememberedUser();
  }, []);

  // CRIT-002: Track the signed-in user id so budget/sync state can be scoped.
  useEffect(() => {
    if (typeof window !== 'undefined') {
      try { window.sessionStorage.setItem('tt_signed_in_user_id', user?.id || ''); } catch {}
    }
  }, [user]);

  // Handle global session expiry (token_version bump on other device or timeout)
  useEffect(() => {
    const handleSessionExpired = (e) => {
      console.warn('[auth] Session expired event received:', e.detail);
      sessionStorage.removeItem('personal_budget_last_activity');
      try { window.sessionStorage.removeItem('tt_signed_in_user_id'); } catch {}
      setIsAuthenticated(false);
      setUser(null);
      setCsrfTokenState(null);
      setCsrfToken(null);
      setCurrentUserId(null);
      // Dispatch user-logout event so LedgerDataContext can clean up user-scoped data
      window.dispatchEvent(new CustomEvent('techtrek:user-logout', { detail: { userId: e?.detail?.userId || null, reason: 'session-expired' } }));
      setIsAuthModalOpen(true);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('techtrek:navigate', { detail: { path: '/finance' } }));
      }
    };
    window.addEventListener('techtrek:session-expired', handleSessionExpired);
    return () => window.removeEventListener('techtrek:session-expired', handleSessionExpired);
  }, []);

  // Restore session on mount via /api/auth/me
  useEffect(() => {
    (async () => {
      try {
        const res = await apiFetch('/api/auth/me');
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data.user) {
            setUser(data.user);
            setCurrentUserId(data.user.id || null);
            if (typeof window !== 'undefined') {
              try { window.sessionStorage.setItem('tt_signed_in_user_id', data.user.id || ''); } catch {}
            }
            if (data.csrfToken) {
              setCsrfTokenState(data.csrfToken);
              setCsrfToken(data.csrfToken);
            }
            setIsAuthenticated(true);
            setIsAuthModalOpen(false);
          }
        }
      } catch (e) {
        // No active session or network offline
      } finally {
        setIsLoading(false);
      }
    })();
  }, []);

  // Inactivity timeout handler (event-driven timer reset)
  useEffect(() => {
    if (!isAuthenticated) return;

    const INACTIVITY_TIMEOUT = 15 * 60 * 1000; // 15 minutes
    const STORAGE_THROTTLE_MS = 10 * 1000; // Throttle sessionStorage writes to at most once per 10s
    let lastStorageWrite = 0;
    let timer;

    const resetTimer = () => {
      clearTimeout(timer);
      const now = Date.now();
      if (now - lastStorageWrite > STORAGE_THROTTLE_MS) {
        sessionStorage.setItem('personal_budget_last_activity', now.toString());
        lastStorageWrite = now;
      }
      timer = setTimeout(() => {
        if (logoutRef.current) {
          logoutRef.current();
        } else {
          logout();
        }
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
  }, [isAuthenticated]);

  // P15: Proactive token refresh every 90 minutes and on tab re-focus.
  // The /api/auth/me endpoint already re-issues a token when < 30 min remain;
  // calling it periodically prevents silent expiry during long single-page sessions.
  useEffect(() => {
    if (!isAuthenticated) return;

    const REFRESH_INTERVAL_MS = 90 * 60 * 1000; // 90 minutes

    const refreshSession = async () => {
      try {
        const res = await apiFetch('/api/auth/me');
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data.csrfToken) {
            setCsrfTokenState(data.csrfToken);
            setCsrfToken(data.csrfToken);
          }
        }
      } catch {
        // Network error - do nothing; inactivity timer will handle timeout
      }
    };

    const intervalId = setInterval(refreshSession, REFRESH_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshSession();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isAuthenticated]);

  /**
   * @param {string | null} email
   * @param {string} password
   * @param {boolean} rememberMe
   * @param {string | null} [turnstileToken]
   * @param {{ useTrustedDevice?: boolean }} [options]
   */
  const login = async (email, password, rememberMe = false, turnstileToken = null, options = {}) => {
    try {
      const useTrustedDevice = Boolean(options?.useTrustedDevice);
      const payload = useTrustedDevice
        ? { password, rememberMe: true, useTrustedDevice: true }
        : { email, password, rememberMe };
      if (!useTrustedDevice && turnstileToken) {
        payload.turnstileToken = turnstileToken;
      }
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.trustedDeviceCleared || data.requireTurnstile) {
          setRememberedUser(null);
        }
        const error = new Error(data.error || `Login failed (HTTP ${res.status})`);
        error.code = data.code;
        error.requiresVerification = data.requiresVerification;
        error.email = data.email || email;
        error.trustedDeviceCleared = Boolean(data.trustedDeviceCleared);
        error.requireTurnstile = Boolean(data.requireTurnstile);
        throw error;
      }

      setIsAuthenticated(true);
      setUser(data.user);
      setCurrentUserId(data.user?.id || null);
      if (data.csrfToken) {
        setCsrfTokenState(data.csrfToken);
        setCsrfToken(data.csrfToken);
      }
      setIsAuthModalOpen(false);
      return data;
    } catch (err) {
      if (isNetworkError(err)) {
        throw new Error('We could not reach the server. Check your connection and try again.', { cause: err });
      }
      throw err;
    }
  };

  /**
   * @param {string} name
   * @param {string} email
   * @param {string} password
   * @param {string} securityQuestion
   * @param {string} securityAnswer
   * @param {boolean} rememberMe
   */
  const register = async (name, email, password, securityQuestion, securityAnswer, rememberMe = false, turnstileToken = null, inviteToken = null) => {
    try {
      const payload = { name, email, password, securityQuestion, securityAnswer, rememberMe };
      if (turnstileToken) {
        payload.turnstileToken = turnstileToken;
      }
      if (inviteToken) {
        payload.inviteToken = inviteToken;
      }
      const res = await apiFetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const error = new Error(data.error || `Registration failed (HTTP ${res.status})`);
        error.status = res.status;
        error.code = data.code;
        if (res.status >= 500 || res.status === 409) {
          error.accountMayExist = true;
          logState(
            res.status >= 500 ? 'SIGNUP_API_ERROR' : 'SIGNUP_CONFLICT',
            res.status >= 500 ? 'Registration failed with server error' : 'Registration rejected with conflict',
            { status: res.status },
            res.status >= 500 ? 'error' : 'warn'
          );
        } else {
          logState('SIGNUP_VALIDATION_ERROR', 'Registration rejected by validation or conflict', { status: res.status }, 'warn');
        }
        throw error;
      }

      if (!data.user || !data.user.id) {
        const error = new Error('Your account may have been created, but your session could not be initialized. Please try signing in.');
        error.status = res.status;
        error.accountMayExist = true;
        logState('SIGNUP_API_ERROR', 'Registration returned 2xx without valid user session payload', { status: res.status }, 'error');
        throw error;
      }

      const isUnverified = data.user.emailVerified === false;
      logState(
        isUnverified ? 'SIGNUP_SUCCESS_UNVERIFIED' : 'SIGNUP_SUCCESS_VERIFIED',
        isUnverified ? 'Signup succeeded; awaiting email verification' : 'Signup succeeded with verified email',
        { status: res.status, emailVerified: !isUnverified }
      );

      setIsAuthenticated(true);
      setUser(data.user);
      setCurrentUserId(data.user.id);
      if (typeof window !== 'undefined') {
        try { window.sessionStorage.setItem('tt_signed_in_user_id', data.user.id); } catch {}
      }
      if (data.csrfToken) {
        setCsrfTokenState(data.csrfToken);
        setCsrfToken(data.csrfToken);
      }
      setIsAuthModalOpen(false);
      return data;
    } catch (err) {
      if (isNetworkError(err)) {
        logState('SIGNUP_NETWORK_ERROR', 'Registration failed due to network error', {}, 'error');
        const netErr = new Error('We could not confirm whether your account was created because of a connection issue. Please check your connection or try signing in.', { cause: err });
        netErr.isNetworkError = true;
        netErr.accountMayExist = true;
        throw netErr;
      }
      throw err;
    }
  };

  const getSecurityQuestion = async () => {
    const res = await apiFetch('/api/auth/security-question', {
      method: 'GET'
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to fetch security question (HTTP ${res.status})`);
    }
    return data;
  };

  const forgotPassword = async (email, securityAnswer) => {
    const res = await apiFetch('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, securityAnswer })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to process reset request (HTTP ${res.status})`);
    }
    return data;
  };

  const resetPassword = async (email, token, newPassword, securityAnswer = '') => {
    const res = await apiFetch('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, token, newPassword, securityAnswer })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to reset password (HTTP ${res.status})`);
    }
    return data;
  };

  const updateProfile = async (profileData) => {
    const res = await apiFetch('/api/auth/update-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profileData)
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to update profile (HTTP ${res.status})`);
    }
    if (data.user) {
      setUser(data.user);
    }
    if (data.csrfToken) {
      setCsrfTokenState(data.csrfToken);
      setCsrfToken(data.csrfToken);
    }
    return data;
  };

  const verifyEmail = async (code, email = null, rememberMe = false) => {
    const payload = { code };
    if (email) payload.email = email;
    if (rememberMe) payload.rememberMe = rememberMe;
    const res = await apiFetch('/api/auth/verify-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to verify email (HTTP ${res.status})`);
    }
    if (data.user) {
      setIsAuthenticated(true);
      setUser(data.user);
      setCurrentUserId(data.user?.id || null);
      if (typeof window !== 'undefined') {
        try { window.sessionStorage.setItem('tt_signed_in_user_id', data.user.id || ''); } catch {}
      }
      if (data.csrfToken) {
        setCsrfTokenState(data.csrfToken);
        setCsrfToken(data.csrfToken);
      }
      setIsAuthModalOpen(false);
    } else {
      setUser(prev => prev ? { ...prev, emailVerified: true } : prev);
    }
    return data;
  };

  const resendVerification = async (email = null) => {
    const payload = email ? { email } : {};
    const res = await apiFetch('/api/auth/resend-verification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to resend verification (HTTP ${res.status})`);
    }
    return data;
  };

  const confirmEmailChange = async (code) => {
    const res = await apiFetch('/api/auth/confirm-email-change', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to confirm email change (HTTP ${res.status})`);
    }
    if (data.user) {
      setUser({ ...data.user, emailVerified: true, pendingEmail: null });
    } else {
      setUser(prev => prev ? { ...prev, emailVerified: true, pendingEmail: null } : prev);
    }
    if (data.csrfToken) {
      setCsrfTokenState(data.csrfToken);
      setCsrfToken(data.csrfToken);
    }
    return data;
  };

  const logout = async () => {
    const signedInUserId = currentUserId || getCurrentUserId();
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch (e) {
      // ignore
    } finally {
      window.dispatchEvent(new CustomEvent('techtrek:user-logout', { detail: { userId: signedInUserId, reason: 'logout' } }));
      sessionStorage.removeItem('personal_budget_last_activity');
      try { window.sessionStorage.removeItem('tt_signed_in_user_id'); } catch {}
      setIsAuthenticated(false);
      setUser(null);
      setCsrfTokenState(null);
      setCsrfToken(null);
      setCurrentUserId(null);
      fetchRememberedUser();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('techtrek:navigate', { detail: { path: '/finance' } }));
      }
    }
  };

  logoutRef.current = logout;

  return (
    <AuthContext.Provider value={{
      user,
      isAuthenticated,
      currentUserId,
      token: isAuthenticated ? 'cookie-active' : null, // alias for backwards compatibility with BudgetContext
      csrfToken,
      isLoading,
      isAuthModalOpen,
      setIsAuthModalOpen,
      login,
      register,
      getSecurityQuestion,
      forgotPassword,
      resetPassword,
      updateProfile,
      verifyEmail,
      resendVerification,
      confirmEmailChange,
      logout,
      rememberedUser,
      forgetDevice,
      clearRememberedUser,
      refreshRememberedUser: fetchRememberedUser,
      turnstileConfig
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
