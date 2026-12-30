import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';

const EXPECTED_BODY = [
  'Contact: mailto:security@techtrekgt.com',
  'Expires: 2027-12-31T23:59:59.000Z',
  'Preferred-Languages: en',
  'Canonical: https://techtrekgt.com/.well-known/security.txt',
  ''
].join('\n');

describe('RFC 9116 /.well-known/security.txt', () => {
  test('GET /.well-known/security.txt returns 200 text/plain with exact RFC 9116 fields', async () => {
    const env = {
      ASSETS: {
        async fetch() {
          throw new Error('ASSETS.fetch should not be called for /.well-known/security.txt');
        }
      }
    };

    const res = await worker.fetch(
      new Request('https://techtrekgt.com/.well-known/security.txt'),
      env,
      {}
    );

    assert.equal(res.status, 200);
    assert.match(res.headers.get('Content-Type') || '', /^text\/plain\b/i);
    assert.equal(await res.text(), EXPECTED_BODY);
  });

  test('HEAD /.well-known/security.txt returns 200 text/plain with empty body', async () => {
    const env = {
      ASSETS: {
        async fetch() {
          throw new Error('ASSETS.fetch should not be called for /.well-known/security.txt');
        }
      }
    };

    const res = await worker.fetch(
      new Request('https://techtrekgt.com/.well-known/security.txt', { method: 'HEAD' }),
      env,
      {}
    );

    assert.equal(res.status, 200);
    assert.match(res.headers.get('Content-Type') || '', /^text\/plain\b/i);
    assert.equal(await res.text(), '');
  });
});
