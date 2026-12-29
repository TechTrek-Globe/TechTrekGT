import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { fetchWithTimeout } from '../ebay/tokenHelper.js';
import {
  ITEM_TYPES,
  ITEM_TYPE_IDS,
  ITEM_TYPE_PROFILES,
  getExtractionPresetLists,
  resolveItemType
} from '../../utils/itemTypeSchema.js';
import {
  normalizeExtractedItemPayload,
  isAllowedPristineUrl
} from '../../utils/extractionNormalizer.js';
import { generateEbayListingHtml, wrapEbayFullTemplate, scrubCustomJerseyClaims, escapeHtml, stripInternalTrackingNotes, sanitizeListingHtml, cleanBrandValue } from '../../../src/utils/ebayTemplate.js';
import {
  SUPPORTED_PLATFORMS,
  PLATFORM_RULES_REGISTRY,
  getPlatformRules,
  computeUtf16Length,
  sanitizeNoEmDash,
  detectItemVariantFlags,
  buildPlatformPayload,
  buildPlatformTitle,
  validatePlatformPayload,
  buildPlatformSystemPrompt,
  normalizeListingTitleTokens
} from '../../../src/utils/platformListingRules.js';
import { buildEbayTitleVariations } from '../../../src/utils/ebayTitleBuilder.js';
import {
  AI_SCOPE_IDS,
  isValidAiScope,
  enforceAiScopeFields
} from '../../../src/utils/aiScopes.js';
import {
  EBAY_FIELD_LIMITS,
  buildEbayFieldLimitsPromptBlock,
  clampEbayFieldValue,
  clampEbayAspects
} from '../../../src/utils/ebayFieldLimits.js';
import {
  PHOTO_INTERPRETATION_CAP,
  prioritizeGalleryPhotos,
  summarizePhotoCoverage,
  validateAspectSemantics,
  sanitizeSpecsWithCanonical,
  canonicalizeSpecsSingleValue,
  analyzeTitleTokenChanges,
  validateOptimizerTitle,
  isNearMissOcr,
  isCertVerificationEligible,
  isHologramOnlyTier,
  stripUnverifiedCertAndTrackingTokens,
  stripVerificationClaims,
  hasSealedPackagingEvidence,
  containsUnsupportedSealedClaim,
  stripSealedClaims,
  resolveStorePolicyEvidence,
  hashAiOutput,
  evaluateExtractionConflicts,
  cleanDimensionValue,
  isContainerClaim,
  hasContainerPhotoEvidence,
  deriveSignatureLocationFromItemType,
  isInkBrandInferredWithoutEvidence,
  isInkColorInferredWithoutEvidence,
  isInkChangeCaseOnly
} from '../../../src/utils/aiGuardrails.js';

/**
 * Extracts plain text from Gemini API response structures.
 * Supports both the modern Interactions API format and the generateContent format.
 *
 * @param {object} data
 * @returns {string}
 */
function extractTextFromGeminiResponse(data) {
  if (!data || typeof data !== 'object') return '';

  // 1. Direct output_text convenience property
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }

  // 2. Interactions API steps schema
  if (Array.isArray(data.steps)) {
    const textParts = [];
    for (const step of data.steps) {
      if (step.type === 'model_output' && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item.type === 'text' && typeof item.text === 'string') {
            textParts.push(item.text);
          }
        }
      }
    }
    if (textParts.length > 0) {
      return textParts.join('').trim();
    }
  }

  // 3. Classic generateContent candidates schema
  if (Array.isArray(data.candidates) && data.candidates[0]?.content?.parts) {
    const partsText = data.candidates[0].content.parts
      .map(p => (typeof p.text === 'string' ? p.text : ''))
      .join('');
    if (partsText.trim()) {
      return partsText.trim();
    }
  }

  return '';
}

const GEMINI_MODELS = [
  { id: 'gemini-3.5-flash-lite', timeoutMs: 13000 },
  { id: 'gemini-3.8-flash', timeoutMs: 9000 },
  { id: 'gemini-2.5-flash-lite', timeoutMs: 8000 },
  { id: 'gemini-2.5-flash', timeoutMs: 9000 }
];
const TRANSIENT_GEMINI_STATUSES = new Set([429, 500, 502, 503, 504]);
const TOTAL_GEMINI_BUDGET_MS = 22000;

function buildGeminiUpstreamError(status, lastError) {
  if (status === 402) {
    return Object.assign(
      new Error('Gemini API prepayment credits depleted (402). Please check billing or backup key.'),
      { statusCode: 402 }
    );
  }
  if (status === 401 || status === 403) {
    return Object.assign(
      new Error(`Gemini API authentication failed (${status}). Please check GEMINI_API_KEY configuration.`),
      { statusCode: 502 }
    );
  }
  if (status === 429) {
    return Object.assign(
      new Error('Gemini API rate limit exceeded (429). Please wait a moment and try again.'),
      { statusCode: 429 }
    );
  }
  if (status === 503) {
    return Object.assign(
      new Error('Gemini AI service is temporarily overloaded (503). Please try again in a few moments.'),
      { statusCode: 503 }
    );
  }
  if (status === 400 || status === 404) {
    return Object.assign(
      new Error(`Gemini API request rejected (${status}). Please verify model and request configuration.`),
      { statusCode: 502 }
    );
  }
  if (status && status >= 500) {
    return Object.assign(
      new Error(`Gemini AI service returned an upstream error (${status}). Please try again.`),
      { statusCode: 502 }
    );
  }
  if (lastError && (lastError.isTimeout || lastError.name === 'TimeoutError' || /timeout/i.test(lastError.message))) {
    return Object.assign(
      new Error('AI generation timed out after 15 seconds. Please try again.'),
      { statusCode: 504, isTimeout: true }
    );
  }
  if (lastError) {
    return Object.assign(
      new Error(lastError.message || 'Failed to communicate with AI generation service.'),
      { statusCode: 500 }
    );
  }
  return Object.assign(
    new Error('Gemini API returned an empty response. Please try again.'),
    { statusCode: 502 }
  );
}

/**
 * Calls Google Gemini API using gemini-3.5-flash-lite (primary) with gemini-3.8-flash and
 * gemini-2.5-flash fallbacks, exponential backoff on transient 429/503 responses,
 * fetchWithTimeout (AUDIT-003 15s max), and header-only API key transmission.
 */
async function callGeminiWithFallback(apiKey, systemInstruction, userPromptOrParts, responseMimeType = null) {
  let generatedText = '';
  const cleanApiKey = apiKey.trim();
  const startedAt = Date.now();
  let lastStatus = null;
  let lastError = null;
  const contentParts = Array.isArray(userPromptOrParts)
    ? userPromptOrParts
    : [{ text: String(userPromptOrParts || '') }];

  const getRemainingBudgetMs = () => TOTAL_GEMINI_BUDGET_MS - (Date.now() - startedAt);
  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  const callGenerateContent = async (model, timeoutMs = 15000) => {
    const clampedTimeout = Math.max(1000, Math.min(15000, timeoutMs));
    const generateContentUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const bodyPayload = {
      systemInstruction: {
        parts: [{ text: systemInstruction }]
      },
      contents: [
        {
          role: 'user',
          parts: contentParts
        }
      ]
    };
    if (responseMimeType) {
      bodyPayload.generationConfig = { responseMimeType };
    }
    return fetchWithTimeout(generateContentUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cleanApiKey
      },
      body: JSON.stringify(bodyPayload)
    }, clampedTimeout);
  };

  for (let mIdx = 0; mIdx < GEMINI_MODELS.length && !generatedText; mIdx++) {
    const { id: modelId, timeoutMs } = GEMINI_MODELS[mIdx];
    // Allow 1 backoff retry on the primary model for transient 429/503 spikes when budget permits
    const maxAttempts = mIdx === 0 ? 2 : 1;

    for (let attempt = 0; attempt < maxAttempts && !generatedText; attempt++) {
      const remaining = getRemainingBudgetMs();
      if (remaining <= 1000) break;

      if (attempt > 0 || mIdx > 0) {
        const backoffMs = Math.min(800, 350 * Math.pow(2, attempt) + Math.floor(Math.random() * 150));
        if (remaining - backoffMs > 1500) {
          await sleep(backoffMs);
        }
      }

      const callTimeout = Math.min(timeoutMs, Math.max(1000, getRemainingBudgetMs()));
      try {
        const res = await callGenerateContent(modelId, callTimeout);
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          generatedText = extractTextFromGeminiResponse(data);
          if (generatedText) break;
          console.warn(`[generate-ebay-details] ${modelId} returned 200 OK with empty text.`);
          break;
        }

        lastStatus = res.status;
        const errBody = await res.text().catch(() => '');
        console.warn(`[generate-ebay-details] ${modelId} attempt ${attempt + 1} returned ${res.status}: ${errBody.slice(0, 200)}`);

        // Auth, billing/credits, or client request errors will not succeed on retry or alternate models on the same key
        if (res.status === 401 || res.status === 402 || res.status === 403) {
          throw buildGeminiUpstreamError(res.status, null);
        }
        if (!TRANSIENT_GEMINI_STATUSES.has(res.status)) {
          break;
        }
      } catch (apiErr) {
        if (apiErr.statusCode && apiErr.statusCode !== 504) {
          throw apiErr;
        }
        lastError = apiErr;
        console.warn(`[generate-ebay-details] ${modelId} attempt ${attempt + 1} exception: ${apiErr.message}`);
      }
    }
  }

  if (!generatedText || !generatedText.trim()) {
    throw buildGeminiUpstreamError(lastStatus, lastError);
  }

  return generatedText;
}

