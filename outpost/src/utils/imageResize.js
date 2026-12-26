/**
 * Client-side photo resizing and base64 encoding for multimodal item interpretation.
 * Compresses mobile camera / high-res photos cleanly in browser memory before upload.
 */

export const MAX_VISION_PHOTOS = 12;
export const ACCEPTED_VISION_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif'
]);

/**
 * Detects HEIC/HEIF files by MIME type or filename extension (case-insensitive).
 * Windows browsers often report an empty or generic MIME type for .HEIC files.
 *
 * @param {File|Blob|{ name?: string, type?: string }} file
 * @returns {boolean}
 */
export function isHeicFile(file) {
  if (!file) return false;
  const rawMime = String(file.type || '').toLowerCase().trim();
  if (/heic|heif/i.test(rawMime)) return true;
  return /\.(heic|heif)$/i.test(String(file.name || '').trim());
}

/**
 * Lazily loads the CSP-safe client HEIC decoder (`heic-to/csp`) only when a
 * HEIC/HEIF file is encountered and converts it into a JPEG Blob/File.
 */
async function convertHeicToJpeg(file, { quality = 0.85, heicLoader = null } = {}) {
  const mod = heicLoader ? await heicLoader() : await import('heic-to/csp');
  const heicTo = mod?.heicTo || mod?.default?.heicTo || mod?.default;
  if (typeof heicTo !== 'function') {
    throw new Error('HEIC decoder failed to initialize.');
  }
  const output = await heicTo({
    blob: file,
    type: 'image/jpeg',
    quality
  });
  const jpegBlob = Array.isArray(output) ? output[0] : output;
  if (!jpegBlob || (typeof jpegBlob.size === 'number' && jpegBlob.size === 0)) {
    throw new Error('HEIC decoder returned empty image data.');
  }
  const normalizedName = String(file.name || 'photo.heic').replace(/\.(heic|heif)$/i, '.jpg');
  if (typeof globalThis.File === 'function' && jpegBlob instanceof Blob) {
    try {
      return {
        blob: new globalThis.File([jpegBlob], normalizedName, { type: 'image/jpeg' }),
        name: normalizedName
      };
    } catch {
      // Fall back to raw Blob if File construction is unavailable
    }
  }
  return { blob: jpegBlob, name: normalizedName };
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = document.createElement('img');
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Unsupported or unreadable image file.'));
    img.src = src;
  });
}

/**
 * Normalizes a File or Blob image into a resized JPEG (<= 1280px longest edge)
 * ready for gallery preview and optional Gemini Vision extraction.
 * HEIC/HEIF files are converted client-side via lazy dynamic import of `heic-to/csp`.
 *
 * @param {File|Blob} file
 * @param {object} [opts]
 * @param {number} [opts.maxEdge=1280]
 * @param {number} [opts.quality=0.82]
 * @param {number} [opts.heicQuality=0.85]
 * @param {Function|null} [opts.heicLoader=null] Optional loader override for unit tests
 * @param {Function|null} [opts.onStatus=null] Optional progress callback ('converting_heic' | 'resizing')
 * @returns {Promise<{ id: string, name: string, mimeType: string, data: string, previewUrl: string, width: number|null, height: number|null, convertedFromHeic?: boolean }>}
 */
export async function preparePhotoForVision(
  file,
  { maxEdge = 1280, quality = 0.82, heicQuality = 0.85, heicLoader = null, onStatus = null } = {}
) {
  if (!file) throw new Error('No file provided.');
  const rawMime = String(file.type || '').toLowerCase().trim();
  const isHeic = isHeicFile(file);
  if (rawMime && !ACCEPTED_VISION_IMAGE_TYPES.has(rawMime) && !isHeic) {
    throw new Error(`Unsupported file "${file.name || 'image'}". Please drop a JPG, PNG, WebP, GIF, or HEIC photo.`);
  }

  const origName = String(file.name || (isHeic ? 'photo.heic' : 'photo.jpg'));
  let sourceFile = file;
  let name = origName;
  let convertedFromHeic = false;

  if (isHeic) {
    if (typeof onStatus === 'function') onStatus('converting_heic');
    try {
      const converted = await convertHeicToJpeg(file, { quality: heicQuality, heicLoader });
      sourceFile = converted.blob;
      name = converted.name;
      convertedFromHeic = true;
    } catch (convErr) {
      const detail = convErr?.message ? ` (${convErr.message})` : '';
      throw new Error(`Could not convert HEIC photo "${origName}" to JPEG${detail}. The file may be corrupted or unsupported.`);
    }
  }

  if (typeof onStatus === 'function') onStatus('resizing');
  const rawDataUrl = await readFileAsDataUrl(sourceFile);
  const id = `photo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  // Resize via canvas when in browser DOM so multi-megapixel photos stay compact (~150-250 KB)
  if (typeof document !== 'undefined') {
    try {
      const img = await loadImageElement(rawDataUrl);
      const origW = img.naturalWidth || img.width || 0;
      const origH = img.naturalHeight || img.height || 0;
      if (origW > 0 && origH > 0) {
        const scale = Math.min(1, maxEdge / Math.max(origW, origH));
        const targetW = Math.max(1, Math.round(origW * scale));
        const targetH = Math.max(1, Math.round(origH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, targetW, targetH);
          const jpegDataUrl = canvas.toDataURL('image/jpeg', quality);
          const commaIdx = jpegDataUrl.indexOf(',');
          const base64Data = commaIdx !== -1 ? jpegDataUrl.slice(commaIdx + 1) : jpegDataUrl;
          return {
            id,
            name,
            mimeType: 'image/jpeg',
            data: base64Data,
            previewUrl: jpegDataUrl,
            width: targetW,
            height: targetH,
            ...(convertedFromHeic ? { convertedFromHeic: true } : {})
          };
        }
      }
    } catch (canvasErr) {
      if (convertedFromHeic) {
        throw new Error(`Could not decode converted JPEG for "${origName}". The file may be corrupted or unsupported.`);
      }
      // Fall through to raw DataURL if canvas failed on a standard format
    }
  }

  const match = rawDataUrl.match(/^data:([^;]+);base64,([\s\S]+)$/i);
  if (!match) {
    throw new Error(`Could not encode "${name}".`);
  }
  const fallbackMime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  return {
    id,
    name,
    mimeType: fallbackMime,
    data: match[2],
    previewUrl: rawDataUrl,
    width: null,
    height: null,
    ...(convertedFromHeic ? { convertedFromHeic: true } : {})
  };
}
