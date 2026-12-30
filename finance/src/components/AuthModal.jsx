import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { X, Lock, Mail, User, ShieldCheck, ArrowRight, Loader2, KeyRound, CheckCircle2, HelpCircle, Eye, EyeOff } from 'lucide-react';
import { TurnstileWidget } from './TurnstileWidget';
import { formatErrorMessage } from '../utils/formatters';

export const PRESET_SECURITY_QUESTIONS = [
  "What was the name of your first pet?",
  "What is your mother's maiden name?",
  "What was the name of your elementary school?",
  "What city were you born in?",
  "What was the make of your first car?",
  "What is your favorite book or movie?"
];

export default function AuthModal() {
  const { 
    user, 
    isAuthenticated,
    isAuthModalOpen, 
    setIsAuthModalOpen, 
    login, 
    register, 
    getSecurityQuestion, 
    forgotPassword, 
    resetPassword,
    verifyEmail,
    resendVerification,
    rememberedUser,
    forgetDevice,
    clearRememberedUser,
    turnstileConfig 
  } = useAuth();
  
  // mode: 'signin' | 'register' | 'forgot' | 'reset' | 'verify'
  const [mode, setMode] = useState('signin');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const isReturningUser = mode === 'signin' && Boolean(rememberedUser);
  
  // Form fields (P1-4: Remember me defaults to unchecked)
  const [name, setName] = useState('');
  const [rememberMe, setRememberMe] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [securityQuestion, setSecurityQuestion] = useState(PRESET_SECURITY_QUESTIONS[0]);
  const [securityAnswer, setSecurityAnswer] = useState('');
  
  // Verification code state
  const [verificationCode, setVerificationCode] = useState('');

  // Reset password state
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  
  const [error, setError] = useState('');
  const [errorAccountMayExist, setErrorAccountMayExist] = useState(false);
  const [infoMessage, setInfoMessage] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  const previousActiveElementRef = useRef(null);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const interval = setInterval(() => {
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(interval);
  }, [resendCooldown]);

  useEffect(() => {
    if (isAuthModalOpen) {
      previousActiveElementRef.current = document.activeElement;
      const handleKeyDown = (e) => {
        if (e.key === 'Escape') {
          setIsAuthModalOpen(false);
        }
      };
      window.addEventListener('keydown', handleKeyDown);
      return () => {
        window.removeEventListener('keydown', handleKeyDown);
        if (previousActiveElementRef.current && typeof previousActiveElementRef.current.focus === 'function') {
          previousActiveElementRef.current.focus();
        }
      };
    }
  }, [isAuthModalOpen, setIsAuthModalOpen]);

  if (!isAuthModalOpen) return null;

  const switchMode = (newMode) => {
    setMode(newMode);
    setError('');
    setErrorAccountMayExist(false);
    setInfoMessage('');
    setResetToken('');
    setVerificationCode('');
    setSecurityAnswer('');
    setTurnstileToken('');
    setShowPassword(false);
    if (newMode === 'register') {
      setEmail('');
      setPassword('');
      setName('');
      setRememberMe(false);
    } else if (newMode === 'signin') {
      setPassword('');
      setRememberMe(false);
    }
  };

  const handleForgetDevice = async () => {
    setError('');
    setInfoMessage('');
    setPassword('');
    setEmail('');
    setShowPassword(false);
    setTurnstileToken('');
    setRememberMe(false);
    await forgetDevice();
  };

  const handleResendVerification = async () => {
    if (!email) {
      setError('Please provide your email address.');
      return;
    }
    setError('');
    setInfoMessage('');
    setIsSubmitting(true);
    try {
      const res = await resendVerification(email);
      setInfoMessage(res.message || 'A new verification code has been sent to your email.');
      setResendCooldown(60);
    } catch (err) {
      setError(err.message || 'Failed to resend verification code.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfoMessage('');
    setIsSubmitting(true);

    try {
      if (mode === 'register') {
        if (!securityQuestion || !securityAnswer.trim()) {
          setError('Please select a security question and provide an answer.');
          setIsSubmitting(false);
          return;
        }
        await register(name, email, password, securityQuestion, securityAnswer, rememberMe, turnstileToken);
        setPassword('');
      } else if (mode === 'signin') {
        try {
          if (isReturningUser) {
            await login(null, password, true, null, { useTrustedDevice: true });
          } else {
            await login(email, password, rememberMe, turnstileToken);
          }
          setPassword('');
          setShowPassword(false);
        } catch (loginErr) {
          if (loginErr?.trustedDeviceCleared || loginErr?.requireTurnstile) {
            clearRememberedUser();
            setPassword('');
            setShowPassword(false);
            setTurnstileToken('');
            setError(loginErr.message || 'Invalid password. Please sign in with your email and password.');
            return;
          }
          if (loginErr?.requiresVerification || loginErr?.code === 'EMAIL_VERIFICATION_REQUIRED') {
            setMode('verify');
            if (loginErr.email) setEmail(loginErr.email);
            setError(loginErr.message || 'Email verification is required before signing in.');
            return;
          }
          throw loginErr;
        }
      } else if (mode === 'verify') {
        if (!verificationCode || verificationCode.trim().length !== 8) {
          setError('Please enter the valid 8-digit verification code.');
          setIsSubmitting(false);
          return;
        }
        await verifyEmail(verificationCode.trim(), email, rememberMe);
      } else if (mode === 'forgot') {
        const res = await forgotPassword(email);
        setInfoMessage(res.message || 'If an account exists for that address, a reset code has been sent to it.');
        setResetToken('');
        setResendCooldown(60);
        setMode('reset');
      } else if (mode === 'reset') {
        const res = await resetPassword(email, resetToken, newPassword, securityAnswer);
        setInfoMessage(res.message || 'Password updated successfully! Sign in with your new password.');
        setPassword('');
        setNewPassword('');
        setResetToken('');
        setSecurityAnswer('');
        setMode('signin');
      }
    } catch (err) {
      if (mode === 'register') {
        setPassword('');
        setErrorAccountMayExist(Boolean(err?.accountMayExist || err?.status === 409));
      }
      setError(formatErrorMessage(err, 'An error occurred. Please try again.'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fadeIn overflow-y-auto">
      <div className="relative w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden text-slate-100 max-h-[90vh] overflow-y-auto my-auto">
        
        {/* Header decoration */}
        <div className="absolute -top-24 -left-24 w-48 h-48 bg-emerald-500/20 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute -bottom-24 -right-24 w-48 h-48 bg-blue-500/20 rounded-full blur-3xl pointer-events-none" />

        {/* Modal Header */}
        <div className="relative flex items-center justify-between p-6 border-b border-slate-800/80">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 bg-slate-800/90 border border-slate-700/60 rounded-xl text-emerald-400 shadow-inner">
              {mode === 'verify' ? (
                <Mail className="w-5 h-5" />
              ) : mode === 'forgot' || mode === 'reset' ? (
                <KeyRound className="w-5 h-5" />
              ) : (
                <ShieldCheck className="w-5 h-5" />
              )}
            </div>
            <div>
              <h3 className="text-lg font-semibold text-slate-100">
                {mode === 'register' && 'Create Your Account'}
                {mode === 'signin' && 'Welcome Back'}
                {mode === 'verify' && 'Verify Your Email'}
                {mode === 'forgot' && 'Reset Password'}
                {mode === 'reset' && 'Set New Password'}
              </h3>
              <p className="text-xs text-slate-400">
                {mode === 'register' && 'Required: Email, Name & Security Question'}
                {mode === 'signin' && 'Sign in to access your personal dashboard'}
                {mode === 'verify' && 'Enter the 8-digit verification code sent to your email'}
                {mode === 'forgot' && 'Enter your registered email address to receive a reset code'}
                {mode === 'reset' && 'Enter your reset code and new password'}
              </p>
            </div>
          </div>
          {isAuthenticated && user && (
            <button
              type="button"
              onClick={() => setIsAuthModalOpen(false)}
              className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Form Body */}
        <form key={mode} onSubmit={handleSubmit} className="p-6 space-y-4 relative">
          {error && (
            <div role="alert" className="p-3 bg-red-950/60 border border-red-800/80 rounded-xl text-red-300 text-xs space-y-2">
              <div className="flex items-start space-x-2">
                <span className="font-semibold shrink-0">Error:</span>
                <span>{error}</span>
              </div>
              {mode === 'register' && errorAccountMayExist && (
                <div className="flex flex-wrap items-center gap-3 pt-0.5">
                  <button
                    type="button"
                    onClick={() => switchMode('signin')}
                    className="text-emerald-300 hover:text-emerald-200 underline font-medium cursor-pointer"
                  >
                    Sign in instead
                  </button>
                  <button
                    type="button"
                    onClick={() => switchMode('forgot')}
                    className="text-slate-300 hover:text-white underline font-medium cursor-pointer"
                  >
                    Reset password
                  </button>
                </div>
              )}
            </div>
          )}

          {infoMessage && (
            <div className="p-3 bg-emerald-950/60 border border-emerald-800/80 rounded-xl text-emerald-300 text-xs flex items-center space-x-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
              <span>{infoMessage}</span>
            </div>
          )}

          {mode === 'register' && (
            <div>
              <label htmlFor="auth-modal-name" className="block text-xs font-medium text-slate-300 mb-1.5">Full Name</label>
              <div className="relative">
                <User className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                <input
                  id="auth-modal-name"
                  name="name"
                  type="text"
                  required
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Alex Morgan"
                  className="w-full pl-10 pr-4 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all"
                />
              </div>
            </div>
          )}

          {isReturningUser && (
            <div className="p-4 rounded-2xl bg-slate-950/70 border border-slate-800 space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400">Welcome Back</p>
                  <p className="text-lg font-bold text-white leading-snug">{rememberedUser.displayName}</p>
                  {rememberedUser.maskedEmail && (
                    <p className="text-xs text-slate-400">{rememberedUser.maskedEmail}</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleForgetDevice}
                  className="text-xs text-slate-400 hover:text-emerald-300 underline whitespace-nowrap pt-0.5 cursor-pointer"
                >
                  This is not me
                </button>
              </div>
            </div>
          )}

          {((mode === 'signin' && !isReturningUser) || mode === 'register' || mode === 'forgot' || mode === 'reset' || mode === 'verify') && (
            <div>
              <label htmlFor={mode === 'register' ? 'auth-modal-register-email' : 'auth-modal-email'} className="block text-xs font-medium text-slate-300 mb-1.5">Email Address</label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                <input
                  id={mode === 'register' ? 'auth-modal-register-email' : 'auth-modal-email'}
                  name={mode === 'register' ? 'register_email' : 'email'}
                  type="email"
                  required
                  autoComplete={mode === 'register' ? 'off' : 'email'}
                  disabled={mode === 'reset' || mode === 'verify'}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full pl-10 pr-4 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all disabled:opacity-60"
                />
              </div>
            </div>
          )}

          {mode === 'verify' && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="auth-modal-verify-code" className="block text-xs font-medium text-slate-300">8-Digit Verification Code</label>
                <button
                  type="button"
                  disabled={resendCooldown > 0 || isSubmitting}
                  onClick={handleResendVerification}
                  className="text-xs text-emerald-400 hover:text-emerald-300 disabled:text-slate-500 disabled:cursor-not-allowed transition-colors"
                >
                  {resendCooldown > 0 ? `Resend Code (${resendCooldown}s)` : 'Resend Code'}
                </button>
              </div>
              <div className="relative">
                <KeyRound className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                <input
                  id="auth-modal-verify-code"
                  name="verification_code"
                  type="text"
                  required
                  maxLength={8}
                  autoComplete="one-time-code"
                  value={verificationCode}
                  onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, ''))}
                  placeholder="e.g. 12345678"
                  className="w-full pl-10 pr-4 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-sm text-slate-100 font-mono tracking-wider placeholder-slate-500 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all"
                />
              </div>
            </div>
          )}

          {(mode === 'signin' || mode === 'register') && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor={mode === 'register' ? 'auth-modal-register-password' : 'auth-modal-password'} className="block text-xs font-medium text-slate-300">Password</label>
                {mode === 'signin' && (
                  <button
                    type="button"
                    onClick={() => switchMode('forgot')}
                    className="text-xs text-emerald-400 hover:text-emerald-300 hover:underline transition-colors"
                  >
                    Forgot Password?
                  </button>
                )}
              </div>
              <div className="relative">
                <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                <input
                  id={mode === 'register' ? 'auth-modal-register-password' : 'auth-modal-password'}
                  name={mode === 'register' ? 'new-password' : 'password'}
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={8}
                  autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full pl-10 pr-10 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  aria-pressed={showPassword}
                  className="absolute right-3 top-2.5 p-0.5 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
          )}

          {/* Security Question Section on Sign Up */}
          {mode === 'register' && (
            <>
              <div>
                <label htmlFor="auth-modal-security-question" className="block text-xs font-medium text-slate-300 mb-1.5">Security Question (Required for Recovery)</label>
                <div className="relative">
                  <HelpCircle className="absolute left-3.5 top-3 w-4 h-4 text-slate-400 pointer-events-none" />
                  <select
                    id="auth-modal-security-question"
                    name="securityQuestion"
                    value={securityQuestion}
                    onChange={(e) => setSecurityQuestion(e.target.value)}
                    className="w-full pl-10 pr-4 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-xs text-slate-100 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all"
                  >
                    {PRESET_SECURITY_QUESTIONS.map((q, idx) => (
                      <option key={idx} value={q}>{q}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="auth-modal-security-answer" className="block text-xs font-medium text-slate-300 mb-1.5">Security Answer</label>
                <div className="relative">
                  <KeyRound className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                  <input
                    id="auth-modal-security-answer"
                    name="securityAnswer"
                    type="text"
                    required
                    autoComplete="off"
                    value={securityAnswer}
                    onChange={(e) => setSecurityAnswer(e.target.value)}
                    placeholder="Your secret answer"
                    className="w-full pl-10 pr-4 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all"
                  />
                </div>
              </div>
            </>
          )}

          {mode === 'reset' && (
            <>
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="auth-modal-reset-code" className="block text-xs font-medium text-slate-300">8-Digit Reset Code (From Email)</label>
                  <button
                    type="button"
                    disabled={resendCooldown > 0 || isSubmitting}
                    onClick={async () => {
                      try {
                        setIsSubmitting(true);
                        setError('');
                        await forgotPassword(email);
                        setResendCooldown(60);
                        setInfoMessage('If an account exists, a new reset code has been sent to your email.');
                      } catch (err) {
                        setError(formatErrorMessage(err, 'Failed to resend reset code.'));
                      } finally {
                        setIsSubmitting(false);
                      }
                    }}
                    className="text-xs text-emerald-400 hover:text-emerald-300 disabled:text-slate-500 disabled:cursor-not-allowed transition-colors"
                  >
                    {resendCooldown > 0 ? `Resend Code (${resendCooldown}s)` : 'Resend Code'}
                  </button>
                </div>
                <div className="relative">
                  <KeyRound className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                  <input
                    id="auth-modal-reset-code"
                    name="resetToken"
                    type="text"
                    required
                    maxLength={8}
                    autoComplete="one-time-code"
                    value={resetToken}
                    onChange={(e) => setResetToken(e.target.value.replace(/\D/g, ''))}
                    placeholder="e.g. 12345678"
                    className="w-full pl-10 pr-4 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-sm text-slate-100 font-mono tracking-wider placeholder-slate-500 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="auth-modal-reset-answer" className="block text-xs font-medium text-slate-300 mb-1.5">Security Answer (if set on your account)</label>
                <div className="relative">
                  <HelpCircle className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                  <input
                    id="auth-modal-reset-answer"
                    name="resetSecurityAnswer"
                    type="text"
                    autoComplete="off"
                    value={securityAnswer}
                    onChange={(e) => setSecurityAnswer(e.target.value)}
                    placeholder="Enter your security answer"
                    className="w-full pl-10 pr-4 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="auth-modal-new-password" className="block text-xs font-medium text-slate-300 mb-1.5">New Password</label>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                  <input
                    id="auth-modal-new-password"
                    name="newPassword"
                    type="password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Min 8 chars, 1 upper, 1 number"
                    className="w-full pl-10 pr-4 py-2.5 bg-slate-950/80 border border-slate-800 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500/80 focus:ring-1 focus:ring-emerald-500/80 transition-all"
                  />
                </div>
                <p className="text-[11px] text-slate-500 mt-1">Must contain at least 8 characters, 1 uppercase letter, and 1 number.</p>
              </div>
            </>
          )}

          {((mode === 'signin' && !isReturningUser) || mode === 'register' || mode === 'verify') && (
            <div className="flex items-center pt-1">
              <input
                id="remember_me"
                name="remember_me"
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                className="h-4 w-4 rounded border-slate-800 bg-slate-950/80 text-emerald-600 focus:ring-emerald-500 focus:ring-opacity-25 accent-emerald-600 cursor-pointer"
              />
              <label htmlFor="remember_me" className="ml-2 block text-xs text-slate-300 select-none cursor-pointer">
                Remember this device
              </label>
            </div>
          )}

          {turnstileConfig?.enabled && turnstileConfig?.siteKey && ((mode === 'signin' && !isReturningUser) || mode === 'register') && (
            <TurnstileWidget
              siteKey={turnstileConfig.siteKey}
              action={mode === 'register' ? 'register' : 'login'}
              onVerify={(token) => setTurnstileToken(token)}
              onExpire={() => setTurnstileToken('')}
            />
          )}

          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full mt-2 py-3 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-medium text-sm rounded-xl shadow-lg shadow-emerald-950/50 flex items-center justify-center space-x-2 transition-all cursor-pointer"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Processing...</span>
              </>
            ) : (
              <>
                <span>
                  {mode === 'register' && 'Create Account'}
                  {mode === 'signin' && 'Sign In'}
                  {mode === 'verify' && 'Verify Email & Access Dashboard'}
                  {mode === 'forgot' && 'Send Reset Code'}
                  {mode === 'reset' && 'Reset Password'}
                </span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
        </form>

        {/* Footer Toggle */}
        <div className="p-4 bg-slate-950/40 border-t border-slate-800/80 text-center text-xs text-slate-400 flex items-center justify-center space-x-4">
          {mode === 'verify' && (
            <p>
              Want to sign in with a different account?{' '}
              <button
                type="button"
                onClick={() => switchMode('signin')}
                className="text-emerald-400 font-medium hover:underline ml-1"
              >
                Back to Sign In
              </button>
            </p>
          )}

          {mode === 'register' && (
            <p>
              Already have an account?{' '}
              <button
                type="button"
                onClick={() => switchMode('signin')}
                className="text-emerald-400 font-medium hover:underline ml-1"
              >
                Sign In
              </button>
            </p>
          )}

          {mode === 'signin' && (
            <p>
              Don't have an account yet?{' '}
              <button
                type="button"
                onClick={() => switchMode('register')}
                className="text-emerald-400 font-medium hover:underline ml-1"
              >
                Create Account
              </button>
            </p>
          )}

          {(mode === 'forgot' || mode === 'reset') && (
            <div className="flex items-center space-x-4">
              <button
                type="button"
                onClick={() => switchMode('signin')}
                className="text-emerald-400 font-medium hover:underline"
              >
                Back to Sign In
              </button>
              {mode === 'reset' && (
                <button
                  type="button"
                  onClick={() => { switchMode('forgot'); setError(''); }}
                  className="text-slate-400 hover:text-slate-200 hover:underline"
                >
                  Change Email
                </button>
              )}
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