function resolveGeminiApiKeys(env) {
  const candidates = [
    env?.GEMINI_API_KEY,
    env?.GEMINI_API_KEY_BACKUP,
    typeof process !== 'undefined' ? process.env?.GEMINI_API_KEY : '',
    typeof process !== 'undefined' ? process.env?.GEMINI_API_KEY_BACKUP : ''
  ];
  const keys = [];
  for (const raw of candidates) {
    const clean = String(raw || '').trim().replace(/^['"]+|['"]+$/g, '');
    if (clean && !keys.includes(clean)) keys.push(clean);
  }
  return keys;
}

async function callGeminiWithKeyFailover(env, systemInstruction, userPrompt, responseMimeType = null) {
  const keys = resolveGeminiApiKeys(env);
  if (keys.length === 0) {
    throw Object.assign(new Error('AI generation service is not configured (missing GEMINI_API_KEY).'), { statusCode: 503 });
  }
  let lastErr = null;
  for (let i = 0; i < keys.length; i++) {
    try {
      return await callGeminiWithFallback(keys[i], systemInstruction, userPrompt, responseMimeType);
    } catch (err) {
      lastErr = err;
      if (i + 1 < keys.length) {
        console.warn(`[generate-ebay-details] Primary key failed (${err.statusCode || 'error'}), failing over to backup key.`);
      }
    }
  }
  throw lastErr;
}

/**
 * Generates context-aware eBay listing HTML cards (Condition and Key Details)
 * using the Google Gemini API (gemini-3.5-flash-lite with gemini-3.8-flash / gemini-2.5-flash fallbacks).
 *
 * @param {object} env - Cloudflare Worker env (GEMINI_API_KEY)
 * @param {object} itemData - Item details and notes
 * @returns {Promise<{ success: boolean, html: string }>}
 */
export async function generateAiListingDetails(env, itemData = {}) {
  const keys = resolveGeminiApiKeys(env);
  if (keys.length === 0) {
    throw Object.assign(new Error('AI generation service is not configured (missing GEMINI_API_KEY).'), { statusCode: 503 });
  }

  const {
    title = '',
    brand = '',
    model = '',
    productType = '',
    itemSubtype = '',
    itemType = '',
    color = '',
    condition = '',
    conditionHeader = '',
    conditionSubheader = '',
    authType = '',
    authenticator = '',
    certNumber = '',
    athletePerson = '',
    teamOrBand = '',
    inscription = '',
    size = '',
    jerseyStyle = '',
    jerseyNumber = '',
    equipmentModel = '',
    guitarType = '',
    instrumentFinish = '',
    mediaFormat = '',
    albumTitle = '',
    photoFinish = '',
    cardYear = '',
    cardSet = '',
    cardNumber = '',
    parallelSerial = '',
    cardGrade = '',
    autoGrade = '',
    signedSurface = '',
    signatureLocation = '',
    caseIncluded = false,
    includedInSale = '',
    upc = '',
    ean = '',
    framingStatus = '',
    frameDimensions = '',
    inkColor = '',
    dimensions = '',
    bundleItems = [],
    notes = '',
    specs = '',
    features = ''
  } = itemData;

  const trimmedTitle = String(title || '').trim();
  const trimmedNotes = String(notes || '').trim();

  if (!trimmedTitle && !trimmedNotes) {
    throw Object.assign(new Error('Item title or notes are required to generate AI listing details.'), { statusCode: 400 });
  }

  // Format specs into human-readable string if array/object
  let specsText = '';
  if (typeof specs === 'string') {
    specsText = specs.trim();
  } else if (Array.isArray(specs)) {
    specsText = specs.map(s => (s?.label && s?.value ? `${s.label}: ${s.value}` : String(s))).join('\n');
  } else if (specs && typeof specs === 'object') {
    specsText = Object.entries(specs).map(([k, v]) => `${k}: ${v}`).join('\n');
  }

  // Format features into string if array
  let featuresText = '';
  if (typeof features === 'string') {
    featuresText = features.trim();
  } else if (Array.isArray(features)) {
    featuresText = features.map(f => String(f).trim()).filter(Boolean).join('\n');
  }

  // Construct prompt for Gemini API
  const flags = detectItemVariantFlags(itemData, itemData);
  const systemInstruction = [
    'You are a professional, high-volume eBay copywriter for TechTrek Outpost covering all item types (sports memorabilia, music/entertainment collectibles, electronics, tools, vintage glass, apparel, and general goods).',
    'Your task is to generate ONLY the Block 2 Clean White Specifications Card ("Item Details & Specifications") HTML.',
    'Rules:',
    '1. Match the exact high-contrast inline styling of Block 2 (NEVER output dark #111111 wrappers, NEVER include <span property="description">, and NEVER output a duplicate Authentication section):',
    '   - Wrap the card in: <div style="background-color: #ffffff; border: 1px solid #dddddd; color: #111111; padding: 18px; margin-bottom: 15px; border-radius: 6px;">',
    '   - Heading MUST be: <h3 style="color: #111111; margin: 0 0 10px 0; padding-bottom: 6px; border-bottom: 2px solid #b37a16;">Item Details &amp; Specifications</h3>',
    '   - Bullet list MUST use: <ul style="margin: 0; padding-left: 20px; color: #111111; line-height: 1.7;"><li><strong>Label:</strong> Value</li></ul> (omit empty or N/A rows).',
    '   - If adding a brief condition/feature paragraph inside the white card, use: <p style="margin: 0 0 10px 0; color: #111111;">...</p>',
    '   - Lead paragraph phrasing: If adding a lead paragraph, use format-neutral, grammatically correct phrasing: "This listing features a custom..." (NEVER use "auction", and NEVER use "an custom" - always use "a custom" and "this listing"). NEVER repeat the Block 1 item overview paragraph inside Block 2.',
    '   - Disclosure Placement: NEVER include any "Custom Jersey Disclosure" or "Collector Disclosure" paragraph in Block 2 (disclosures are handled automatically in Block 4 What\'s Included & Collector Notes). Keep Block 2 strictly focused on Item Details & Specifications.',
    buildEbayFieldLimitsPromptBlock(),
    '2. Custom Jersey Anti-Spoofing Rule: NEVER claim "official [Team] jersey", "authentic jersey", or mention Nike, Adidas, Mitchell & Ness, Reebok, Fanatics, NFL, MLB, NBA, NHL, or NCAA unless the item is explicitly marked as an official licensed retail/on-field brand. Describe custom jerseys strictly as custom stitched collectible display jerseys.',
    '3. Strict Punctuation Rule: NEVER use em dashes or en dashes anywhere. Use standard hyphens (-), colons (:), or parentheses () exclusively.',
    '4. Output ONLY the raw HTML code for the single Block 2 <div> element. Do NOT output markdown code fences (no ```html), do not output outer page wrappers or commentary.',
    '5. Strict Privacy Rule: NEVER include internal warehouse, auction, or inventory tracking references (such as "Inventory tracked:", "Lot #", "Item #", "Order ID", "ASIN", invoice numbers, or internal stock identifiers) anywhere in the output.'
  ].join('\n');

  const cleanNotes = stripInternalTrackingNotes(trimmedNotes);

  const bundleSummary = Array.isArray(bundleItems) && bundleItems.length > 0
    ? bundleItems.map(b => b?.item_name || b).filter(Boolean).join('; ')
    : '';

  const promptLines = [
    `Item Title: ${trimmedTitle || 'Authentic Item'}`,
    String(brand || '').trim() ? `Brand: ${String(brand).trim()}` : null,
    String(model || '').trim() ? `Model: ${String(model).trim()}` : null,
    String(productType || '').trim() ? `Product Type / Category: ${String(productType).trim()}${String(itemSubtype || '').trim() ? ` (${String(itemSubtype).trim()})` : ''}` : null,
    String(itemType || '').trim() ? `Item Profile: ${String(itemType).trim()}` : null,
    String(athletePerson || '').trim() ? `Signer / Athlete / Artist: ${String(athletePerson).trim()}` : null,
    String(teamOrBand || '').trim() ? `Team / Band / Franchise: ${String(teamOrBand).trim()}` : null,
    String(inscription || '').trim() ? `Inscription: ${String(inscription).trim()}` : null,
    String(authenticator || '').trim() ? `Authentication: ${String(authenticator).trim()}${String(certNumber || '').trim() ? ` (Cert #${String(certNumber).trim()})` : ''}` : null,
    String(authType || '').trim() ? `Authentication Tier: ${String(authType).trim()}` : null,
    String(color || '').trim() ? `Color / Finish: ${String(color).trim()}` : null,
    String(condition || '').trim() ? `Condition: ${String(condition).trim()}` : null,
    (String(conditionHeader || '').trim() || String(conditionSubheader || '').trim())
      ? `Condition Notes: ${[String(conditionHeader || '').trim(), String(conditionSubheader || '').trim()].filter(Boolean).join(' : ')}`
      : null,
    String(framingStatus || '').trim() ? `Display / Framing: ${String(framingStatus).trim()}${String(frameDimensions || '').trim() ? ` (${String(frameDimensions).trim()})` : ''}` : null,
    String(size || '').trim() ? `Size: ${String(size).trim()}` : null,
    String(jerseyStyle || '').trim() ? `Jersey Style: ${String(jerseyStyle).trim()}` : null,
    String(jerseyNumber || '').trim() ? `Jersey Number: ${String(jerseyNumber).trim()}` : null,
    String(equipmentModel || '').trim() ? `Equipment Model: ${String(equipmentModel).trim()}` : null,
    String(guitarType || '').trim() ? `Guitar Type: ${String(guitarType).trim()}` : null,
    String(instrumentFinish || '').trim() ? `Instrument Finish: ${String(instrumentFinish).trim()}` : null,
    String(mediaFormat || '').trim() ? `Media Format: ${String(mediaFormat).trim()}` : null,
    String(albumTitle || '').trim() ? `Album Title: ${String(albumTitle).trim()}` : null,
    String(photoFinish || '').trim() ? `Photo Finish: ${String(photoFinish).trim()}` : null,
    String(cardYear || '').trim() ? `Card Year: ${String(cardYear).trim()}` : null,
    String(cardSet || '').trim() ? `Card Set: ${String(cardSet).trim()}` : null,
    String(cardNumber || '').trim() ? `Card Number: ${String(cardNumber).trim()}` : null,
    String(parallelSerial || '').trim() ? `Parallel / Serial #: ${String(parallelSerial).trim()}` : null,
    String(cardGrade || '').trim() ? `Card Grade: ${String(cardGrade).trim()}` : null,
    String(autoGrade || '').trim() ? `Auto Grade: ${String(autoGrade).trim()}` : null,
    String(signedSurface || '').trim() ? `Signed Surface: ${String(signedSurface).trim()}` : null,
    String(signatureLocation || '').trim() ? `Signature Location: ${String(signatureLocation).trim()}` : null,
    caseIncluded ? 'Case / Display Included: Yes' : null,
    String(inkColor || '').trim() ? `Ink Color: ${String(inkColor).trim()}` : null,
    String(dimensions || '').trim() ? `Dimensions: ${String(dimensions).trim()}` : null,
    String(upc || '').trim() ? `UPC: ${String(upc).trim()}` : null,
    String(ean || '').trim() ? `EAN: ${String(ean).trim()}` : null,
    String(includedInSale || '').trim() ? `Included in Sale: ${String(includedInSale).trim()}` : null,
    bundleSummary ? `Bundled Items Included Together: ${bundleSummary}` : null,
    flags.isCustomJersey ? 'Variant Flag: Custom Stitched Collectible Jersey (never use official/authentic jersey or pro brand names)' : null,
    specsText ? `Technical Specifications:\n${specsText}` : null,
    featuresText ? `Features / Highlights:\n${featuresText}` : null,
    cleanNotes ? `Seller Notes / Raw Description:\n${cleanNotes}` : null
  ].filter(Boolean);

  const userPrompt = promptLines.join('\n\n');
  const generatedText = await callGeminiWithKeyFailover(env, systemInstruction, userPrompt);

  // Sanitize markdown fences, HTML tags/attributes, and whitespace
  const withoutFences = generatedText.replace(/^```(?:html)?\s*/i, '').replace(/```$/i, '').trim();
  let sanitizedHtml = sanitizeListingHtml(withoutFences);

  // Strip any leaked internal tracking or warehouse lot metadata
  sanitizedHtml = stripInternalTrackingNotes(sanitizedHtml);
  if (flags.isCustomJersey) {
    sanitizedHtml = scrubCustomJerseyClaims(sanitizedHtml);
  }

  // Normalize grammar and format-neutral phrasing
  sanitizedHtml = sanitizedHtml
    .replace(/\b(?:This|In\s+this)\s+auction\s+features\s+an?\s+custom\b/gi, 'This listing features a custom')
    .replace(/\bThis\s+auction\s+features\s+an\b/gi, 'This listing features a')
    .replace(/\bThis\s+auction\s+features\b/gi, 'This listing features')
    .replace(/\bIn\s+this\s+auction\b/gi, 'In this listing')
    .replace(/\bin\s+this\s+auction\b/gi, 'in this listing')
    .replace(/\ban\s+custom\b/gi, 'a custom')
    .replace(/\bthis\s+auction\b/gi, 'this listing');

  // Strip duplicate custom jersey disclosure from Block 2
  sanitizedHtml = sanitizedHtml
    .replace(/<p\b[^>]*>\s*(?:<strong>)?\s*(?:(?:Collectible\s+)?Custom\s+Jersey\s+Disclosure|Collector\s+Disclosure):?[\s\S]*?<\/p>\s*/gi, '')
    .replace(/<div\b[^>]*>\s*(?:<strong>)?\s*(?:(?:Collectible\s+)?Custom\s+Jersey\s+Disclosure|Collector\s+Disclosure):?[\s\S]*?<\/div>\s*/gi, '');

  const htmlClamp = clampEbayFieldValue('offerListingDescription', sanitizedHtml);
  const clampedFields = htmlClamp.clamped
    ? [{
        field: 'html',
        original_length: htmlClamp.original_length,
        clamped_length: htmlClamp.clamped_length,
        limit: htmlClamp.limit
      }]
    : [];

  return {
    success: true,
    html: htmlClamp.value,
    clamped_fields: clampedFields
  };
}

export function sanitizeOwnerAiMessage(rawMessage) {
  const msg = String(rawMessage || '').trim();
  if (!msg) return 'Could not complete the AI request. Your current listing was kept unchanged.';
  if (/\b(?:HTTP\s*\d{3}|TITLE_VERIFIED_TOKEN_MISSING|TITLE_INVENTED_SIZE|TITLE_GENERIC_COA_FORBIDDEN|SEALED_CLAIM_WITHOUT_EVIDENCE|AUTH_TIER_IMMUTABLE)\b/i.test(msg)) {
    return msg
      .replace(/\(\s*HTTP\s*\d{3}\s*\)/gi, '')
      .replace(/\bHTTP\s*\d{3}:?\s*/gi, '')
      .replace(/\b(?:TITLE_VERIFIED_TOKEN_MISSING|TITLE_INVENTED_SIZE|TITLE_GENERIC_COA_FORBIDDEN|SEALED_CLAIM_WITHOUT_EVIDENCE|AUTH_TIER_IMMUTABLE)\b:?\s*/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim() || 'Your current listing was kept unchanged because the AI draft did not match the verified record.';
  }
  return msg;
}

export function formatOwnerTitleGuardNote(optTitleCheck = {}) {
  const code = String(optTitleCheck?.code || '');
  if (code === 'TITLE_VERIFIED_TOKEN_MISSING') {
    const details = Array.isArray(optTitleCheck?.missing_details) ? optTitleCheck.missing_details : [];
    const cats = [];
    const addCat = (c) => { if (c && !cats.includes(c)) cats.push(c); };
    for (const d of details) {
      const k = String(d?.key || '').toLowerCase();
      if (k === 'cert_number') addCat('cert');
      else if (k === 'auth_type' || k === 'authenticator') addCat('tier');
      else if (k === 'color') addCat('color');
      else if (d?.label) addCat(String(d.label).toLowerCase());
    }
    const label = cats.length > 0 ? cats.join('/') : 'verified details';
    return `Title kept, AI draft dropped ${label}.`;
  }
  if (code === 'TITLE_INVENTED_SIZE') {
    return 'Title kept, AI draft added an unverified size.';
  }
  if (code === 'TITLE_GENERIC_COA_FORBIDDEN') {
    return 'Title kept, AI draft added an unverified certificate claim.';
  }
  return 'Title kept, AI draft did not match the verified record.';
}

function makeCorrelationId(prefix = 'ai-opt') {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
    }
  } catch {}
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Generates a policy-compliant, platform-specific structured JSON listing payload
 * for ebay, facebook, mercari, whatnot, or reverb using Gemini + deterministic rules fallback.
 */
export async function generateAiPlatformListing(env, itemData = {}) {
  const correlationId = String(itemData._correlationId || makeCorrelationId());
  const gracefulGuardFallback = Boolean(itemData._gracefulGuardFallback);
  const keys = resolveGeminiApiKeys(env);
  if (keys.length === 0) {
    throw Object.assign(new Error('AI generation service is not configured (missing GEMINI_API_KEY).'), { statusCode: 503 });
  }

  const normPlatform = String(itemData.platform || 'ebay').toLowerCase().trim();
  if (!SUPPORTED_PLATFORMS.includes(normPlatform)) {
    throw Object.assign(new Error(`Unsupported platform "${normPlatform}". Supported: ${SUPPORTED_PLATFORMS.join(', ')}`), { statusCode: 400 });
  }

  const trimmedTitle = String(itemData.title || itemData.item_name || '').trim();
  const trimmedNotes = String(itemData.notes || itemData.description || '').trim();
  if (!trimmedTitle && !trimmedNotes) {
    throw Object.assign(new Error('Item title or notes are required to generate AI listing details.'), { statusCode: 400 });
  }

  const rules = getPlatformRules(normPlatform);
  const systemInstruction = buildPlatformSystemPrompt(normPlatform);
  const cleanNotes = stripInternalTrackingNotes(trimmedNotes);
  const flags = detectItemVariantFlags(itemData, itemData);

  const promptLines = [
    `Target Platform: ${rules.name} (${normPlatform})`,
    `Title: ${trimmedTitle}`,
    itemData.athlete ? `Signer / Athlete / Artist: ${itemData.athlete}` : null,
    itemData.teamOrBand ? `Team / Band / Franchise: ${itemData.teamOrBand}` : null,
    itemData.sportOrGenre ? `Sport / Genre: ${itemData.sportOrGenre}` : null,
    itemData.productType ? `Base Item Type: ${itemData.productType}` : null,
    itemData.brand ? `Brand: ${itemData.brand}` : null,
    itemData.condition ? `Condition: ${itemData.condition}` : null,
    itemData.authenticator ? `Authenticator: ${itemData.authenticator}` : null,
    itemData.certNumber ? `Cert #: ${itemData.certNumber}` : null,
    itemData.inscription ? `Inscription / Milestone: ${itemData.inscription}` : null,
    itemData.size ? `Wearable Size: ${itemData.size}` : null,
    itemData.framingStatus ? `Framing / Display: ${itemData.framingStatus}${itemData.frameDimensions ? ` (${itemData.frameDimensions})` : ''}` : null,
    itemData.dimensions ? `Dimensions: ${itemData.dimensions}` : null,
    itemData.includedInSale ? `Included in Sale: ${itemData.includedInSale}` : null,
    Array.isArray(itemData.bundleItems) && itemData.bundleItems.length > 0 ? `Bundled Items Included: ${itemData.bundleItems.map(b => b?.item_name || b).filter(Boolean).join('; ')}` : null,
    itemData.targetNet ? `Target Net Payout USD: ${itemData.targetNet}` : null,
    flags.isCustomJersey ? 'Variant Flag: Custom Stitched Jersey (zero protected brands)' : null,
    flags.isPickguardSignedGuitar ? 'Variant Flag: Signed Pickguard mounted to generic display acoustic guitar' : null,
    Array.isArray(itemData._hardConstraintTokens) && itemData._hardConstraintTokens.length > 0
      ? `HARD CONSTRAINT (MANDATORY): Your output "title" MUST keep these exact verified tokens verbatim: ${itemData._hardConstraintTokens.join(', ')}. Do not omit, abbreviate, or paraphrase them.`
      : null,
    cleanNotes ? `Item Notes:\n${cleanNotes}` : null
  ].filter(Boolean);

  const rawText = await callGeminiWithKeyFailover(env, systemInstruction, promptLines.join('\n'), 'application/json');
  const cleanedJsonText = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();

  let aiJson = {};
  try {
    aiJson = JSON.parse(cleanedJsonText);
  } catch {
    aiJson = {};
  }

  // Build deterministic baseline payload and merge ONLY allowlisted AI fields
  const { payload: baseline } = buildPlatformPayload(normPlatform, itemData, itemData);
  const ALLOWED_PLATFORM_AI_KEYS = new Set([
    'title',
    'subtitle',
    'sku',
    'relist_title',
    'description_html',
    'insert_html',
    'description_plain_text',
    'condition_description',
    'hashtags',
    'product_tags',
    'item_specifics',
    'brand',
    'model',
    'condition',
    'listing_format_recommendation',
    'recommended_photo_order',
    'whatnot_category'
  ]);
  const ignoredOutOfScope = [];
  const merged = { ...baseline };
  if (aiJson && typeof aiJson === 'object' && !Array.isArray(aiJson)) {
    for (const [k, v] of Object.entries(aiJson)) {
      if (!ALLOWED_PLATFORM_AI_KEYS.has(k)) {
        ignoredOutOfScope.push(k);
        continue;
      }
      if (k === 'item_specifics') continue;
      merged[k] = v;
    }
  }
  let semanticWarnings = [];
  if (baseline.item_specifics || aiJson?.item_specifics) {
    const rawSpecs = {
      ...(baseline.item_specifics || {}),
      ...(aiJson?.item_specifics && typeof aiJson.item_specifics === 'object' ? aiJson.item_specifics : {})
    };
    const semCheck = validateAspectSemantics(rawSpecs, itemData, itemData);
    merged.item_specifics = semCheck.sanitizedAspects;
    semanticWarnings = semCheck.warnings;
  }

  // Enforce deterministic pricing, logistics, brand nulling, and sanitization invariants
  merged.pricing_guidance = baseline.pricing_guidance;
  if (baseline.logistics) merged.logistics = baseline.logistics;
  if (baseline.shipping_profile) merged.shipping_profile = baseline.shipping_profile;
  if (normPlatform === 'facebook' && (flags.isCustomJersey || flags.isPickguardSignedGuitar || flags.isUnbrandedGuitar)) {
    merged.brand = null;
  } else if (merged.brand != null && !cleanBrandValue(merged.brand)) {
    merged.brand = normPlatform === 'facebook' ? null : '';
  }

  const clampedFields = [];

  merged.title = normalizeListingTitleTokens(
    sanitizeNoEmDash(stripInternalTrackingNotes(String(merged.title || baseline.title))),
    itemData
  );
  if (computeUtf16Length(merged.title) > EBAY_FIELD_LIMITS.title) {
    const titleClamp = clampEbayFieldValue('title', merged.title);
    merged.title = titleClamp.value || baseline.title;
    if (titleClamp.clamped) {
      clampedFields.push({
        field: 'title',
        original_length: titleClamp.original_length,
        clamped_length: titleClamp.clamped_length,
        limit: titleClamp.limit
      });
    }
  } else if (!merged.title) {
    merged.title = baseline.title;
  }

  if (typeof merged.subtitle === 'string' && merged.subtitle.trim()) {
    const subClamp = clampEbayFieldValue('subtitle', merged.subtitle);
    merged.subtitle = subClamp.value;
    if (subClamp.clamped) {
      clampedFields.push({
        field: 'subtitle',
        original_length: subClamp.original_length,
        clamped_length: subClamp.clamped_length,
        limit: subClamp.limit
      });
    }
  }
  if (typeof merged.sku === 'string' && merged.sku.trim()) {
    const skuClamp = clampEbayFieldValue('sku', merged.sku);
    merged.sku = skuClamp.value;
    if (skuClamp.clamped) {
      clampedFields.push({
        field: 'sku',
        original_length: skuClamp.original_length,
        clamped_length: skuClamp.clamped_length,
        limit: skuClamp.limit
      });
    }
  }
  if (typeof merged.condition_description === 'string' && merged.condition_description.trim()) {
    const condClamp = clampEbayFieldValue('conditionDescription', merged.condition_description);
    merged.condition_description = condClamp.value;
    if (condClamp.clamped) {
      clampedFields.push({
        field: 'condition_description',
        original_length: condClamp.original_length,
        clamped_length: condClamp.clamped_length,
        limit: condClamp.limit
      });
    }
  }
  if (normPlatform === 'ebay' && merged.item_specifics && typeof merged.item_specifics === 'object' && !Array.isArray(merged.item_specifics)) {
    const aspClamp = clampEbayAspects(merged.item_specifics, { arrayValues: false });
    merged.item_specifics = aspClamp.aspects;
    for (const cf of aspClamp.clamped_fields) clampedFields.push(cf);
  }

  if (normPlatform === 'facebook') {
    merged.relist_title = normalizeListingTitleTokens(
      sanitizeNoEmDash(stripInternalTrackingNotes(String(merged.relist_title || baseline.relist_title))),
      itemData,
      { authVerb: 'Autographed' }
    );
    if (computeUtf16Length(merged.relist_title) > 80 || !merged.relist_title) {
      merged.relist_title = baseline.relist_title;
    }
    merged.char_count = computeUtf16Length(merged.title);
  } else if (normPlatform === 'ebay') {
    merged.ebay_char_count = computeUtf16Length(merged.title);
  } else {
    merged.title_char_count = computeUtf16Length(merged.title);
  }

  if (normPlatform === 'ebay') {
    if (aiJson && typeof aiJson.description_html === 'string' && aiJson.description_html.trim()) {
      const rawAiDesc = aiJson.description_html.trim();
      let middleHtml = rawAiDesc;
      const startMarker = 'ADD LISTING INFO HERE';
      const endMarker = 'END LISTING INFO HERE';
      if (rawAiDesc.includes(startMarker) && rawAiDesc.includes(endMarker)) {
        const startIdx = rawAiDesc.indexOf('-->', rawAiDesc.indexOf(startMarker));
        const endIdx = rawAiDesc.lastIndexOf('<!--', rawAiDesc.indexOf(endMarker));
        if (startIdx !== -1 && endIdx > startIdx) {
          middleHtml = rawAiDesc.slice(startIdx + 3, endIdx).trim();
        }
      }
      let cleanMiddle = sanitizeNoEmDash(stripInternalTrackingNotes(sanitizeListingHtml(middleHtml)));
      if (flags.isCustomJersey) {
        cleanMiddle = scrubCustomJerseyClaims(cleanMiddle);
      }
      const wrappedInsert = generateEbayListingHtml({
        ...itemData,
        title: merged.title,
        aiGeneratedMiddleSection: cleanMiddle
      });
      merged.insert_html = wrappedInsert;
      merged.description_html = wrapEbayFullTemplate(wrappedInsert, itemData);
    } else {
      merged.description_html = baseline.description_html;
      merged.insert_html = baseline.insert_html;
    }
  } else if (merged.description_html) {
    merged.description_html = sanitizeNoEmDash(stripInternalTrackingNotes(sanitizeListingHtml(merged.description_html)));
    if (flags.isCustomJersey) {
      merged.description_html = scrubCustomJerseyClaims(merged.description_html);
    }
    const policyEvHtml = resolveStorePolicyEvidence(itemData, itemData, itemData);
    if (policyEvHtml.smokeFreeVerified && !/\bsmoke[\s-]?free\b/i.test(merged.description_html)) {
      merged.description_html += '\n<p><strong>Care &amp; Storage:</strong> Smoke-Free Collection.</p>';
    }
  }

  if (merged.description_plain_text) {
    merged.description_plain_text = sanitizeNoEmDash(stripInternalTrackingNotes(String(merged.description_plain_text).replace(/<[^>]+>/g, ' ')));
    if (flags.isCustomJersey) {
      merged.description_plain_text = scrubCustomJerseyClaims(merged.description_plain_text);
    }
    const policyEvPlain = resolveStorePolicyEvidence(itemData, itemData, itemData);
    if (policyEvPlain.smokeFreeVerified && !/\bsmoke[\s-]?free\b/i.test(merged.description_plain_text)) {
      const smokeNote = 'Smoke-Free Collection.';
      if (normPlatform === 'mercari') {
        const tagMatch = merged.description_plain_text.match(/\n\n(#\S+(?:\s+#\S+)*)$/);
        if (tagMatch) {
          const bodyPart = merged.description_plain_text.slice(0, tagMatch.index).trim();
          const candidate = `${bodyPart}\n• Storage: ${smokeNote}${tagMatch[0]}`;
          if (candidate.length <= 1000) {
            merged.description_plain_text = candidate;
          }
        } else if ((merged.description_plain_text.length + smokeNote.length + 1) <= 1000) {
          merged.description_plain_text = `${merged.description_plain_text}\n${smokeNote}`;
        }
      } else {
        merged.description_plain_text = `${merged.description_plain_text}\n• Storage: ${smokeNote}`;
      }
    }
    if (normPlatform === 'mercari' && merged.description_plain_text.length > 1000) {
      merged.description_plain_text = baseline.description_plain_text;
    }
  }

  // AI-008 Issues 1, 4, 5: quarantine unsupported sealed claims & immutable auth/tier substitutions
  const quarantinedFields = [];
  const sealedCtxPlat = {
    item: itemData,
    attrs: itemData,
    photoEvidence: itemData.photo_evidence || itemData.photoEvidence || {},
    inspectedPhotoTypes: itemData.inspected_photo_types || itemData.coverage?.inspected_photo_types || [],
    condition: itemData.condition || itemData.item_condition || ''
  };
  for (const fieldName of ['title', 'description_html', 'description_plain_text', 'condition_description']) {
    if (typeof merged[fieldName] === 'string' && containsUnsupportedSealedClaim(merged[fieldName], sealedCtxPlat)) {
      quarantinedFields.push({
        field: fieldName,
        proposed_value: merged[fieldName],
        record_value: '',
        reason_code: 'SEALED_CLAIM_WITHOUT_EVIDENCE',
        severity: 'warning',
        message: `Removed unsupported sealed claim from ${fieldName} (requires New condition and unbroken packaging evidence).`,
        requires_manual_review: true
      });
      merged[fieldName] = stripSealedClaims(merged[fieldName]);
    }
  }

  const canonAuth = String(itemData.authenticator || '').trim();
  const canonAuthType = String(itemData.authType || itemData.auth_type || '').trim();
  if (canonAuth && aiJson && typeof aiJson === 'object') {
    const proposedAuth = String(aiJson.authenticator || '').trim();
    if (proposedAuth && proposedAuth.toLowerCase() !== canonAuth.toLowerCase()) {
      ignoredOutOfScope.push('authenticator');
      quarantinedFields.push({
        field: 'authenticator',
        proposed_value: proposedAuth,
        record_value: canonAuth,
        reason_code: 'AUTH_TIER_IMMUTABLE',
        severity: 'warning',
        message: `Authenticator is immutable in optimizer ("${canonAuth}" retained; AI proposed "${proposedAuth}").`,
        requires_manual_review: true
      });
    }
  }
  if (canonAuthType && aiJson && typeof aiJson === 'object') {
    const proposedAuthType = String(aiJson.auth_type || aiJson.authType || '').trim();
    if (proposedAuthType && proposedAuthType.toLowerCase() !== canonAuthType.toLowerCase()) {
      ignoredOutOfScope.push('auth_type');
      quarantinedFields.push({
        field: 'auth_type',
        proposed_value: proposedAuthType,
        record_value: canonAuthType,
        reason_code: 'AUTH_TIER_IMMUTABLE',
        severity: 'warning',
        message: `Authentication tier is immutable in optimizer ("${canonAuthType}" retained; AI proposed "${proposedAuthType}").`,
        requires_manual_review: true
      });
    }
  }

  // AI-008 Issue 1: Hard-reject Full Optimizer titles missing verified tokens, inventing sizes, or inserting generic COA
  const optTitleRecord = {
    cert_number: itemData.certNumber || itemData.cert_number || '',
    authenticator: canonAuth,
    auth_type: canonAuthType,
    size: itemData.size || '',
    dimensions: itemData.dimensions || '',
    inscription: itemData.inscription || '',
    is_custom_jersey: Boolean(flags.isCustomJersey || itemData.is_custom_jersey || itemData.isCustomJersey),
    jersey_style: itemData.jerseyStyle || itemData.jersey_style || '',
    item_subtype: itemData.itemSubtype || itemData.item_subtype || '',
    media_format: itemData.mediaFormat || itemData.media_format || '',
    team_or_band: itemData.teamOrBand || itemData.team_or_band || '',
    color: itemData.color || '',
    parallel_serial: itemData.parallelSerial || itemData.parallel_serial || ''
  };
  let optTitleCheck = validateOptimizerTitle(trimmedTitle, merged.title, optTitleRecord);
  const guardNotes = [];
  let titleKept = false;
  let titleRetryAttempted = Boolean(itemData._isTitleRetry);
  let titleRetrySucceeded = false;

  if (!optTitleCheck.ok) {
    if (gracefulGuardFallback && !itemData._isTitleRetry && optTitleCheck.code === 'TITLE_VERIFIED_TOKEN_MISSING') {
      const missingTokens = Array.isArray(optTitleCheck.dropped_tokens) ? optTitleCheck.dropped_tokens.filter(Boolean) : [];
      titleRetryAttempted = true;
      const retryPrompt = [
        ...promptLines,
        `HARD CONSTRAINT (MANDATORY): Your output "title" MUST keep these exact verified tokens verbatim: ${missingTokens.join(', ')}. Do not omit, abbreviate, or paraphrase them.`
      ].join('\n');
      let retryTitle = '';
      try {
        const retryRaw = await callGeminiWithKeyFailover(env, systemInstruction, retryPrompt, 'application/json');
        const retryCleaned = retryRaw.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
        const retryJson = JSON.parse(retryCleaned);
        if (retryJson && typeof retryJson.title === 'string' && retryJson.title.trim()) {
          retryTitle = normalizeListingTitleTokens(
            sanitizeNoEmDash(stripInternalTrackingNotes(retryJson.title.trim())),
            itemData
          );
          if (computeUtf16Length(retryTitle) > EBAY_FIELD_LIMITS.title) {
            retryTitle = clampEbayFieldValue('title', retryTitle).value || '';
          }
        }
      } catch (retryErr) {
        console.warn(JSON.stringify({
          event: 'full_optimize_title_retry_error',
          correlation_id: correlationId,
          outcome: 'fallback_kept_title',
          reason: retryErr?.message || 'retry_failed'
        }));
      }

      if (retryTitle) {
        const retryCheck = validateOptimizerTitle(trimmedTitle, retryTitle, optTitleRecord);
        if (retryCheck.ok) {
          merged.title = retryTitle;
          optTitleCheck = retryCheck;
          titleRetrySucceeded = true;
          if (normPlatform === 'ebay') merged.ebay_char_count = computeUtf16Length(merged.title);
          else if (normPlatform === 'facebook') merged.char_count = computeUtf16Length(merged.title);
          else merged.title_char_count = computeUtf16Length(merged.title);
          console.info(JSON.stringify({
            event: 'full_optimize_title_outcome',
            correlation_id: correlationId,
            outcome: 'retry_succeeded',
            restored_tokens: missingTokens
          }));
        } else {
          optTitleCheck = retryCheck;
        }
      }
    }

    if (!optTitleCheck.ok) {
      if (gracefulGuardFallback) {
        const noteMessage = formatOwnerTitleGuardNote(optTitleCheck);
        const outcome = optTitleCheck.code === 'TITLE_VERIFIED_TOKEN_MISSING'
          ? 'fallback_kept_title'
          : 'partial_diff_guard_note';
        merged.title = trimmedTitle || baseline.title;
        if (normPlatform === 'ebay') merged.ebay_char_count = computeUtf16Length(merged.title);
        else if (normPlatform === 'facebook') merged.char_count = computeUtf16Length(merged.title);
        else merged.title_char_count = computeUtf16Length(merged.title);
        titleKept = true;
        guardNotes.push({
          kind: outcome,
          message: sanitizeOwnerAiMessage(noteMessage)
        });
        console.info(JSON.stringify({
          event: 'full_optimize_title_outcome',
          correlation_id: correlationId,
          outcome,
          guard_code: optTitleCheck.code,
          dropped_tokens: optTitleCheck.dropped_tokens,
          invented_tokens: optTitleCheck.invented_tokens,
          note: noteMessage
        }));
      } else {
        throw Object.assign(new Error(optTitleCheck.error), {
          statusCode: 422,
          payload: {
            code: optTitleCheck.code,
            dropped_tokens: optTitleCheck.dropped_tokens,
            invented_tokens: optTitleCheck.invented_tokens,
            token_validation: optTitleCheck,
            baseline_title: baseline.title,
            quarantined_proposals: { title: merged.title }
          }
        });
      }
    }
  }

  // AI-008 Issue 4: Strip hologram-only COA inflation in generated HTML/plain text
  if (isHologramOnlyTier(canonAuthType)) {
    if (typeof merged.description_html === 'string') {
      merged.description_html = merged.description_html
        .replace(/\bCOA\s*\/\s*Tamper-Proof\s+Hologram\b/gi, 'Tamper-Proof Hologram')
        .replace(/\bCertificate\s+of\s+Authenticity\b/gi, 'Hologram Verification');
    }
    if (typeof merged.description_plain_text === 'string') {
      merged.description_plain_text = merged.description_plain_text
        .replace(/\bCOA\s*\/\s*Tamper-Proof\s+Hologram\b/gi, 'Tamper-Proof Hologram')
        .replace(/\bCertificate\s+of\s+Authenticity\b/gi, 'Hologram Verification');
    }
  }

  if (normPlatform === 'ebay' && typeof merged.description_html === 'string') {
    const sanitizedDescHtml = sanitizeListingHtml(merged.description_html);
    const descClamp = clampEbayFieldValue('offerListingDescription', sanitizedDescHtml);
    merged.description_html = descClamp.value;
    if (descClamp.clamped) {
      clampedFields.push({
        field: 'description_html',
        original_length: descClamp.original_length,
        clamped_length: descClamp.clamped_length,
        limit: descClamp.limit
      });
    }
  }

  const titleTokenDiff = analyzeTitleTokenChanges(trimmedTitle, merged.title, {
    cert_number: itemData.certNumber || itemData.cert_number || '',
    authenticator: itemData.authenticator || '',
    auth_type: itemData.authType || itemData.auth_type || '',
    size: itemData.size || '',
    inscription: itemData.inscription || '',
    framing_status: itemData.framingStatus || itemData.framing_status || '',
    album_title: itemData.albumTitle || itemData.album_title || '',
    item_subtype: itemData.itemSubtype || itemData.item_subtype || '',
    category: itemData.productType || itemData.category || '',
    signature_location: itemData.signatureLocation || itemData.signature_location || '',
    signed_surface: itemData.signedSurface || itemData.signed_surface || '',
    media_format: itemData.mediaFormat || itemData.media_format || '',
    specs: itemData.specs || null,
    athlete_person: itemData.athletePerson || itemData.athlete || itemData.athlete_person || '',
    team_or_band: itemData.teamOrBand || itemData.team_or_band || '',
    jersey_style: itemData.jerseyStyle || itemData.jersey_style || ''
  });
  const modelOutputHash = hashAiOutput(aiJson);

  const validation = validatePlatformPayload(normPlatform, merged, itemData);
  merged.validation_passed = validation.passed;

  return {
    success: true,
    platform: normPlatform,
    rules_version: '2026.1',
    payload: merged,
    validation,
    html: merged.description_html || '',
    ignored_out_of_scope_fields: ignoredOutOfScope,
    quarantined_fields: quarantinedFields,
    clamped_fields: clampedFields,
    semantic_warnings: semanticWarnings,
    title_token_diff: titleTokenDiff,
    guard_notes: guardNotes,
    title_kept: titleKept,
    title_retry_attempted: titleRetryAttempted,
    title_retry_succeeded: titleRetrySucceeded,
    correlation_id: correlationId,
    model_output_hash: modelOutputHash
  };
}

function buildItemContextLines(itemData = {}) {
  const cleanNotes = stripInternalTrackingNotes(String(itemData.notes || itemData.description || '').trim());
  const flags = detectItemVariantFlags(itemData, itemData);

  let specsText = '';
  if (typeof itemData.specs === 'string') {
    specsText = itemData.specs.trim();
  } else if (Array.isArray(itemData.specs)) {
    specsText = itemData.specs.map(s => (s?.label && s?.value ? `${s.label}: ${s.value}` : String(s))).join('\n');
  } else if (itemData.specs && typeof itemData.specs === 'object') {
    specsText = Object.entries(itemData.specs).map(([k, v]) => `${k}: ${v}`).join('\n');
  }

  let featuresText = '';
  if (typeof itemData.features === 'string') {
    featuresText = itemData.features.trim();
  } else if (Array.isArray(itemData.features)) {
    featuresText = itemData.features.map(f => String(f).trim()).filter(Boolean).join('\n');
  }

  const trimmedTitle = String(itemData.title || itemData.item_name || '').trim();
  const bundleSummary = Array.isArray(itemData.bundleItems) && itemData.bundleItems.length > 0
    ? itemData.bundleItems.map(b => b?.item_name || b).filter(Boolean).join('; ')
    : '';

  return [
    `Item Title: ${trimmedTitle || 'Authentic Item'}`,
    String(itemData.brand || '').trim() ? `Brand: ${String(itemData.brand).trim()}` : null,
    String(itemData.model || '').trim() ? `Model: ${String(itemData.model).trim()}` : null,
    String(itemData.productType || '').trim() ? `Product Type / Category: ${String(itemData.productType).trim()}` : null,
    String(itemData.itemType || '').trim() ? `Item Profile: ${String(itemData.itemType).trim()}` : null,
    String(itemData.athletePerson || itemData.athlete || '').trim() ? `Signer / Athlete / Artist: ${String(itemData.athletePerson || itemData.athlete).trim()}` : null,
    String(itemData.teamOrBand || '').trim() ? `Team / Band / Franchise: ${String(itemData.teamOrBand).trim()}` : null,
    String(itemData.inscription || '').trim() ? `Inscription: ${String(itemData.inscription).trim()}` : null,
    String(itemData.authenticator || '').trim() ? `Authentication: ${String(itemData.authenticator).trim()}${String(itemData.certNumber || '').trim() ? ` (Cert #${String(itemData.certNumber).trim()})` : ''}` : null,
    String(itemData.color || '').trim() ? `Color / Finish: ${String(itemData.color).trim()}` : null,
    String(itemData.condition || '').trim() ? `Condition: ${String(itemData.condition).trim()}` : null,
    (String(itemData.conditionHeader || '').trim() || String(itemData.conditionSubheader || '').trim())
      ? `Condition Notes: ${[String(itemData.conditionHeader || '').trim(), String(itemData.conditionSubheader || '').trim()].filter(Boolean).join(' : ')}`
      : null,
    String(itemData.size || '').trim() ? `Size: ${String(itemData.size).trim()}` : null,
    String(itemData.framingStatus || '').trim() ? `Display / Framing: ${String(itemData.framingStatus).trim()}${String(itemData.frameDimensions || '').trim() ? ` (${String(itemData.frameDimensions).trim()})` : ''}` : null,
    String(itemData.dimensions || '').trim() ? `Dimensions: ${String(itemData.dimensions).trim()}` : null,
    String(itemData.includedInSale || '').trim() ? `Included in Sale: ${String(itemData.includedInSale).trim()}` : null,
    bundleSummary ? `Bundled Items Included Together: ${bundleSummary}` : null,
    flags.isCustomJersey ? 'Variant Flag: Custom Stitched Collectible Jersey (never use official/authentic jersey or pro brand names)' : null,
    flags.isPickguardSignedGuitar ? 'Variant Flag: Signed Pickguard mounted to generic display acoustic guitar' : null,
    specsText ? `Current Specifications:\n${specsText}` : null,
    featuresText ? `Current Features:\n${featuresText}` : null,
    cleanNotes ? `Seller Notes / Raw Description:\n${cleanNotes}` : null
  ].filter(Boolean);
}

/**
 * Generates AI listing updates strictly bounded to the declared scope field set.
 * Enforces field-set isolation server-side via enforceAiScopeFields so out-of-scope
 * keys returned by the model are stripped and reported in ignored_out_of_scope_fields.
 */
export async function generateScopedAiListing(env, itemData = {}, scopeInput = '') {
  const scope = String(scopeInput || itemData.scope || '').trim().toLowerCase();
  if (!isValidAiScope(scope)) {
    throw Object.assign(
      new Error(`Invalid AI scope "${scope}". Allowed scopes: description_only, listing_copy, title_suggestions, full_optimize.`),
      { statusCode: 400 }
    );
  }

  const keys = resolveGeminiApiKeys(env);
  if (keys.length === 0) {
    throw Object.assign(new Error('AI generation service is not configured (missing GEMINI_API_KEY).'), { statusCode: 503 });
  }

  const trimmedTitle = String(itemData.title || itemData.item_name || '').trim();
  const trimmedNotes = String(itemData.notes || itemData.description || '').trim();
  if (!trimmedTitle && !trimmedNotes) {
    throw Object.assign(new Error('Item title or notes are required to generate AI listing details.'), { statusCode: 400 });
  }

  const normPlatform = String(itemData.platform || 'ebay').toLowerCase().trim();
  const safePlatform = SUPPORTED_PLATFORMS.includes(normPlatform) ? normPlatform : 'ebay';

  if (scope === AI_SCOPE_IDS.FULL_OPTIMIZE) {
    const correlationId = String(itemData._correlationId || makeCorrelationId());
    const res = await generateAiPlatformListing(env, {
      ...itemData,
      platform: safePlatform,
      _gracefulGuardFallback: true,
      _correlationId: correlationId
    });
    const p = res.payload || {};
    const rawProposed = {
      channel_title: p.title || '',
      platform_payload: p
    };
    if (safePlatform === 'facebook') {
      if (p.relist_title) rawProposed.relist_title = p.relist_title;
      if (Array.isArray(p.product_tags)) rawProposed.product_tags = p.product_tags;
    } else if (safePlatform === 'mercari') {
      if (Array.isArray(p.hashtags)) rawProposed.hashtags = p.hashtags;
    }
    if (p.description_html) rawProposed.description_html = p.description_html;
    if (p.insert_html) rawProposed.insert_html = p.insert_html;
    if (p.description_plain_text) rawProposed.description_plain_text = p.description_plain_text;

    const enforced = enforceAiScopeFields(AI_SCOPE_IDS.FULL_OPTIMIZE, rawProposed, {
      itemData,
      platform: safePlatform
    });
    const combinedIgnored = Array.from(new Set([
      ...(Array.isArray(res.ignored_out_of_scope_fields) ? res.ignored_out_of_scope_fields : []),
      ...(Array.isArray(enforced.ignored_out_of_scope_fields) ? enforced.ignored_out_of_scope_fields : [])
    ]));

    return {
      success: true,
      scope: enforced.scope,
      platform: safePlatform,
      rules_version: res.rules_version,
      allowed_fields: enforced.allowed_fields,
      proposed: enforced.proposed,
      payload: res.payload,
      validation: res.validation,
      ignored_out_of_scope_fields: combinedIgnored,
      clamped_fields: [
        ...(Array.isArray(res.clamped_fields) ? res.clamped_fields : []),
        ...(Array.isArray(enforced.clamped_fields) ? enforced.clamped_fields : [])
      ],
      semantic_warnings: Array.isArray(res.semantic_warnings) ? res.semantic_warnings : [],
      quarantined_fields: Array.isArray(res.quarantined_fields) ? res.quarantined_fields : [],
      guard_notes: Array.isArray(res.guard_notes) ? res.guard_notes : [],
      title_kept: Boolean(res.title_kept),
      title_retry_attempted: Boolean(res.title_retry_attempted),
      title_retry_succeeded: Boolean(res.title_retry_succeeded),
      correlation_id: res.correlation_id || correlationId,
      title_token_diff: res.title_token_diff || null,
      model_output_hash: res.model_output_hash || hashAiOutput(enforced.proposed)
    };
  }

  const userPrompt = buildItemContextLines(itemData).join('\n\n');
  let systemInstruction = '';

  if (scope === AI_SCOPE_IDS.DESCRIPTION_ONLY) {
    systemInstruction = [
      'You are an eBay listing copywriter for TechTrek Outpost.',
      'Generate ONLY buyer-facing description components as valid JSON.',
      buildEbayFieldLimitsPromptBlock(),
      'Return strictly this JSON shape and NO other keys:',
      '{',
      '  "condition_subheader": "concise single-line buyer-facing condition highlight",',
      '  "features": ["3 to 6 concise buyer-facing bullet highlights"],',
      '  "description": "clean 2 to 4 sentence buyer-facing description body"',
      '}',
      'Rules:',
      '1. NEVER include title, price, quantity, shipping, photos, category, condition label, specs, fitment, or item aspects.',
      '2. Non-duplication rule: condition_subheader is strictly a 1-sentence condition highlight; features are scannable bullets that do NOT repeat description or condition_subheader; description is a single 2 to 4 sentence overview that does NOT repeat condition_subheader or bullets.',
      '3. NEVER use em dashes or en dashes. Use hyphens (-), colons (:), or parentheses () only.',
      '4. NEVER include internal tracking numbers (Lot #, Item #, Order ID, ASIN, invoice numbers).',
      '5. For custom jerseys, never claim official/authentic jersey or pro brand names (Nike, Adidas, Fanatics, NFL, MLB, NBA, NHL, NCAA).',
      '6. Return ONLY raw valid JSON with no markdown fences.'
    ].join('\n');
  } else if (scope === AI_SCOPE_IDS.LISTING_COPY) {
    systemInstruction = [
      'You are an eBay listing copywriter for TechTrek Outpost.',
      'Generate buyer-facing description components plus specifications and compatibility lines as valid JSON.',
      buildEbayFieldLimitsPromptBlock(),
      'Return strictly this JSON shape and NO other keys:',
      '{',
      '  "condition_subheader": "concise single-line buyer-facing condition highlight",',
      '  "features": ["3 to 6 concise buyer-facing bullet highlights"],',
      '  "description": "clean 2 to 4 sentence buyer-facing description body",',
      '  "specs": { "Label": "Value" },',
      '  "compatibility": "automotive/powersports Model: Years lines only, or empty string"',
      '}',
      'Rules:',
      '1. NEVER include title, price, quantity, shipping, photos, category, condition label, or item aspects.',
      '2. Non-duplication rule: condition_subheader is strictly a 1-sentence condition highlight; features are scannable bullets that do NOT repeat description or condition_subheader; description is a single 2 to 4 sentence overview that does NOT repeat condition_subheader or bullets.',
      '3. Leave "compatibility" as "" for non-automotive/powersports items.',
      '4. NEVER use em dashes or en dashes. Use hyphens (-), colons (:), or parentheses () only.',
      '5. NEVER include internal tracking numbers (Lot #, Item #, Order ID, ASIN, invoice numbers).',
      '6. Return ONLY raw valid JSON with no markdown fences.'
    ].join('\n');
  } else if (scope === AI_SCOPE_IDS.TITLE_SUGGESTIONS) {
    systemInstruction = [
      'You are a multi-channel resale SEO copywriter for TechTrek Outpost.',
      'Generate up to 3 concise, policy-compliant title suggestions per channel as valid JSON.',
      buildEbayFieldLimitsPromptBlock(),
      'Return strictly this JSON shape and NO other keys:',
      '{',
      '  "channel_titles": {',
      '    "ebay": ["title 1", "title 2", "title 3"],',
      '    "facebook": ["title 1", "title 2", "title 3"],',
      '    "mercari": ["title 1", "title 2", "title 3"],',
      '    "whatnot": ["title 1", "title 2", "title 3"],',
      '    "reverb": ["title 1", "title 2", "title 3"]',
      '  }',
      '}',
      'Rules:',
      `1. Every title must be <= ${EBAY_FIELD_LIMITS.title} UTF-16 characters with zero em dashes, zero en dashes, and zero banned hype words.`,
      '2. NEVER include description, price, quantity, shipping, photos, specs, or aspects.',
      '3. NEVER include internal tracking numbers (Lot #, Item #, Order ID, ASIN).',
      '4. For custom jerseys, never include Nike, Adidas, Mitchell & Ness, Reebok, Fanatics, NFL, MLB, NBA, NHL, or NCAA.',
      '5. Return ONLY raw valid JSON with no markdown fences.'
    ].join('\n');
  }

  const rawText = await callGeminiWithKeyFailover(env, systemInstruction, userPrompt, 'application/json');
  const cleanedJsonText = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleanedJsonText);
  } catch {
    throw Object.assign(
      new Error(`AI returned an unreadable response for scope "${scope}". Please try again.`),
      { statusCode: 502 }
    );
  }

  const enforced = enforceAiScopeFields(scope, parsed, { itemData, platform: safePlatform });
  let specsNotices = [];
  const scopeQuarantined = [];
  if (scope === AI_SCOPE_IDS.LISTING_COPY && enforced.proposed.specs) {
    const canonSingle = canonicalizeSpecsSingleValue(enforced.proposed.specs, {
      cert_number: itemData.certNumber || itemData.cert_number || '',
      team_or_band: itemData.teamOrBand || itemData.team_or_band || '',
      athlete_person: itemData.athletePerson || itemData.athlete || itemData.athlete_person || '',
      brand: cleanBrandValue(itemData.brand || ''),
      item_condition: itemData.condition || itemData.item_condition || ''
    });
    enforced.proposed.specs = canonSingle.specs;
    specsNotices = canonSingle.notices;
    scopeQuarantined.push(...canonSingle.quarantined);
  }

  // AI-008 Issue 5: strip/quarantine unsupported sealed claims in scoped outputs
  const sealedCtxScope = {
    item: itemData,
    attrs: itemData,
    photoEvidence: itemData.photo_evidence || itemData.photoEvidence || {},
    inspectedPhotoTypes: itemData.inspected_photo_types || itemData.coverage?.inspected_photo_types || [],
    condition: itemData.condition || itemData.item_condition || ''
  };
  for (const fieldName of ['condition_subheader', 'description', 'features']) {
    if (typeof enforced.proposed[fieldName] === 'string' && containsUnsupportedSealedClaim(enforced.proposed[fieldName], sealedCtxScope)) {
      scopeQuarantined.push({
        field: fieldName,
        proposed_value: enforced.proposed[fieldName],
        record_value: '',
        reason_code: 'SEALED_CLAIM_WITHOUT_EVIDENCE',
        severity: 'warning',
        message: `Removed unsupported sealed claim from ${fieldName}.`,
        requires_manual_review: true
      });
      enforced.proposed[fieldName] = stripSealedClaims(enforced.proposed[fieldName]);
    }
  }

  let titleTokenDiffs = null;
  let rejectedTitleCandidates = null;
  // Deterministic backfill for title_suggestions so every channel shows 2-3 valid <=80 char options
  if (scope === AI_SCOPE_IDS.TITLE_SUGGESTIONS) {
    const channelTitles = enforced.proposed.channel_titles || {};
    const ebayVars = buildEbayTitleVariations(itemData, itemData).map(v => v.title).filter(Boolean);
    const flagsScope = detectItemVariantFlags(itemData, itemData);
    const titleGuardRec = {
      cert_number: itemData.certNumber || itemData.cert_number || '',
      authenticator: itemData.authenticator || '',
      auth_type: itemData.authType || itemData.auth_type || '',
      size: itemData.size || '',
      dimensions: itemData.dimensions || '',
      inscription: itemData.inscription || '',
      is_custom_jersey: Boolean(flagsScope.isCustomJersey || itemData.is_custom_jersey || itemData.isCustomJersey),
      jersey_style: itemData.jerseyStyle || itemData.jersey_style || '',
      item_subtype: itemData.itemSubtype || itemData.item_subtype || '',
      media_format: itemData.mediaFormat || itemData.media_format || '',
      team_or_band: itemData.teamOrBand || itemData.team_or_band || '',
      color: itemData.color || '',
      parallel_serial: itemData.parallelSerial || itemData.parallel_serial || ''
    };
    titleTokenDiffs = {};
    rejectedTitleCandidates = {};
    for (const ch of SUPPORTED_PLATFORMS) {
      const rawExisting = Array.isArray(channelTitles[ch]) ? [...channelTitles[ch]] : [];
      const existing = [];
      rejectedTitleCandidates[ch] = [];
      for (const cand of rawExisting) {
        const chk = validateOptimizerTitle(trimmedTitle, cand, titleGuardRec);
        if (!chk.ok) {
          rejectedTitleCandidates[ch].push({ title: cand, code: chk.code, error: chk.error });
          scopeQuarantined.push({
            field: `channel_titles.${ch}`,
            proposed_value: cand,
            record_value: trimmedTitle,
            reason_code: chk.code,
            severity: 'warning',
            message: chk.error,
            requires_manual_review: true
          });
        } else {
          existing.push(cand);
        }
      }
      if (existing.length < 2) {
        const fallbacks = ch === 'ebay'
          ? ebayVars
          : [buildPlatformTitle(ch, itemData, itemData), ...ebayVars];
        for (const fb of fallbacks) {
          const clean = sanitizeNoEmDash(stripInternalTrackingNotes(String(fb || ''))).trim();
          if (!clean || computeUtf16Length(clean) > 80) continue;
          if (!validateOptimizerTitle(trimmedTitle, clean, titleGuardRec).ok) continue;
          if (!existing.some(t => t.toLowerCase() === clean.toLowerCase())) {
            existing.push(clean);
          }
          if (existing.length >= 3) break;
        }
      }
      channelTitles[ch] = existing.slice(0, 3);
      titleTokenDiffs[ch] = channelTitles[ch].map(cand => ({
        title: cand,
        ...analyzeTitleTokenChanges(trimmedTitle, cand, {
          ...titleGuardRec,
          framing_status: itemData.framingStatus || itemData.framing_status || '',
          album_title: itemData.albumTitle || itemData.album_title || '',
          category: itemData.productType || itemData.category || '',
          signature_location: itemData.signatureLocation || itemData.signature_location || '',
          signed_surface: itemData.signedSurface || itemData.signed_surface || '',
          specs: itemData.specs || null,
          athlete_person: itemData.athletePerson || itemData.athlete || itemData.athlete_person || ''
        })
      }));
    }
    enforced.proposed.channel_titles = channelTitles;
  }

  return {
    success: true,
    scope: enforced.scope,
    platform: safePlatform,
    allowed_fields: enforced.allowed_fields,
    proposed: enforced.proposed,
    ignored_out_of_scope_fields: enforced.ignored_out_of_scope_fields,
    quarantined_fields: scopeQuarantined,
    clamped_fields: Array.isArray(enforced.clamped_fields) ? enforced.clamped_fields : [],
    specs_notices: specsNotices,
    ...(titleTokenDiffs ? { title_token_diffs: titleTokenDiffs } : {}),
    ...(rejectedTitleCandidates ? { rejected_candidates: rejectedTitleCandidates } : {}),
    model_output_hash: hashAiOutput(parsed)
  };
}

const ALLOWED_VISION_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif'
]);
const MAX_VISION_IMAGES = PHOTO_INTERPRETATION_CAP;
const MAX_IMAGE_BASE64_CHARS = 4000000;

function sanitizeVisionValue(val) {
  if (typeof val === 'string') {
    return sanitizeNoEmDash(stripInternalTrackingNotes(val)).trim();
  }
  return val;
}

const MAX_REMOTE_IMAGE_BYTES = 2600000;

function isSafeHttpsImageUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Fetches public Pristine Auction lot HTML on a best-effort basis without
 * bypassing any bot protection. Fails closed immediately on 403/503 or
 * Cloudflare challenge pages so the client falls back cleanly to Smart Paste.
 */
export async function fetchPristineLotMetadata(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!isAllowedPristineUrl(trimmed)) {
    throw Object.assign(new Error('Only pristineauction.com URLs are allowed.'), { statusCode: 400 });
  }
  const canonicalUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const res = await fetchWithTimeout(canonicalUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'Accept': 'text/html,application/xhtml+xml'
      }
    }, 15000);
    const html = await res.text().catch(() => '');
    const isChallenge = !res.ok ||
      /(?:just a moment\.\.\.|verify you are human|_cf_chl_opt|cf-turnstile|enable javascript and cookies)/i.test(html);
    if (isChallenge || !html || html.length < 200) {
      return {
        success: true,
        blocked: true,
        status: res.status || 403,
        url: canonicalUrl,
        error: 'Pristine Auction requested human browser verification. Copy the open Pristine tab (Ctrl+A, Ctrl+C) into Smart Paste below to pull photos & Cert #.'
      };
    }
    return {
      success: true,
      blocked: false,
      url: canonicalUrl,
      html: html.slice(0, 350000)
    };
  } catch (err) {
    return {
      success: true,
      blocked: true,
      url: canonicalUrl,
      error: err?.isTimeout
        ? 'Pristine Auction lookup timed out after 15s. Use Smart Paste (Ctrl+A, Ctrl+C, Ctrl+V) from your open Pristine tab.'
        : 'Could not read Pristine page directly. Use Smart Paste (Ctrl+A, Ctrl+C, Ctrl+V) from your open Pristine tab.'
    };
  }
}

