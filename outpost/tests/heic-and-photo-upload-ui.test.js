import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import {
  isHeicFile,
  preparePhotoForVision
} from '../src/utils/imageResize.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function withMockFileReader(fn) {
  const OriginalFileReader = globalThis.FileReader;
  globalThis.FileReader = class MockFileReader {
    readAsDataURL(blob) {
      Promise.resolve(blob.arrayBuffer ? blob.arrayBuffer() : VALID_JPEG_BYTES.buffer)
        .then((buf) => {
          const mime = String(blob?.type || 'image/jpeg').toLowerCase() || 'image/jpeg';
          const b64 = Buffer.from(buf).toString('base64');
          this.result = `data:${mime};base64,${b64}`;
          if (typeof this.onload === 'function') this.onload();
        })
        .catch((err) => {
          if (typeof this.onerror === 'function') this.onerror(err);
        });
    }
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.FileReader = OriginalFileReader;
    });
}

describe('HEIC/HEIF detection and client-side conversion', () => {
  test('isHeicFile detects MIME types, uppercase/lowercase extensions, and empty MIME', () => {
    assert.equal(isHeicFile({ name: 'photo.jpg', type: 'image/heic' }), true);
    assert.equal(isHeicFile({ name: 'photo', type: 'image/heif' }), true);
    assert.equal(isHeicFile({ name: 'burst', type: 'image/heic-sequence' }), true);
    assert.equal(isHeicFile({ name: 'IMG_1234.heic', type: '' }), true);
    assert.equal(isHeicFile({ name: 'IMG_1234.HEIC', type: '' }), true);
    assert.equal(isHeicFile({ name: 'IMG_5678.HEIF', type: 'application/octet-stream' }), true);

    assert.equal(isHeicFile({ name: 'photo.jpg', type: 'image/jpeg' }), false);
    assert.equal(isHeicFile({ name: 'photo.png', type: 'image/png' }), false);
    assert.equal(isHeicFile({ name: 'photo.webp', type: 'image/webp' }), false);
    assert.equal(isHeicFile({ name: 'fake.heic.jpg', type: 'image/jpeg' }), false);
    assert.equal(isHeicFile({ name: 'notes.txt', type: 'text/plain' }), false);
    assert.equal(isHeicFile(null), false);
    assert.equal(isHeicFile(undefined), false);
  });

  test('preparePhotoForVision converts HEIC with empty MIME via lazy loader and emits status transitions', async () => {
    await withMockFileReader(async () => {
      let loaderCalls = 0;
      let converterArgs = null;
      const statuses = [];

      const heicBlob = new File([new Uint8Array([0x00, 0x01, 0x02])], 'IMG_0099.HEIC', { type: '' });
      const result = await preparePhotoForVision(heicBlob, {
        heicQuality: 0.88,
        onStatus: (s) => statuses.push(s),
        heicLoader: async () => {
          loaderCalls++;
          return {
            heicTo: async (args) => {
              converterArgs = args;
              return new Blob([VALID_JPEG_BYTES], { type: 'image/jpeg' });
            }
          };
        }
      });

      assert.equal(loaderCalls, 1);
      assert.equal(converterArgs.type, 'image/jpeg');
      assert.equal(converterArgs.quality, 0.88);
      assert.equal(converterArgs.blob, heicBlob);
      assert.deepEqual(statuses, ['converting_heic', 'resizing']);
      assert.equal(result.name, 'IMG_0099.jpg');
      assert.equal(result.mimeType, 'image/jpeg');
      assert.equal(result.convertedFromHeic, true);
      assert.ok(result.previewUrl.startsWith('data:image/jpeg;base64,'));
      assert.equal(result.data, Buffer.from(VALID_JPEG_BYTES).toString('base64'));
    });
  });

  test('preparePhotoForVision does NOT invoke HEIC loader for JPG, PNG, or WebP files', async () => {
    await withMockFileReader(async () => {
      let loaderCalls = 0;
      const heicLoader = async () => {
        loaderCalls++;
        throw new Error('Should not be called for non-HEIC files');
      };

      for (const [name, type] of [
        ['item.jpg', 'image/jpeg'],
        ['item.png', 'image/png'],
        ['item.webp', 'image/webp']
      ]) {
        const file = new File([VALID_JPEG_BYTES], name, { type });
        const result = await preparePhotoForVision(file, { heicLoader });
        assert.equal(result.name, name);
        assert.equal(result.mimeType, type);
        assert.equal(result.convertedFromHeic, undefined);
      }

      assert.equal(loaderCalls, 0);
    });
  });

  test('preparePhotoForVision reports clear non-legacy errors for corrupt HEIC or empty decoder output', async () => {
    await withMockFileReader(async () => {
      const corrupt = new File([new Uint8Array([0xde, 0xad])], 'corrupt.HEIC', { type: '' });

      await assert.rejects(
        () => preparePhotoForVision(corrupt, {
          heicLoader: async () => ({
            heicTo: async () => {
              throw new Error('Invalid HEIF header');
            }
          })
        }),
        (err) => {
          assert.match(err.message, /Could not convert HEIC photo "corrupt\.HEIC" to JPEG/);
          assert.match(err.message, /Invalid HEIF header/);
          assert.doesNotMatch(err.message, /Could not decode .* in browser/);
          return true;
        }
      );

      await assert.rejects(
        () => preparePhotoForVision(corrupt, {
          heicLoader: async () => ({
            heicTo: async () => new Blob([], { type: 'image/jpeg' })
          })
        }),
        /empty image data/
      );

      await assert.rejects(
        () => preparePhotoForVision(corrupt, {
          heicLoader: async () => ({})
        }),
        /failed to initialize/
      );
    });
  });
});

