/**
 * imageFallback.js - Client-safe eBay EPS image URL fallback generator.
 * Pure ESM (zero React/DOM/Worker imports) shared across PhotoVerificationPanel,
 * EditTabDetails, and EditTabComps.
 */

export function normalizeHttpsImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'https://');
  return trimmed;
}

/**
 * Builds an ordered, deduplicated list of fallback image URLs.
 * For eBay EPS URLs (i.ebayimg.com/images/g/<ID>/s-l<N>.<ext>), tries alternate
 * format and size variants before falling back to a placeholder UI state.
 */
export function buildEbayImageFallbackUrls(url) {
  const normalized = normalizeHttpsImageUrl(url);
  if (!normalized) return [];

  const seen = new Set([normalized]);
  const out = [normalized];

  const m = normalized.match(/^(https:\/\/i\.ebayimg\.com\/images\/g\/[A-Za-z0-9_-]+)\/s-l\d+\.(?:jpe?g|png|webp|gif)(?:\?.*)?$/i);
  if (m) {
    const base = m[1];
    const alternates = [
      `${base}/s-l1600.webp`,
      `${base}/s-l500.jpg`,
      `${base}/s-l500.webp`
    ];
    for (const alt of alternates) {
      if (!seen.has(alt)) {
        seen.add(alt);
        out.push(alt);
      }
    }
  }

  return out;
}