/**
 * Uses Gemini multimodal vision to interpret 1 to 3 dropped item photos
 * or safe HTTPS image URLs into structured Outpost listing fields.
 *
 * @param {object} env
 * @param {object} payload
 * @returns {Promise<{ success: boolean, extracted: object, images_analyzed: number, rules_version: string }>}
 */
export async function extractItemDetailsFromPhotos(env, payload = {}) {
  const keys = resolveGeminiApiKeys(env);
  if (keys.length === 0) {
    throw Object.assign(new Error('AI generation service is not configured (missing GEMINI_API_KEY).'), { statusCode: 503 });
  }

  const rawImages = Array.isArray(payload?.images) ? payload.images : [];
  const rawImageUrls = Array.isArray(payload?.imageUrls)
    ? payload.imageUrls.map(u => String(u || '').trim()).filter(Boolean)
    : [];
  const totalAvailableImages = Math.max(
    Number(payload?.totalAvailableImages) || 0,
    rawImages.length + rawImageUrls.length
  );

  if (rawImages.length === 0 && rawImageUrls.length === 0) {
    throw Object.assign(
      new Error(`Please provide between 1 and ${MAX_VISION_IMAGES} photos to analyze.`),
      { statusCode: 400 }
    );
  }
  if (rawImages.length > MAX_VISION_IMAGES) {
    throw Object.assign(
      new Error(`Please provide between 1 and ${MAX_VISION_IMAGES} photos to analyze.`),
      { statusCode: 400 }
    );
  }

  const validImages = [];
  for (let i = 0; i < rawImages.length; i++) {
    const img = rawImages[i] || {};
    let mimeType = String(img.mimeType || img.mime_type || 'image/jpeg').toLowerCase().trim();
    let data = String(img.data || img.base64 || '').trim();
    const dataUrlMatch = data.match(/^data:([^;]+);base64,([\s\S]+)$/i);
    if (dataUrlMatch) {
      mimeType = dataUrlMatch[1].toLowerCase().trim();
      data = dataUrlMatch[2].trim();
    }
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    if (!ALLOWED_VISION_MIME_TYPES.has(mimeType)) {
      throw Object.assign(
        new Error(`Unsupported image format (${mimeType}) on photo ${i + 1}. Use JPEG, PNG, WEBP, or GIF.`),
        { statusCode: 400 }
      );
    }
    if (!data || data.length > MAX_IMAGE_BASE64_CHARS || !/^[A-Za-z0-9+/=\s]+$/.test(data)) {
      throw Object.assign(
        new Error(`Photo ${i + 1} is empty, corrupt, or exceeds the 3 MB encoded size limit.`),
        { statusCode: 400 }
      );
    }
    validImages.push({
      mimeType,
      data: data.replace(/\s+/g, '')
    });
  }

  const prioritizedUrls = prioritizeGalleryPhotos(
    rawImageUrls,
    Math.max(0, MAX_VISION_IMAGES - validImages.length)
  );
  for (const imgUrl of prioritizedUrls.selected) {
    if (validImages.length >= MAX_VISION_IMAGES) break;
    if (!isSafeHttpsImageUrl(imgUrl)) continue;
    try {
      const res = await fetchWithTimeout(imgUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'Accept': 'image/*' }
      }, 10000);
      if (!res.ok) continue;
      let cType = String(res.headers.get('content-type') || '').split(';')[0].toLowerCase().trim();
      if (cType === 'image/jpg') cType = 'image/jpeg';
      if (!ALLOWED_VISION_MIME_TYPES.has(cType)) continue;
      const buf = await res.arrayBuffer();
      if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_REMOTE_IMAGE_BYTES) continue;
      validImages.push({
        mimeType: cType,
        data: arrayBufferToBase64(buf)
      });
    } catch (_) {
      // Skip unreadable CDN URL cleanly
    }
  }

  if (validImages.length === 0) {
    throw Object.assign(
      new Error('Could not read photo bytes from that URL (CDN blocked direct fetch). Download or copy/paste the image into the dropzone above.'),
      { statusCode: 422 }
    );
  }

  const presets = getExtractionPresetLists();
  const profileCatalogText = ITEM_TYPE_IDS
    .map(id => {
      const prof = ITEM_TYPE_PROFILES[id];
      const cats = prof.categories.length > 0 ? ` [examples: ${prof.categories.slice(0, 5).join(', ')}]` : '';
      return `- "${id}" (${prof.label})${cats}`;
    })
    .join('\n');

  const presetCatalogText = [
    `Allowed categories: ${presets.categories.join(' | ')}`,
    `Allowed ink_color: ${presets.inkColors.join(' | ')}`,
    `Allowed signature_location / signed_surface: ${presets.signatureLocations.join(' | ')}`,
    `Allowed color: ${presets.itemColors.join(' | ')}`,
    `Allowed authenticators: ${presets.authenticators.join(' | ')}`,
    `Allowed auth_type: ${presets.authTypes.join(' | ')}`,
    `Allowed jersey_style: ${presets.jerseyStyles.join(' | ')}`,
    `Allowed photo dimensions: ${presets.photoDimensions.join(' | ')}`,
    `Allowed photo_finish: ${presets.photoFinishes.join(' | ')}`,
    `Allowed guitar_type: ${presets.guitarTypes.join(' | ')}`,
    `Allowed framing_status: ${presets.framingStatuses.join(' | ')}`,
    `Allowed condition: ${presets.itemConditions.join(' | ')}`
  ].join('\n');

  const systemInstruction = [
    'You are an expert resale inventory appraiser and cataloging specialist for TechTrek Outpost.',
    `Analyze ALL provided item photographs (up to ${MAX_VISION_IMAGES}) carefully and extract accurate, grounded product details strictly from visual evidence.`,
    'Prioritize inspecting: auth sticker/COA close-ups, size tags, signature close-ups, front, and back views.',
    buildEbayFieldLimitsPromptBlock(),
    'Rules:',
    '1. Do NOT invent cert numbers, brands, sizes, or vehicle fitments unless clearly visible in the photos or existing seller hint.',
    '2. Choose the single best matching "item_type" ID from this exact catalog:\n' + profileCatalogText,
    '3. Snap dropdown values to these canonical Outpost presets whenever applicable:\n' + presetCatalogText,
    '4. Strict Punctuation Rule: NEVER use em dashes or en dashes anywhere. Use hyphens (-), colons (:), or parentheses () only.',
    '5. Custom Jersey Anti-Spoofing: If a jersey has no official Nike/Adidas/Mitchell & Ness/Fanatics/NFL/NBA/MLB brand tag visible, leave brand empty (""), set jersey_style to "Custom Stitched", and is_custom_jersey to true. Never output placeholder brand values like "Unbranded", "Unknown", or "N/A".',
    '6. Set "is_wearable" true ONLY for wearable apparel/footwear items (never for mini helmets, balls, guitars, cards, Funko Pops, or photos).',
    '7. Set "compatibility" ONLY for automotive/powersports parts with visible fitment text/charts; leave empty string "" for all other items.',
    '8. If a signature or COA hologram is clearly visible on any item (even a hat, Funko Pop, or retail product), populate athlete, authenticator, cert_number, ink_color, and signature_location and set "is_signed_detected": true.',
    '9. MANDATORY Visual Memorabilia Specifics: Whenever inspecting photos of a helmet, mini helmet, ball, jersey, hat, photo, Funko Pop, card, or instrument, inspect the item visually and populate:',
    '   - "color": primary base color of the item shell/fabric/body from Allowed color (e.g. Navy, Black, White, Red, Chrome). Never leave blank when visible in the photo.',
    '   - "ink_color": marker/pen color of any visible handwritten signature from Allowed ink_color (e.g. Silver Paint Pen, Gold Paint Pen, Black Sharpie, Blue Sharpie, White Paint Pen).',
    '   - "signature_location" and "signed_surface": exact spot where the autograph is placed from Allowed signature_location (e.g. Side Panel, Crown, Front Panel, Sweet Spot, Number, Pickguard, CD Insert, Album Cover). Use "CD Insert" (not "Album Cover") when the signature is on a CD insert.',
    '   - "inscription": carefully read and transcribe ALL visible handwritten inscription text near/below the signature(s) (e.g. "HOF 98", "SB XX", "#54", "MVP"); separate multiple inscriptions with " / " or use "" only if no inscription is present.',
    '   - Vague dimensions & evidence: NEVER output vague dimension placeholders ("Custom", "Custom Display", "N/A", "Unknown"); leave blank if not measured. NEVER claim "Jewel Case", "Box", or "Case" unless clearly visible in the photos. NEVER write "Ready to hang" if the back photo shows an easel stand.',
    '10. Return ONLY valid JSON matching this schema:',
    '{',
    '  "item_type": "string (exact ID from catalog)",',
    '  "title": "string (clean SEO title <= 80 chars, no emojis, no hype words)",',
    '  "category": "string (exact match from Allowed categories)",',
    '  "product_type": "string (same as category)",',
    '  "item_subtype": "string (concise subtype, e.g. Riddell Speed Mini, Custom Stitched, 8x10 Photo)",',
    '  "brand": "string",',
    '  "model": "string",',
    '  "equipment_model": "string (for sports gear, e.g. OMLB, Riddell Speed Mini Helmet)",',
    '  "condition": "exact value from Allowed condition",',
    '  "condition_header": "string (short uppercase banner, e.g. AUTHENTIC HAND-SIGNED COLLECTIBLE or NEW IN BOX; NEVER output SEALED unless unbroken factory seal/shrink-wrap is clearly visible)",',
    '  "condition_subheader": "string (concise visible condition observations)",',
    '  "condition_notes": "string (clear visible condition observations for buyers)",',
    '  "is_signed_detected": boolean,',
    '  "athlete": "string (signer or athlete/artist name if signed/memorabilia, else empty)",',
    '  "team_or_band": "string (team, band, or franchise if applicable)",',
    '  "sport_genre": "string (sport, music genre, or domain)",',
    '  "authenticator": "string (exact value from Allowed authenticators, or empty)",',
    '  "auth_type": "string (exact value from Allowed auth_type if visible on COA/sticker, else empty)",',
    '  "cert_number": "string (exact sticker/COA cert code if clearly readable, else empty)",',
    '  "inscription": "string (exact visible handwritten quote/inscription if any, else empty)",',
    '  "ink_color": "string (exact value from Allowed ink_color if signature visible, else empty)",',
    '  "signature_location": "string (exact value from Allowed signature_location if signature visible, else empty)",',
    '  "signed_surface": "string (surface signed, e.g. Pickguard, Guitar Body, Number, Sweet Spot)",',
    '  "size": "string (garment/shoe size if clearly visible on tag, else empty)",',
    '  "jersey_style": "string (exact value from Allowed jersey_style for jerseys, else empty)",',
    '  "colorway": "string (jersey uniform variant, e.g. Home White, Black Alternate)",',
    '  "jersey_number": "string (jersey number if visible, else empty)",',
    '  "guitar_type": "string (exact value from Allowed guitar_type for instruments, else empty)",',
    '  "instrument_finish": "string (e.g. Sunburst, Gloss Black)",',
    '  "media_format": "string (for CD/vinyl/album flats, else empty)",',
    '  "album_title": "string (for music media, else empty)",',
    '  "media_included": boolean,',
    '  "photo_finish": "string (exact value from Allowed photo_finish for photos, else empty)",',
    '  "framing_status": "string (exact value from Allowed framing_status if framed/cased, else empty)",',
    '  "frame_dimensions": "string (outer frame size if framed and visible, else empty)",',
    '  "case_included": boolean,',
    '  "card_year": "string",',
    '  "card_set": "string",',
    '  "card_number": "string",',
    '  "parallel_serial": "string",',
    '  "card_grade": "string",',
    '  "auto_grade": "string",',
    '  "is_wearable": boolean,',
    '  "is_custom_jersey": boolean,',
    '  "is_pickguard_guitar": boolean,',
    '  "upc": "string (exact barcode digits if clearly readable, else empty)",',
    '  "color": "string (exact value from Allowed color)",',
    '  "dimensions": "string",',
    '  "features": ["3 to 6 concise bullet highlights based on visible details"],',
    '  "specs": { "Key": "Value" },',
    '  "compatibility": "string (automotive Model: Years lines only, else empty)",',
    '  "included_in_sale": "string (what is pictured and included)",',
    '  "description": "string (clean 2 to 3 sentence buyer-facing summary)",',
    '  "confidence_notes": "string (brief note on what labels/stickers were read clearly vs unclear)",',
    '  "photo_types": ["tag per photo in order, e.g. front, back, auth_sticker, coa, size_tag, signature_closeup, detail"],',
    '  "auth_photo_inspected": boolean,',
    '  "field_confidence": { "cert_number": "high|medium|low", "team_or_band": "high|medium|low", "item_condition": "high|medium|low", "ink_color": "high|medium|low", "signature_location": "high|medium|low" },',
    '  "photo_evidence": { "cert_number": "short note naming which photo number showed the value" }',
    '}'
  ].join('\n');

  const existingHint = [
    payload?.existingTitle ? `Existing draft title hint: ${sanitizeVisionValue(payload.existingTitle)}` : null,
    payload?.existingCategory ? `Existing category hint: ${sanitizeVisionValue(payload.existingCategory)}` : null
  ].filter(Boolean).join('\n');

  const userParts = [
    {
      text: [
        `Inspect these ${validImages.length} item photo(s) thoroughly (look closely at the item base color, signature ink/pen color, exact signature placement, handwritten inscriptions, labels, tags, barcodes, COA stickers, holograms, and condition).`,
        existingHint || null,
        'Return only the extracted JSON object.'
      ].filter(Boolean).join('\n\n')
    },
    ...validImages.map(img => ({
      inlineData: {
        mimeType: img.mimeType,
        data: img.data
      }
    }))
  ];

  const rawText = await callGeminiWithKeyFailover(env, systemInstruction, userParts, 'application/json');
  const cleanedJsonText = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleanedJsonText);
  } catch (parseErr) {
    throw Object.assign(
      new Error('AI returned an unreadable photo extraction payload. Please try clearer photos or retry.'),
      { statusCode: 502 }
    );
  }

  const visionClampedFields = [];
  const rawCategory = sanitizeVisionValue(parsed.category || parsed.product_type || payload?.existingCategory || '');
  const titleClamp = clampEbayFieldValue('title', sanitizeVisionValue(parsed.title || ''));
  if (titleClamp.clamped) {
    visionClampedFields.push({ field: 'title', original_length: titleClamp.original_length, clamped_length: titleClamp.clamped_length, limit: titleClamp.limit });
  }
  const rawTitle = titleClamp.value;
  const condClamp = clampEbayFieldValue('conditionDescription', sanitizeVisionValue(String(parsed.condition_notes || parsed.condition_subheader || '')));
  if (condClamp.clamped) {
    visionClampedFields.push({ field: 'condition_notes', original_length: condClamp.original_length, clamped_length: condClamp.clamped_length, limit: condClamp.limit });
  }
  const rawSpecsCheck = validateAspectSemantics(
    parsed.specs && typeof parsed.specs === 'object' ? parsed.specs : {},
    { category: rawCategory, sport_genre: parsed.sport_genre, item_name: rawTitle, item_type: parsed.item_type, brand: parsed.brand },
    { team_or_band: parsed.team_or_band }
  );
  const specsClamp = clampEbayAspects(rawSpecsCheck.sanitizedAspects, { arrayValues: false });
  for (const cf of specsClamp.clamped_fields) visionClampedFields.push(cf);

  const fieldConfidence = (parsed.field_confidence && typeof parsed.field_confidence === 'object' && !Array.isArray(parsed.field_confidence))
    ? parsed.field_confidence
    : {};
  const photoEvidence = (parsed.photo_evidence && typeof parsed.photo_evidence === 'object' && !Array.isArray(parsed.photo_evidence))
    ? parsed.photo_evidence
    : {};
  const certEvidenceText = String(photoEvidence?.cert_number || '').trim();
  const certEvidenceRefutesAuth = /\b(?:not\s+visible|not\s+shown|not\s+pictured|cannot\s+read|unreadable|no\s+auth|missing\s+sticker|front\s+only|partially\s+visible|cut\s+off|blurry)\b/i.test(certEvidenceText);
  const coverage = summarizePhotoCoverage({
    totalAvailable: totalAvailableImages,
    inspectedCount: validImages.length,
    cap: MAX_VISION_IMAGES,
    photoTypes: Array.isArray(parsed.photo_types) ? parsed.photo_types : [],
    authPhotoInspected: certEvidenceRefutesAuth
      ? false
      : (typeof parsed.auth_photo_inspected === 'boolean' ? parsed.auth_photo_inspected : undefined)
  });

  const certFillBlocked = !coverage.auth_photo_inspected;
  const modelOutputHash = hashAiOutput(parsed);
  const quarantinedFields = [];
  const pushQ = (field, proposedValue, recordValue, reasonCode, message, evidence = null) => {
    if (quarantinedFields.some(q => q.field === field && q.reason_code === reasonCode)) return;
    quarantinedFields.push({
      field,
      proposed_value: proposedValue,
      record_value: recordValue,
      reason_code: reasonCode,
      severity: 'warning',
      message,
      evidence,
      requires_manual_review: true
    });
  };

  // AI-008 Issue 3: Auth-photo + exact-match verification gating & OCR leakage stripping across ALL fields
  const existingRec = (payload?.existingRecord && typeof payload.existingRecord === 'object')
    ? payload.existingRecord
    : {};
  const existingCert = String(existingRec.cert_number || '').trim();
  const existingAthlete = String(existingRec.athlete_person || existingRec.athlete || '').trim();
  const proposedAthlete = String(parsed.athlete || parsed.athlete_person || '').trim();
  const nameOcrCheck = (existingAthlete && proposedAthlete)
    ? isNearMissOcr(existingAthlete, proposedAthlete, 'athlete_person')
    : { nearMiss: false };
  const certOcrCheck = (existingCert && parsed.cert_number)
    ? isNearMissOcr(existingCert, String(parsed.cert_number), 'cert_number')
    : { nearMiss: false };
  const certMismatch = Boolean(
    existingCert && parsed.cert_number &&
    existingCert.replace(/^#/, '').toUpperCase() !== String(parsed.cert_number).replace(/^#/, '').toUpperCase()
  );
  const certWithheld = Boolean(
    certFillBlocked ||
    certMismatch ||
    certOcrCheck.nearMiss ||
    nameOcrCheck.nearMiss ||
    (coverage.auth_photo_claim_rejected && Boolean(parsed.cert_number))
  );
  const verificationEligible = isCertVerificationEligible({
    record: existingRec,
    coverage,
    extractedCert: parsed.cert_number || '',
    certWithheld,
    nameMismatch: nameOcrCheck.nearMiss
  });
  const effectiveCert = certWithheld ? '' : (parsed.cert_number || '');
  const allowedCertTokens = verificationEligible && existingCert ? [existingCert] : (verificationEligible && effectiveCert ? [effectiveCert] : []);

  if (certFillBlocked || coverage.auth_photo_claim_rejected) {
    pushQ(
      'cert_number',
      String(parsed.cert_number || ''),
      existingCert,
      'AUTH_PHOTO_UNINSPECTED',
      coverage.auth_photo_claim_rejected
        ? 'Auth photo inspection claim rejected by server gate (no auth/COA/sticker photo inspected); cert fields withheld.'
        : 'Auth sticker/COA photo was not inspected; cert fields withheld.',
      photoEvidence?.cert_number || null
    );
  }
  if (certMismatch || certOcrCheck.nearMiss) {
    pushQ('cert_number', String(parsed.cert_number), existingCert, 'CERT_OCR_MISMATCH', certOcrCheck.reason || `Cert mismatch ("${parsed.cert_number}" vs "${existingCert}").`, photoEvidence?.cert_number || null);
  }
  if (nameOcrCheck.nearMiss) {
    pushQ('athlete_person', proposedAthlete, existingAthlete, 'NAME_OCR_MISMATCH', nameOcrCheck.reason || `Signer name OCR mismatch ("${proposedAthlete}" vs "${existingAthlete}").`, photoEvidence?.athlete || photoEvidence?.athlete_person || null);
  }

  // Strip unverified cert-like tokens, carrier tracking IDs, and unsupported verification claims from free-text fields
  const cleanVisionText = (val) => {
    const base = stripUnverifiedCertAndTrackingTokens(String(val || ''), allowedCertTokens);
    return verificationEligible ? base : stripVerificationClaims(base);
  };
  let scrubbedTitle = cleanVisionText(rawTitle);
  let scrubbedDescription = cleanVisionText(parsed.description || '');
  let scrubbedCondHeader = cleanVisionText(parsed.condition_header || '');
  let scrubbedCondSubheader = cleanVisionText(parsed.condition_subheader || '');
  let scrubbedCondNotes = cleanVisionText(condClamp.value || '');
  const scrubbedFeatures = Array.isArray(parsed.features)
    ? parsed.features.map(f => cleanVisionText(f)).filter(Boolean)
    : [];

  // AI-008 Issue 5: Gate sealed claims on canonical New condition + unbroken packaging evidence
  const sealedCtxVision = {
    item: { ...existingRec, item_condition: parsed.condition || existingRec.item_condition || '' },
    attrs: existingRec,
    photoEvidence,
    inspectedPhotoTypes: coverage.inspected_photo_types,
    condition: parsed.condition || existingRec.item_condition || ''
  };
  const scrubSealedField = (fieldName, val) => {
    if (val && containsUnsupportedSealedClaim(val, sealedCtxVision)) {
      pushQ(fieldName, val, '', 'SEALED_CLAIM_WITHOUT_EVIDENCE', `Removed unsupported sealed claim from ${fieldName} (requires New condition and unbroken packaging evidence).`);
      return stripSealedClaims(val);
    }
    return val;
  };
  scrubbedTitle = scrubSealedField('title', scrubbedTitle);
  scrubbedDescription = scrubSealedField('description', scrubbedDescription);
  scrubbedCondHeader = scrubSealedField('condition_header', scrubbedCondHeader);
  scrubbedCondSubheader = scrubSealedField('condition_subheader', scrubbedCondSubheader);
  scrubbedCondNotes = scrubSealedField('condition_notes', scrubbedCondNotes);

  // AI-008 Issue 2: Enforce canonical single-value specs and scrub unverified cert tokens from spec values
  const specsCleanInput = {};
  for (const [k, v] of Object.entries(specsClamp.aspects || {})) {
    specsCleanInput[k] = cleanVisionText(v);
  }
  const canonSpecsCheck = canonicalizeSpecsSingleValue(specsCleanInput, {
    cert_number: existingCert || effectiveCert,
    team_or_band: existingRec.team_or_band || parsed.team_or_band || '',
    athlete_person: existingAthlete || proposedAthlete,
    brand: cleanBrandValue(existingRec.brand || parsed.brand || ''),
    item_condition: existingRec.item_condition || parsed.condition || ''
  });
  quarantinedFields.push(...canonSpecsCheck.quarantined);

  const cleanedMediaFormat = (parsed.media_format && isContainerClaim(parsed.media_format) && !hasContainerPhotoEvidence(parsed.media_format, photoEvidence, coverage.inspected_photo_types))
    ? ''
    : parsed.media_format;
  const cleanedCaseIncluded = parsed.case_included
    ? hasContainerPhotoEvidence('case', photoEvidence, coverage.inspected_photo_types)
    : false;
  const sigContext = {
    specs: canonSpecsCheck.entries,
    item_subtype: parsed.item_subtype,
    category: rawCategory,
    title: scrubbedTitle,
    media_format: cleanedMediaFormat
  };
  const derivedSigLoc = deriveSignatureLocationFromItemType(parsed.signature_location, sigContext);
  const derivedSignedSurface = deriveSignatureLocationFromItemType(parsed.signed_surface || derivedSigLoc, sigContext);

  // AI-008 Issue 15: Strip/quarantine ink_brand and ink_color inferred without signature photo evidence
  const sigPhotoInspected = coverage.inspected_photo_types.some(t => /(sig|signature|auto|autograph|inscription|close[-_ ]?up|ink|pen)/i.test(t));
  let cleanedInkBrand = parsed.ink_brand || '';
  if (cleanedInkBrand && isInkBrandInferredWithoutEvidence(cleanedInkBrand, photoEvidence, sigPhotoInspected)) {
    pushQ('ink_brand', String(cleanedInkBrand), String(existingRec.ink_brand || ''), 'INK_BRAND_UNSUPPORTED', `Ink brand "${cleanedInkBrand}" lacked explicit signature photo evidence and was withheld.`, photoEvidence?.ink_brand || null);
    cleanedInkBrand = '';
  }
  if (isInkChangeCaseOnly(existingRec.ink_brand, cleanedInkBrand)) {
    cleanedInkBrand = existingRec.ink_brand;
  }
  let cleanedInkColor = parsed.ink_color || '';
  if (cleanedInkColor && isInkColorInferredWithoutEvidence(cleanedInkColor, photoEvidence, sigPhotoInspected)) {
    pushQ('ink_color', String(cleanedInkColor), String(existingRec.ink_color || ''), 'INK_COLOR_UNSUPPORTED', `Ink color "${cleanedInkColor}" lacked explicit signature photo evidence and was withheld.`, photoEvidence?.ink_color || null);
    cleanedInkColor = '';
  }
  if (isInkChangeCaseOnly(existingRec.ink_color, cleanedInkColor)) {
    cleanedInkColor = existingRec.ink_color;
  }

  const extracted = normalizeExtractedItemPayload({
    ...parsed,
    brand: cleanBrandValue(parsed.brand),
    ink_brand: cleanedInkBrand,
    ink_color: cleanedInkColor,
    cert_number: effectiveCert,
    cert_verification_url: certWithheld ? '' : parsed.cert_verification_url,
    auth_type: certWithheld ? '' : parsed.auth_type,
    authenticator: certWithheld ? '' : parsed.authenticator,
    title: scrubbedTitle,
    description: scrubbedDescription,
    condition_header: scrubbedCondHeader,
    condition_subheader: scrubbedCondSubheader,
    features: scrubbedFeatures,
    category: rawCategory,
    product_type: rawCategory,
    dimensions: cleanDimensionValue(parsed.dimensions),
    frame_dimensions: cleanDimensionValue(parsed.frame_dimensions),
    media_format: cleanedMediaFormat,
    case_included: cleanedCaseIncluded,
    signature_location: derivedSigLoc,
    signed_surface: derivedSignedSurface,
    condition_notes: scrubbedCondNotes,
    specs: canonSpecsCheck.entries
  });
  extracted.coverage = coverage;
  extracted.field_confidence = fieldConfidence;
  extracted.photo_evidence = photoEvidence;
  extracted.cert_fill_blocked = certFillBlocked;
  extracted.cert_withheld = certWithheld;
  extracted.verification_eligible = verificationEligible;
  extracted.quarantined_fields = quarantinedFields;
  extracted.model_output_hash = modelOutputHash;
  extracted.semantic_warnings = rawSpecsCheck.warnings;

  const conflictReport = (payload?.existingRecord && typeof payload.existingRecord === 'object')
    ? evaluateExtractionConflicts({
        record: payload.existingRecord,
        extracted,
        fieldConfidence,
        authPhotoInspected: coverage.auth_photo_inspected,
        certVerified: Boolean(payload.existingRecord.cert_verified || payload.certVerified),
        photoEvidence
      })
    : null;

  return {
    success: true,
    extracted,
    images_analyzed: validImages.length,
    coverage,
    field_confidence: fieldConfidence,
    photo_evidence: photoEvidence,
    cert_fill_blocked: certFillBlocked,
    cert_withheld: certWithheld,
    verification_eligible: verificationEligible,
    quarantined_fields: quarantinedFields,
    semantic_warnings: rawSpecsCheck.warnings,
    ...(conflictReport ? { conflicts: conflictReport.conflicts, blocked_fields: conflictReport.blockedFields } : {}),
    model_output_hash: modelOutputHash,
    rules_version: '2026.2',
    clamped_fields: visionClampedFields
  };
}