describe('Product Media copy, lazy import guard, and SSR rendering', () => {
  test('uses lazy dynamic import of heic-to/csp with zero stale copy and zero em dashes', () => {
    const resizeSrc = fs.readFileSync(path.join(outpostRoot, 'src/utils/imageResize.js'), 'utf8');
    const extractorSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/listing/PhotoDropExtractor.jsx'), 'utf8');
    const detailsSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/edit/EditTabDetails.jsx'), 'utf8');
    const fixMapSrc = fs.readFileSync(path.join(outpostRoot, 'src/utils/completenessFixMap.js'), 'utf8');

    // No top-level static import of heic-to
    assert.equal(/^\s*import\b[^;]*heic-to/m.test(resizeSrc), false);
    assert.match(resizeSrc, /import\('heic-to\/csp'\)/);

    // No stale labels remaining
    for (const src of [extractorSrc, detailsSrc, fixMapSrc]) {
      assert.equal(src.includes('AI Photo / Pristine Import'), false);
      assert.equal(src.includes('Drop 1-2 Item Photos to Auto-Interpret Details'), false);
      assert.equal(src.includes('\u2014'), false);
    }
    assert.equal(resizeSrc.includes('\u2014'), false);

    // Windows file picker includes .heic/.heif
    assert.match(extractorSrc, /accept="image\/\*,\.heic,\.heif"/);
    // Opt-in AI button stays intact and ingestFiles does not auto-call handleAnalyzePhotos
    assert.match(extractorSrc, /Interpret \{photos\.length\} Photo\{photos\.length === 1 \? '' : 's'\} with AI/);
    const ingestBlockMatch = extractorSrc.match(/const ingestFiles = async[\s\S]*?\n  \};/);
    assert.ok(ingestBlockMatch, 'ingestFiles must exist');
    assert.equal(ingestBlockMatch[0].includes('handleAnalyzePhotos'), false);
    assert.equal(ingestBlockMatch[0].includes('interpretListingPhotosApi'), false);
    // Rules of Hooks: no early return before hooks in PhotoDropExtractor
    const hooksInExtractor = [...extractorSrc.matchAll(/\buse(?:State|Ref|Effect|Memo|Callback)\(/g)];
    assert.ok(hooksInExtractor.length > 0);
    const firstReturn = extractorSrc.indexOf('return (');
    for (const m of hooksInExtractor) {
      assert.ok(m.index < firstReturn, `Hook ${m[0]} must appear before return`);
    }
  });

  test('SSR renders updated Add Photo / Import via Link button and non-AI-first dropzone copy', async () => {
    const vite = await createServer({
      root: outpostRoot,
      configFile: false,
      plugins: [react()],
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      resolve: { dedupe: ['react', 'react-dom'] },
      ssr: { external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react', 'heic-to', 'heic-to/csp'] },
      optimizeDeps: { noDiscovery: true, include: [] }
    });

    try {
      const React = requireFromOutpost('react');
      const { renderToString } = requireFromOutpost('react-dom/server');
      const { EditTabDetails } = await vite.ssrLoadModule('/src/components/edit/EditTabDetails.jsx');

      const html = renderToString(
        React.createElement(EditTabDetails, {
          form: {
            item_name: 'Test Item',
            category: 'Sports Memorabilia',
            image_url: ''
          },
          updateField: () => {},
          allCategories: [],
          item: { id: 'item-test-heic', item_name: 'Test Item', attributes: '{}' }
        })
      );

      assert.ok(html.includes('Add Photo / Import via Link'));
      assert.ok(html.includes('Add Item Photos'));
      assert.ok(html.includes('Drag &amp; drop, choose files (JPG, PNG, WebP, HEIC), or Ctrl+V paste'));
      assert.ok(html.includes('Choose Photos'));
      assert.ok(html.includes('Import from Pristine Auction Link or Page Text'));
      assert.ok(html.includes('Smart Paste Page'));
      assert.equal(html.includes('AI Photo / Pristine Import'), false);
      assert.equal(html.includes('Drop 1-2 Item Photos to Auto-Interpret Details'), false);
    } finally {
      await vite.close();
    }
  });
});
