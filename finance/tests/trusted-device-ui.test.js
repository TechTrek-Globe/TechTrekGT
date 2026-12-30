import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const authContextSrc = fs.readFileSync(path.join(__dirname, '../src/context/AuthContext.jsx'), 'utf8');
const authPageSrc = fs.readFileSync(path.join(__dirname, '../src/components/AuthPage.jsx'), 'utf8');
const authModalSrc = fs.readFileSync(path.join(__dirname, '../src/components/AuthModal.jsx'), 'utf8');

describe('Trusted-device returning-user UI contracts (Tranche 2)', () => {
  test('zero techtrek_saved_email localStorage usage remains in AuthContext, AuthPage, or AuthModal', () => {
    assert.ok(!authContextSrc.includes('techtrek_saved_email'), 'AuthContext must not reference techtrek_saved_email');
    assert.ok(!authPageSrc.includes('techtrek_saved_email'), 'AuthPage must not reference techtrek_saved_email');
    assert.ok(!authModalSrc.includes('techtrek_saved_email'), 'AuthModal must not reference techtrek_saved_email');
  });

  test('AuthContext wires remembered-user, forget-device, useTrustedDevice, and 401 fallback reset', () => {
    assert.ok(authContextSrc.includes("'/api/auth/remembered-user'"), 'AuthContext must fetch /api/auth/remembered-user');
    assert.ok(authContextSrc.includes("'/api/auth/forget-device'"), 'AuthContext must call /api/auth/forget-device');
    assert.ok(authContextSrc.includes('useTrustedDevice: true'), 'AuthContext login must send useTrustedDevice: true');
    assert.ok(authContextSrc.includes('data.trustedDeviceCleared || data.requireTurnstile'), 'AuthContext must clear rememberedUser on fail-closed 401');
    assert.ok(authContextSrc.includes('rememberedUser'), 'AuthContext must expose rememberedUser');
    assert.ok(authContextSrc.includes('forgetDevice'), 'AuthContext must expose forgetDevice');
    assert.ok(authContextSrc.includes('clearRememberedUser'), 'AuthContext must expose clearRememberedUser');
  });

  for (const [label, src] of [['AuthPage', authPageSrc], ['AuthModal', authModalSrc]]) {
    test(`${label} implements State A (Welcome Back, This is not me, password-only, no Turnstile) and State B fallback`, () => {
      assert.ok(src.includes('Welcome Back'), `${label} must render Welcome Back heading`);
      assert.ok(src.includes('rememberedUser.displayName'), `${label} must render displayName`);
      assert.ok(src.includes('rememberedUser.maskedEmail'), `${label} must render maskedEmail`);
      assert.ok(src.includes('This is not me'), `${label} must render This is not me button`);
      assert.ok(src.includes('handleForgetDevice'), `${label} must call forgetDevice handler`);
      assert.ok(src.includes('useTrustedDevice: true'), `${label} must submit useTrustedDevice: true in State A`);
      assert.ok(src.includes('loginErr?.trustedDeviceCleared || loginErr?.requireTurnstile'), `${label} must handle fail-closed 401 fallback`);
      assert.ok(src.includes('clearRememberedUser()'), `${label} must clear rememberedUser on 401 fallback`);
      assert.ok(src.includes("(mode === 'signin' && !isReturningUser) || mode === 'register'"), `${label} must hide TurnstileWidget in State A`);
      assert.ok(src.includes('Remember this device'), `${label} must label remember checkbox "Remember this device"`);
      assert.ok(src.includes("useState(false)"), `${label} must default rememberMe and showPassword to false`);
      assert.ok(src.includes('aria-label={showPassword ? \'Hide password\' : \'Show password\'}'), `${label} must expose accessible aria-label on Show/Hide toggle`);
      assert.ok(src.includes('aria-pressed={showPassword}'), `${label} must expose aria-pressed on Show/Hide toggle`);
      assert.ok(src.includes('<EyeOff') && src.includes('<Eye'), `${label} must render Eye and EyeOff icons`);
      assert.ok(!src.includes('\u2014'), `${label} must contain zero em dashes`);
    });
  }
});
