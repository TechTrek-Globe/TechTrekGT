import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { generateAiListingDetails } from '../functions/api/ai/generate-ebay-details.js';
import { resolveItemType } from '../functions/utils/itemTypeSchema.js';
import { resolveDefaultItemCondition } from '../src/utils/itemCategories.js';
import { extractMetadataFromTitle } from '../src/utils/spreadsheetParser.js';
import { stripInternalTrackingNotes, sanitizeListingHtml } from '../src/utils/ebayTemplate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPOST_DIR = path.resolve(__dirname, '..');

function loadEnvFromDevVars() {
  const devVarsPath = path.join(OUTPOST_DIR, '.dev.vars');
  if (!fs.existsSync(devVarsPath)) return {};
  const out = {};
  for (const line of fs.readFileSync(devVarsPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    out[k] = v;
  }
  return out;
}

function decodeHtmlEntities(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&#34;|&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanDisplayTitle(rawName) {
  let name = decodeHtmlEntities(rawName);
  name = name.replace(/^Pending\s+/i, '').trim();
  return name;
}

function sqlLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  return "'" + String(val).replace(/'/g, "''") + "'";
}

function scrubDashes(text) {
  return String(text || '').replace(/[\u2013\u2014]/g, '-');
}

function buildDeterministicConditionNotes(row, attrs) {
  const cond = row.item_condition || 'Like New';
  const auth = String(row.authenticator || '').trim();
  const cert = String(row.cert_number || '').trim();
  const isAuthValid = auth && !['Unlabeled', 'Other', 'None', 'Raw', 'Uncertified'].includes(auth);
  const authPart = isAuthValid
    ? ` with ${auth}${cert ? ` COA (#${cert})` : ' authentication'}`
    : '';
  const framePart = row.framing_status ? ` (${row.framing_status})` : '';
  const isMem = Boolean(
    row.athlete_person || isAuthValid ||
    /\b(signed|autograph|autographed)\b/i.test(row.item_name || '') ||
    (row.item_type && row.item_type !== 'amazon_vine_retail' && row.item_type !== 'general_resale_merchandise')
  );

  if (cond === 'Authentic Used / Game-Used') {
    return `${cond}. Genuine used or played collectible exhibiting authentic wear${authPart}${framePart}. Smoke-Free Collection; review photos for exact details.`;
  }
  if (isMem) {
    const subj = row.athlete_person ? `${row.athlete_person} ` : '';
    const catLabel = row.category && row.category !== 'Other Memorabilia' ? row.category.toLowerCase() : 'memorabilia item';
    return `${cond}. Hand-signed ${subj}${catLabel}${authPart}${framePart}. Smoke-Free Collection; review photos for exact signature placement and condition.`;
  }
  const brandModel = [attrs.brand, attrs.model].filter(Boolean).join(' ');
  const bmPart = brandModel ? ` ${brandModel}.` : '';
  return `${cond}.${bmPart} Smoke-Free Collection; review photos for exact condition and packaging details.`;
}

function applyDeterministicFixes(row, attrs) {
  const nextTitle = cleanDisplayTitle(row.item_name);
  const inferred = extractMetadataFromTitle(nextTitle);

  let nextCategory = row.category || inferred.category || 'Other Memorabilia';
  if (nextCategory === 'Memorabilia' || nextCategory === 'Other Memorabilia') {
    if (/\bglove\b/i.test(nextTitle)) nextCategory = 'Glove';
    else if (/\bguitar\b/i.test(nextTitle)) nextCategory = 'Guitar';
    else if (/\bslugger\b|\bbat\b/i.test(nextTitle)) nextCategory = 'Bat';
    else if (inferred.category && inferred.category !== 'Other Memorabilia') nextCategory = inferred.category;
  }

  let nextIsVine = Number(row.is_vinescout) || 0;
  let nextSourceVendor = row.source_vendor || null;
  if (row.invoice_ref && /^\d{6,8}$/.test(String(row.invoice_ref).trim()) && !/AMAZON-/i.test(row.invoice_ref)) {
    nextIsVine = 0;
    if (!nextSourceVendor) nextSourceVendor = 'Pristine Auction';
  }

  let nextItemType = resolveItemType(nextCategory, nextTitle, Boolean(nextIsVine));
  if (/\btrunks\b/i.test(nextTitle) && !nextIsVine) {
    nextItemType = 'autographed_apparel';
  }

  const nextCondition = row.item_condition || resolveDefaultItemCondition({
    ...row,
    item_name: nextTitle,
    source_vendor: nextSourceVendor,
    is_vinescout: nextIsVine,
    attributes: attrs
  }, { invoice_ref: row.invoice_ref, description: row.invoice_description }) || (nextIsVine ? 'New / Unopened' : null);

  let nextNotes = String(row.notes || '').replace(/Spoke Free Collection/gi, 'Smoke-Free Collection').trim();

  const nextAttrs = { ...attrs };
  if (!nextAttrs.inscription && inferred.inscription) nextAttrs.inscription = inferred.inscription;
  if (!nextAttrs.dimensions && inferred.dimensions) nextAttrs.dimensions = inferred.dimensions;
  const nextFraming = row.framing_status || inferred.framing_status || null;

  const updatedRow = {
    ...row,
    item_name: nextTitle,
    category: nextCategory,
    item_type: nextItemType,
    is_vinescout: nextIsVine,
    source_vendor: nextSourceVendor,
    item_condition: nextCondition,
    framing_status: nextFraming,
    notes: nextNotes
  };

  const nextConditionNotes = String(row.condition_notes || '').trim()
    ? scrubDashes(String(row.condition_notes).trim())
    : scrubDashes(buildDeterministicConditionNotes(updatedRow, nextAttrs));

  return {
    ...updatedRow,
    condition_notes: nextConditionNotes,
    attrs: nextAttrs
  };
}

function queryD1Json(targetFlag, sql) {
  const singleLineSql = sql.replace(/\s+/g, ' ').trim();
  const raw = execFileSync(
    `npx wrangler d1 execute outpost-db ${targetFlag} --json --command="${singleLineSql}"`,
    [],
    { cwd: OUTPOST_DIR, encoding: 'utf8', shell: true, maxBuffer: 20 * 1024 * 1024 }
  );
  const parsed = JSON.parse(raw);
  return parsed?.[0]?.results || [];
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      await fn(cur);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const args = process.argv.slice(2);
  const scratchOut = args[0] || path.join(OUTPOST_DIR, 'enrich_items.sql');
  const envVars = loadEnvFromDevVars();
  const env = {
    GEMINI_API_KEY: envVars.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '',
    GEMINI_API_KEY_BACKUP: envVars.GEMINI_API_KEY_BACKUP || process.env.GEMINI_API_KEY_BACKUP || ''
  };

  console.log('Fetching items from remote outpost-db...');
  const rows = queryD1Json('--remote', `
    SELECT i.*, inv.invoice_ref, inv.description AS invoice_description
    FROM auction_items i
    LEFT JOIN auction_invoices inv ON inv.id = i.invoice_id
    ORDER BY i.created_at DESC
  `);
  console.log(`Loaded ${rows.length} items. Enriching metadata and descriptions...`);

  let aiSuccess = 0;
  let aiFallback = 0;
  const sqlStatements = [];

  await runPool(rows, 1, async (row) => {
    let attrs = {};
    if (typeof row.attributes === 'string' && row.attributes.trim()) {
      try { attrs = JSON.parse(row.attributes); } catch (_) {}
    } else if (row.attributes && typeof row.attributes === 'object') {
      attrs = row.attributes;
    }

    const fixed = applyDeterministicFixes(row, attrs);
    const nextAttrs = { ...fixed.attrs };

    if (!nextAttrs.ai_middle_section && env.GEMINI_API_KEY) {
      try {
        const cleanNotes = stripInternalTrackingNotes(fixed.condition_notes || fixed.notes || '');
        const aiRes = await generateAiListingDetails(env, {
          title: fixed.item_name,
          brand: nextAttrs.brand || '',
          productType: fixed.category || '',
          itemSubtype: fixed.item_subtype || '',
          color: nextAttrs.color || nextAttrs.colorway || '',
          condition: fixed.item_condition || '',
          conditionHeader: /^(?:new|brand new|new \/ unopened)$/i.test(String(fixed.item_condition || '').trim())
            ? 'BRAND NEW IN ORIGINAL UNOPENED BOX'
            : '',
          conditionSubheader: fixed.condition_notes,
          authType: fixed.auth_type || '',
          framingStatus: fixed.framing_status || '',
          frameDimensions: nextAttrs.frame_dimensions || '',
          inkColor: nextAttrs.ink_color || '',
          dimensions: nextAttrs.dimensions || '',
          notes: [
            fixed.athlete_person ? `Signer: ${fixed.athlete_person}` : '',
            fixed.authenticator ? `Authenticator: ${fixed.authenticator}` : '',
            nextAttrs.inscription ? `Inscription: ${nextAttrs.inscription}` : '',
            cleanNotes
          ].filter(Boolean).join(' | '),
          specs: nextAttrs.specs || '',
          features: nextAttrs.features || ''
        });
        if (aiRes?.html) {
          nextAttrs.ai_middle_section = scrubDashes(sanitizeListingHtml(aiRes.html));
          aiSuccess += 1;
        }
        await new Promise(r => setTimeout(r, 1500));
      } catch (err) {
        aiFallback += 1;
        console.warn(`[AI fallback] ${fixed.id} (${fixed.item_name.slice(0, 40)}): ${err.message}`);
      }
    }

    const attrsJson = Object.keys(nextAttrs).length > 0 ? JSON.stringify(nextAttrs) : null;
    sqlStatements.push(
      `UPDATE auction_items SET ` +
      `item_name = ${sqlLiteral(fixed.item_name)}, ` +
      `category = ${sqlLiteral(fixed.category)}, ` +
      `item_type = ${sqlLiteral(fixed.item_type)}, ` +
      `is_vinescout = ${fixed.is_vinescout}, ` +
      `source_vendor = ${sqlLiteral(fixed.source_vendor)}, ` +
      `item_condition = ${sqlLiteral(fixed.item_condition)}, ` +
      `framing_status = ${sqlLiteral(fixed.framing_status)}, ` +
      `condition_notes = ${sqlLiteral(fixed.condition_notes)}, ` +
      `notes = ${sqlLiteral(fixed.notes)}, ` +
      `attributes = ${sqlLiteral(attrsJson)}, ` +
      `updated_at = datetime('now') ` +
      `WHERE id = ${sqlLiteral(fixed.id)};`
    );
  });

  fs.mkdirSync(path.dirname(scratchOut), { recursive: true });
  fs.writeFileSync(scratchOut, sqlStatements.join('\n') + '\n', 'utf8');
  console.log(`Generated ${sqlStatements.length} UPDATE statements (AI generated: ${aiSuccess}, fallback: ${aiFallback}).`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