/**
 * POST /api/ai/generate-ebay-details
 *
 * Supports three modes:
 * 1) Default legacy mode: returns { success, html } with eBay Condition and Key Details cards.
 * 2) Multi-platform mode (mode === 'platform_listing' or responseFormat === 'json'):
 *    returns { success, platform, payload, validation, html }.
 * 3) Photo vision extraction mode (mode === 'extract_from_photos'):
 *    interprets 1-3 photos via Gemini multimodal vision into structured Outpost fields.
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  return withAuth(async () => {
    // Authenticate user via JWT session cookie / token_version check
    await requireAuth(request, env);

    const body = await request.json().catch(() => ({}));

    if (body?.mode === 'fetch_pristine_meta') {
      try {
        const result = await fetchPristineLotMetadata(body?.url);
        return ok(result);
      } catch (e) {
        return err(e.message, e.statusCode || 400);
      }
    }

    const keys = resolveGeminiApiKeys(env);
    if (keys.length === 0) {
      return err('AI generation service is not configured (missing GEMINI_API_KEY).', 503);
    }

    if (body?.mode === 'extract_from_photos') {
      try {
        const result = await extractItemDetailsFromPhotos(env, body);
        return ok(result);
      } catch (e) {
        const status = e.statusCode || (e.isTimeout ? 504 : 500);
        return err(e.message, status);
      }
    }

    const trimmedTitle = String(body?.title || body?.item_name || '').trim();
    const trimmedNotes = String(body?.notes || body?.description || '').trim();

    if (!trimmedTitle && !trimmedNotes) {
      return err('Item title or notes are required to generate AI listing details.', 400);
    }

    try {
      if (body?.scope !== undefined || body?.mode === 'scoped_regenerate') {
        const result = await generateScopedAiListing(env, body, body?.scope);
        return ok(result);
      }
      if (body?.mode === 'platform_listing' || (body?.platform && body?.responseFormat === 'json')) {
        const result = await generateAiPlatformListing(env, body);
        return ok(result);
      }
      const result = await generateAiListingDetails(env, body);
      return ok(result);
    } catch (e) {
      const status = e.statusCode || (e.isTimeout ? 504 : 500);
      if (e.payload && typeof e.payload === 'object') {
        return ok({ success: false, error: e.message, ...e.payload }, status);
      }
      return err(e.message, status);
    }
  });
}

