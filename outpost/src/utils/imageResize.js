/**
 * Client-side photo resizing and base64 encoding for multimodal item interpretation.
 * Compresses mobile camera / high-res photos cleanly in browser memory before upload.
 */

export const MAX_VISION_PHOTOS = 3;
export const ACCEPTED_VISION_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif'
]);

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
 * ready for Gemini Vision extraction and lightweight inline preview.
 *
 * @param {File|Blob} file
 * @param {object} [opts]
 * @param {number} [opts.maxEdge=1280]
 * @param {number} [opts.quality=0.82]
 * @returns {Promise<{ id: string, name: string, mimeType: string, data: string, previewUrl: string, width: number|null, height: number|null }>}
 */
export async function preparePhotoForVision(file, { maxEdge = 1280, quality = 0.82 } = {}) {
  if (!file) throw new Error('No file provided.');
  const rawMime = String(file.type || '').toLowerCase().trim();
  const isHeic = /heic|heif/i.test(rawMime) || /\.(heic|heif)$/i.test(String(file.name || ''));
  if (rawMime && !ACCEPTED_VISION_IMAGE_TYPES.has(rawMime) && !isHeic) {
    throw new Error(`Unsupported file "${file.name || 'image'}". Please drop a JPG, PNG, WEBP, or GIF photo.`);
  }

  const rawDataUrl = await readFileAsDataUrl(file);
  const id = `photo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const name = String(file.name || 'photo.jpg');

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
            height: targetH
          };
        }
      }
    } catch (canvasErr) {
      if (isHeic) {
        throw new Error(`Could not decode "${name}" in browser. Convert HEIC to JPG/PNG or try a screenshot.`);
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
    height: null
  };
}
