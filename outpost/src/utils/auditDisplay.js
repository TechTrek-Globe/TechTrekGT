/**
 * auditDisplay.js - Pure helpers for grouping immutable sync_audit rows by operation_id,
 * detecting stuck pending intents (>60s with no outcome), and extracting plain-text summaries
 * from HTML descriptions for readable diff comparisons.
 */

import { toIsoUtc, parseUtcDate } from './dateFormat.js';

export const STUCK_INTENT_THRESHOLD_MS = 60 * 1000;

/**
 * Collapses append-only intent + outcome rows sharing the same `operation_id` into one row.
 * Preserves newest-first order by the operation's latest timestamp.
 *
 * @param {Array<object>} records
 * @param {number} [nowMs=Date.now()]
 * @returns {Array<object>}
 */
export function groupAuditOperations(records = [], nowMs = Date.now()) {
  const byOp = new Map();
  const order = [];

  for (const raw of (Array.isArray(records) ? records : [])) {
    if (!raw) continue;
    const opId = String(raw.operation_id || raw.id || '');
    if (!byOp.has(opId)) {
      byOp.set(opId, {
        operation_id: opId,
        intent_row: null,
        outcome_row: null,
        single_row: null
      });
      order.push(opId);
    }
    const bucket = byOp.get(opId);
    if (raw.phase === 'intent') {
      if (!bucket.intent_row) bucket.intent_row = raw;
    } else if (raw.phase === 'outcome') {
      if (!bucket.outcome_row) bucket.outcome_row = raw;
    } else {
      if (!bucket.single_row) bucket.single_row = raw;
    }
  }

  const grouped = order.map(opId => {
    const b = byOp.get(opId);
    const primary = b.outcome_row || b.single_row || b.intent_row;
    const intentAt = toIsoUtc(b.intent_row?.created_at);
    const outcomeAt = toIsoUtc((b.outcome_row || b.single_row)?.created_at);
    const displayAt = outcomeAt || intentAt;
    const intentDate = intentAt ? parseUtcDate(intentAt) : null;
    const onlyIntent = Boolean(b.intent_row && !b.outcome_row && !b.single_row);
    const ageMs = intentDate ? Math.max(0, nowMs - intentDate.getTime()) : 0;
    const isStuck = onlyIntent && ageMs >= STUCK_INTENT_THRESHOLD_MS;

    return {
      ...primary,
      operation_id: opId,
      intent_row: b.intent_row,
      outcome_row: b.outcome_row || b.single_row,
      intent_at: intentAt,
      outcome_at: outcomeAt,
      display_at: displayAt,
      display_result: isStuck ? 'stuck' : (primary?.result || 'pending'),
      needs_attention: isStuck,
      stuck_age_seconds: isStuck ? Math.floor(ageMs / 1000) : null,
      changes: Array.isArray(primary?.changes) && primary.changes.length > 0
        ? primary.changes
        : (Array.isArray(b.intent_row?.changes) ? b.intent_row.changes : []),
      has_pair: Boolean(b.intent_row && (b.outcome_row || b.single_row))
    };
  });

  // Sort newest-first by display_at
  grouped.sort((a, b) => {
    const ta = a.display_at ? parseUtcDate(a.display_at)?.getTime() || 0 : 0;
    const tb = b.display_at ? parseUtcDate(b.display_at)?.getTime() || 0 : 0;
    return tb - ta;
  });

  return grouped;
}

/** Strips HTML tags and decodes common entities into readable plain-text lines. */
export function htmlToPlainLines(html) {
  if (html === null || html === undefined || html === '') return [];
  const text = String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/?(?:p|div|li|tr|h[1-6]|br)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'");
  return text
    .split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Computes a plain-text diff summary between two HTML descriptions. */
export function summarizeDescriptionDiff(outpostHtml, ebayHtml) {
  const oRaw = outpostHtml == null ? '' : String(outpostHtml);
  const eRaw = ebayHtml == null ? '' : String(ebayHtml);
  const oLines = htmlToPlainLines(oRaw);
  const eLines = htmlToPlainLines(eRaw);
  const oSet = new Set(oLines);
  const eSet = new Set(eLines);
  const onlyOutpost = oLines.filter(l => !eSet.has(l));
  const onlyEbay = eLines.filter(l => !oSet.has(l));
  return {
    outpostChars: oRaw.length,
    ebayChars: eRaw.length,
    charDelta: eRaw.length - oRaw.length,
    outpostTextChars: oLines.join(' ').length,
    ebayTextChars: eLines.join(' ').length,
    onlyOutpostLines: onlyOutpost.slice(0, 8),
    onlyEbayLines: onlyEbay.slice(0, 8),
    changedLineCount: onlyOutpost.length + onlyEbay.length
  };
}

/** Builds a safe, self-contained HTML srcDoc for sandboxed iframe rendering (zero script execution). */
export function buildSandboxedDescriptionSrcDoc(rawHtml) {
  const body = rawHtml == null || String(rawHtml).trim() === ''
    ? '<p style="color:#94a3b8;font-family:sans-serif;font-size:12px;">(empty description)</p>'
    : String(rawHtml)
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:10px;background:#0b1120;color:#e2e8f0;font-family:ui-sans-serif,system-ui,sans-serif;font-size:12px;line-height:1.45;word-break:break-word;}img{max-width:100%;height:auto;}table{max-width:100%;border-collapse:collapse;}a{color:#fbbf24;}</style></head><body>${body}</body></html>`;
}

/**
 * Extracts a stable photo identity key for UI thumbnail diffing (mirrors syncSnapshot.js).
 */
export function extractClientImageIdentity(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    const host = u.hostname.toLowerCase();
    let pathname = u.pathname.replace(/\/+$/, '');
    const ebayMatch = pathname.match(/^(\/images\/g\/[^/]+)\/s-l\d+\.(?:jpe?g|png|webp|gif)$/i);
    if (host.includes('ebayimg.com') && ebayMatch) return `ebayimg:${ebayMatch[1]}`;
    if (host.includes('media-amazon.com') || host.includes('images-amazon.com')) {
      pathname = pathname.replace(/\._[A-Za-z0-9,_]+_(?=\.(?:jpe?g|png|webp|gif)$)/i, '');
      return `amazon:${pathname}`;
    }
    const keep = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      if (['set_id', 'w', 'h', 'width', 'height', 'size', 'sz', 'quality', 'q', 'fit', 'fmt', 'format', 'impolicy'].includes(k.toLowerCase())) continue;
      keep.append(k, v);
    }
    const qs = keep.toString();
    return `${host}${pathname}${qs ? `?${qs}` : ''}`;
  } catch (_) {
    return trimmed.split('?')[0].replace(/\/s-l\d+\.(?:jpe?g|png|webp|gif)$/i, '').replace(/\/+$/, '').toLowerCase();
  }
}
