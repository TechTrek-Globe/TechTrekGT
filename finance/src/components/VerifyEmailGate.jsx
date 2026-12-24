import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { Mail, Loader2, CheckCircle2, AlertCircle, LogOut, RefreshCw, Edit3 } from 'lucide-react';
import headerLogoDark from '../assets/header-logo-dark.png';

/**
 * Verify-first gate (P0, Decision 1 default).
 * Blocks all budget data-entry surfaces until the signed-in account verifies its email.
 * Provides code entry, resend with cooldown, change email, and sign out.
 */
export function VerifyEmailGate({ onNavigateHome }) {
  const {
    user,
    verifyEmail,
    resendVerification,
    updateProfile,
    confirmEmailChange,
    logout
  } = useAuth();

  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  // Change email flow
  const [isChangingEmail, setIsChangingEmail] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [isUpdatingEmail, setIsUpdatingEmail] = useState(false);
  const [pendingEmailConfirm, setPendingEmailConfirm] = useState(Boolean(user?.pendingEmail));

  useEffect(() => {
    setPendingEmailConfirm(Boolean(user?.pendingEmail));
  }, [user?.pendingEmail]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const activeEmail = pendingEmailConfirm && user?.pendingEmail ? user.pendingEmail : (user?.email || '');

  const handleVerify = async (e) => {
    e.preventDefault();
    const cleaned = code.trim();
    if (cleaned.length !== 8) {
      setError('Please enter the 8-digit verification code.');
      return;
    }
    setError('');
    setInfo('');
    setIsVerifying(true);
    try {
      if (pendingEmailConfirm && user?.pendingEmail) {
        await confirmEmailChange(cleaned);
        setInfo('Email address updated and verified.');
      } else {
        await verifyEmail(cleaned);
        setInfo('Email verified! Loading your workspace...');
      }
      setCode('');
    } catch (err) {
      setError(err.message || 'Invalid or expired verification code.');
    } finally {
      setIsVerifying(false);
    }
  };

  const handleResend = async () => {
    setError('');
    setInfo('');
    setIsResending(true);
    try {
      const targetEmail = pendingEmailConfirm && user?.pendingEmail ? user.pendingEmail : undefined;
      await resendVerification(targetEmail);
      setResendCooldown(60);
      setInfo('A new 8-digit verification code has been sent.');
    } catch (err) {
      setError(err.message || 'Failed to resend verification code.');
    } finally {
      setIsResending(false);
    }
  };

  const handleChangeEmail = async (e) => {
    e.preventDefault();
    setError('');
    setInfo('');
    const trimmedEmail = newEmail.trim().toLowerCase();
    if (!trimmedEmail || !currentPassword) {
      setError('Please enter your new email address and current password.');
      return;
    }
    setIsUpdatingEmail(true);
    try {
      const res = await updateProfile({
        email: trimmedEmail,
        currentPassword
      });
      setPendingEmailConfirm(true);
      setIsChangingEmail(false);
      setNewEmail('');
      setCurrentPassword('');
      setCode('');
      setInfo(res?.message || `Verification code sent to ${trimmedEmail}. Enter it below to finish.`);
    } catch (err) {
      setError(err.message || 'Could not update email address.');
    } finally {
      setIsUpdatingEmail(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center justify-center p-4 sm:p-6 font-sans">
      <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 sm:p-8 space-y-6">
        <div className="flex flex-col items-center text-center space-y-3">
          <img
            src={headerLogoDark}
            alt="TechTrek Finance"
            className="h-10 w-auto object-contain cursor-pointer"
            onClick={() => onNavigateHome && onNavigateHome()}
          />
          <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
            <Mail className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h1 className="text-xl font-bold text-slate-100">Check your email to continue</h1>
            <p className="text-xs text-slate-400 leading-relaxed">
              We sent an 8-digit verification code to your address below.
              Verify your email before setting up accounts or entering budget data so your work is backed up safely.
            </p>
          </div>
        </div>

        <div>
          <label htmlFor="verify-gate-email" className="block text-xs font-medium text-slate-400 mb-1.5">
            {pendingEmailConfirm && user?.pendingEmail ? 'Pending Email Address' : 'Account Email Address'}
          </label>
          <input
            id="verify-gate-email"
            type="email"
            value={activeEmail}
            disabled
            readOnly
            aria-label="Account email address"
            className="w-full px-3 py-2 bg-slate-950/60 border border-slate-800 rounded-xl text-sm text-slate-300 font-medium cursor-not-allowed opacity-90"
          />
        </div>

        {error && (
          <div role="alert" className="p-3 bg-rose-950/70 border border-rose-800/80 rounded-xl text-rose-200 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {info && (
          <div role="status" className="p-3 bg-emerald-950/70 border border-emerald-800/80 rounded-xl text-emerald-200 text-xs flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400 mt-0.5" />
            <span>{info}</span>
          </div>
        )}

        {!isChangingEmail ? (
          <form onSubmit={handleVerify} className="space-y-4">
            <div>
              <label htmlFor="verify-gate-code" className="block text-xs font-medium text-slate-300 mb-1.5">
                8-Digit Verification Code
              </label>
              <input
                id="verify-gate-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                maxLength={8}
                autoFocus
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                placeholder="12345678"
                className="w-full px-3 py-2.5 bg-slate-950 border border-slate-700 rounded-xl text-center text-lg font-mono tracking-[0.3em] text-slate-100 placeholder-slate-600 focus:outline-none focus:border-blue-500"
              />
            </div>

            <button
              type="submit"
              disabled={isVerifying || code.length !== 8}
              className="w-full py-2.5 px-4 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-semibold rounded-xl transition-colors flex items-center justify-center gap-2 cursor-pointer"
            >
              {isVerifying ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Verifying...</span>
                </>
              ) : (
                <span>Verify Email &amp; Continue</span>
              )}
            </button>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                disabled={resendCooldown > 0 || isResending}
                onClick={handleResend}
                className="text-xs font-medium text-blue-400 hover:text-blue-300 disabled:text-slate-500 disabled:cursor-not-allowed flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isResending ? 'animate-spin' : ''}`} />
                <span>{resendCooldown > 0 ? `Resend code (${resendCooldown}s)` : 'Resend code'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsChangingEmail(true);
                  setError('');
                  setInfo('');
                }}
                className="text-xs font-medium text-slate-300 hover:text-slate-100 flex items-center gap-1.5 cursor-pointer"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Change email</span>
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleChangeEmail} className="space-y-4">
            <div>
              <label htmlFor="verify-new-email" className="block text-xs font-medium text-slate-300 mb-1.5">
                New Email Address
              </label>
              <input
                id="verify-new-email"
                type="email"
                required
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder="name@example.com"
                className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500"
              />
            </div>

            <div>
              <label htmlFor="verify-current-password" className="block text-xs font-medium text-slate-300 mb-1.5">
                Current Password
              </label>
              <input
                id="verify-current-password"
                type="password"
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Confirm your password"
                className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500"
              />
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setIsChangingEmail(false);
                  setError('');
                }}
                className="flex-1 py-2 px-3 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-xl border border-slate-700 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isUpdatingEmail}
                className="flex-1 py-2 px-3 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold rounded-xl transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
              >
                {isUpdatingEmail && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Send Code</span>
              </button>
            </div>
          </form>
        )}

        <div className="pt-3 border-t border-slate-800 flex items-center justify-center">
          <button
            type="button"
            onClick={() => logout()}
            aria-label="Sign out and clear session"
            className="w-full py-2 px-3 bg-rose-950/40 hover:bg-rose-900/50 text-rose-300 border border-rose-800/60 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </div>
    </div>
  );
}
