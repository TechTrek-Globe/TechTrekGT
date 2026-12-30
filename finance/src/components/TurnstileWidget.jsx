import React, { useEffect, useRef } from 'react';

/**
 * Cloudflare Turnstile CAPTCHA/bot challenge widget.
 * Dynamically mounts and renders Cloudflare's explicit Turnstile script and widget.
 *
 * @param {{
 *   siteKey: string|null,
 *   action?: string,
 *   onVerify: (token: string) => void,
 *   onExpire?: () => void,
 *   onError?: () => void,
 *   className?: string
 * }} props
 */
export function TurnstileWidget({ siteKey, action, onVerify, onExpire, onError, className = '' }) {
  const containerRef = useRef(null);
  const widgetIdRef = useRef(null);
  const onVerifyRef = useRef(onVerify);
  const onExpireRef = useRef(onExpire);
  const onErrorRef = useRef(onError);

  onVerifyRef.current = onVerify;
  onExpireRef.current = onExpire;
  onErrorRef.current = onError;

  useEffect(() => {
    if (!siteKey || !containerRef.current) return;

    let isMounted = true;

    const renderWidget = () => {
      if (!isMounted || !containerRef.current || !window.turnstile) return;
      if (widgetIdRef.current) return;

      try {
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          theme: 'dark',
          ...(action ? { action } : {}),
          callback: (token) => {
            if (isMounted && onVerifyRef.current) onVerifyRef.current(token);
          },
          'expired-callback': () => {
            if (isMounted && onExpireRef.current) onExpireRef.current();
          },
          'error-callback': () => {
            if (isMounted && onErrorRef.current) onErrorRef.current();
          }
        });
      } catch (err) {
        console.error('[turnstile] failed to render widget:', err);
      }
    };

    if (window.turnstile) {
      renderWidget();
    } else {
      const scriptId = 'cf-turnstile-script';
      let script = document.getElementById(scriptId);
      let checkInterval = null;
      let loadTimeout = null;
      let errorReported = false;

      const clearLoadTimers = () => {
        if (checkInterval) {
          clearInterval(checkInterval);
          checkInterval = null;
        }
        if (loadTimeout) {
          clearTimeout(loadTimeout);
          loadTimeout = null;
        }
      };

      const reportLoadError = () => {
        if (!isMounted || errorReported) return;
        errorReported = true;
        clearLoadTimers();
        if (onErrorRef.current) onErrorRef.current();
      };

      const handleScriptLoad = () => {
        if (!isMounted) return;
        if (window.turnstile) {
          clearLoadTimers();
          renderWidget();
        }
      };

      if (!script) {
        script = document.createElement('script');
        script.id = scriptId;
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.addEventListener('load', handleScriptLoad);
        script.addEventListener('error', reportLoadError);
        document.head.appendChild(script);
      } else {
        script.addEventListener('load', handleScriptLoad);
        script.addEventListener('error', reportLoadError);
      }

      checkInterval = setInterval(() => {
        if (window.turnstile) {
          clearLoadTimers();
          renderWidget();
        }
      }, 100);

      loadTimeout = setTimeout(() => {
        if (!window.turnstile) {
          reportLoadError();
        } else {
          clearLoadTimers();
        }
      }, 5000);

      return () => {
        isMounted = false;
        clearLoadTimers();
        script.removeEventListener('load', handleScriptLoad);
        script.removeEventListener('error', reportLoadError);
        if (widgetIdRef.current && window.turnstile) {
          try {
            window.turnstile.remove(widgetIdRef.current);
            widgetIdRef.current = null;
          } catch {}
        }
      };
    }

    return () => {
      isMounted = false;
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
          widgetIdRef.current = null;
        } catch {}
      }
    };
  }, [siteKey, action]);

  if (!siteKey) return null;

  return (
    <div className={`turnstile-container flex justify-center my-3 ${className}`}>
      <div ref={containerRef} />
    </div>
  );
}
