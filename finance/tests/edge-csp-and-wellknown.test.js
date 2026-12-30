import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker, { buildCsp, isSensitivePath } from '../src/worker.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseCspDirectives(csp) {
  const map = new Map();
  for (const part of csp.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    map.set(name, values);
  }
  return map;
}

describe('FIN-SEC-08: CSP Tightening', () => {
  it('removes blob: from frame-src and child-src while preserving Turnstile and nonce script-src', () => {
    const nonce = 'test-nonce-value';
    const csp = buildCsp(nonce);
    const directives = parseCspDirectives(csp);

    expect(directives.has('frame-src')).toBe(true);
    expect(directives.get('frame-src')).not.toContain('blob:');
    expect(directives.get('frame-src')).toContain('https://challenges.cloudflare.com');

    expect(directives.has('child-src')).toBe(true);
    expect(directives.get('child-src')).not.toContain('blob:');
    expect(directives.get('child-src')).toContain('https://challenges.cloudflare.com');

    const scriptSrc = directives.get('script-src') || [];
    expect(scriptSrc).toContain(`'nonce-${nonce}'`);
    expect(scriptSrc).toContain("'strict-dynamic'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");

    const styleSrc = directives.get('style-src') || [];
    expect(styleSrc).toContain("'self'");
    expect(styleSrc).toContain("'unsafe-inline'");
    expect(styleSrc).toContain('https://fonts.googleapis.com');
  });

  it('documents JSX style={{...}} requirement next to style-src in src/worker.js', () => {
    const workerSrc = fs.readFileSync(path.join(ROOT, 'src/worker.js'), 'utf8');
    expect(workerSrc).toMatch(/style=\{\{\.\.\.\}\}/);
  });
});

describe('FIN-SEC-10 & FIN-SEC-11: security.txt and sensitive-path helper', () => {
  const securityTxtPath = path.join(ROOT, 'public/.well-known/security.txt');

  it('public/.well-known/security.txt exists with valid RFC 9116 fields', () => {
    expect(fs.existsSync(securityTxtPath)).toBe(true);
    const content = fs.readFileSync(securityTxtPath, 'utf8');

    expect(content).toMatch(/^Contact:\s*mailto:\S+@\S+/m);
    expect(content).toMatch(/^Preferred-Languages:\s*en/m);
    expect(content).toMatch(/^Canonical:\s*https:\/\/techtrekgt\.com\/\.well-known\/security\.txt$/m);

    const expiresMatch = content.match(/^Expires:\s*(\S+)$/m);
    expect(expiresMatch).not.toBeNull();
    const expiresMs = Date.parse(expiresMatch[1]);
    expect(Number.isFinite(expiresMs) && expiresMs > Date.now()).toBe(true);
  });

  it('worker serves HTTP 200 for both /.well-known/security.txt and /finance/.well-known/security.txt', async () => {
    const content = fs.readFileSync(securityTxtPath, 'utf8');
    const requestedPaths = [];
    const mockAssets = {
      async fetch(req) {
        const u = new URL(req.url);
        requestedPaths.push(u.pathname);
        if (u.pathname === '/.well-known/security.txt') {
          return new Response(content, {
            status: 200,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        }
        return new Response('Not found', { status: 404 });
      }
    };

    const env = { ENVIRONMENT: 'production', ASSETS: mockAssets };

    const resRoot = await worker.fetch(new Request('https://techtrekgt.com/.well-known/security.txt'), env);
    expect(resRoot.status).toBe(200);
    expect(await resRoot.text()).toMatch(/^Contact:/m);

    const resFinance = await worker.fetch(new Request('https://techtrekgt.com/finance/.well-known/security.txt'), env);
    expect(resFinance.status).toBe(200);
    expect(await resFinance.text()).toMatch(/^Contact:/m);

    expect(requestedPaths).toEqual(['/.well-known/security.txt', '/.well-known/security.txt']);
  });

  it('isSensitivePath allows security.txt and blocks dotfiles, configs, and source maps', () => {
    expect(isSensitivePath('/.well-known/security.txt')).toBe(false);
    expect(isSensitivePath('/finance/.well-known/security.txt')).toBe(false);
    expect(isSensitivePath('/finance/dashboard')).toBe(false);
    expect(isSensitivePath('/finance/')).toBe(false);

    expect(isSensitivePath('/finance/.env')).toBe(true);
    expect(isSensitivePath('/finance/.dev.vars')).toBe(true);
    expect(isSensitivePath('/finance/.git/config')).toBe(true);
    expect(isSensitivePath('/finance/wrangler.toml')).toBe(true);
    expect(isSensitivePath('/finance/wrangler.jsonc')).toBe(true);
    expect(isSensitivePath('/finance/package.json')).toBe(true);
    expect(isSensitivePath('/finance/package-lock.json')).toBe(true);
    expect(isSensitivePath('/finance/assets/bundle.js.map')).toBe(true);
  });
});
