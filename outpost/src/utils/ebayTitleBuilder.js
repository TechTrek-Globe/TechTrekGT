/**
 * Interactive 80-character eBay SEO Title Builder, Compliance Linter, and Token Extractor.
 * Reuses platformListingRules.js blocklists and UTF-16 budget helpers so UI and rules stay aligned.
 */
import {
  HARD_EMOJI_BLOCKLIST,
  BANNED_HYPE_WORDS,
  BANNED_COA_ISSUERS,
  PROTECTED_JERSEY_BRANDS,
  PROTECTED_GUITAR_BRANDS,
  computeUtf16Length,
  sanitizeNoEmDash,
  evaluateAuthenticator,
  detectItemVariantFlags,
  isWearableItem,
  resolveWearableSize,
  resolveCategoryEmoji,
  cleanTitleFragment,
  normalizeUnauthorizedAllCaps,
  formatAuthToken,
  shortenTeamInText,
  shortenAuthInText,
  truncateSafeWithoutSplittingQuotes,
  buildPlatformTitle
} from './platformListingRules.js';
import { stripInternalTrackingNotes } from './ebayTemplate.js';

export const EBAY_TITLE_MAX_UTF16 = 80;
export const EBAY_TITLE_SHORT_MOBILE_MAX = 62;

/**
 * Fits pre-emoji text + optional trailing emoji strictly within maxUtf16 UTF-16 code units.
 */
function fitPreEmojiToBudget(preEmoji, emoji, maxUtf16, itemData, options) {
  const safeEmoji = emoji ? String(emoji).trim() : '';
  const emojiUnits = safeEmoji ? computeUtf16Length(safeEmoji) + 1 : 0;
  const budget = Math.max(12, maxUtf16 - emojiUnits);

  let text = sanitizeNoEmDash(stripInternalTrackingNotes(String(preEmoji || ''))).replace(/\s+/g, ' ').trim();
  if (!text) text = 'Collectible Item';

  const teamOrBand = options.teamOrBand || itemData.team_or_band || '';
  if (computeUtf16Length(text) > budget) {
    text = shortenTeamInText(text, teamOrBand);
  }
  if (computeUtf16Length(text) > budget) {
    text = shortenAuthInText(text);
  }
  if (computeUtf16Length(text) > budget) {
    text = text.replace(/\bCustom\s+Stitched\b/gi, 'Custom').replace(/\s+/g, ' ').trim();
  }
  if (computeUtf16Length(text) > budget) {
    const sizeToken = resolveWearableSize({ ...itemData, ...options });
    const authEval = evaluateAuthenticator(options.authenticator || itemData.authenticator);
    const authToken = authEval.isCertified ? formatAuthToken(authEval.authenticator, options.authType || itemData.auth_type) : '';
    text = truncateSafeWithoutSplittingQuotes(text, budget, { sizeToken, authToken });
  }

  text = normalizeUnauthorizedAllCaps(text);
  return safeEmoji ? `${text} ${safeEmoji}`.replace(/\s+/g, ' ').trim() : text;
}

/**
 * Generates 3 keyword-ordered eBay SEO title variations (each <= 80 UTF-16 units).
 */
export function buildEbayTitleVariations(itemData = {}, options = {}) {
  const flags = {
    ...detectItemVariantFlags(itemData, options),
    signerName: String(options.athlete || itemData.athlete_person || options.signer || itemData.signer || '').trim()
  };
  const emoji = resolveCategoryEmoji({ ...itemData, ...options }, 'ebay');
  const authEval = evaluateAuthenticator(options.authenticator || itemData.authenticator);
  const certNumber = String(options.certNumber || itemData.cert_number || '').trim();
  const signer = cleanTitleFragment(options.athlete || itemData.athlete_person || '', {
    ...flags,
    isPickguardSignedGuitar: false,
    isUnbrandedGuitar: false
  });
  const teamOrBand = cleanTitleFragment(options.teamOrBand || itemData.team_or_band || '', flags);
  const brand = (flags.isCustomJersey || flags.isPickguardSignedGuitar || flags.isUnbrandedGuitar)
    ? ''
    : cleanTitleFragment(options.brand || itemData.brand || '', flags);
  const model = cleanTitleFragment(options.subtitle || options.model || itemData.model || '', flags);
  const productType = cleanTitleFragment(options.productType || itemData.product_type || itemData.category || '', flags);
  const rawTitle = cleanTitleFragment(options.title || itemData.item_name || '', flags);
  const condition = cleanTitleFragment(options.condition || itemData.item_condition || itemData.condition || '', flags);
  const sizeToken = resolveWearableSize({ ...itemData, ...options, title: rawTitle, productType });
  const rawInscription = cleanTitleFragment(options.inscription || itemData.inscription || '', flags);
  const inscriptionToken = rawInscription ? `"${rawInscription.replace(/^"+|"+$/g, '')}"` : '';
  const authToken = authEval.isCertified
    ? formatAuthToken(authEval.authenticator, options.authType || itemData.auth_type)
    : '';
  const certTag = (authEval.isCertified && certNumber) ? `#${certNumber}` : '';
  const isAutographed = Boolean(signer || authEval.isCertified || rawInscription);

  // 1. Balanced SEO (standard high-intent slot ordering)
  const balancedTitle = buildPlatformTitle('ebay', itemData, options);

  // 2. Collector / COA Focus (memorabilia) or Spec / Condition Focus (retail)
  const collectorParts = [];
  if (isAutographed) {
    if (signer) collectorParts.push(signer);
    if (authToken) collectorParts.push(authToken);
    if (certTag) collectorParts.push(certTag);
    collectorParts.push('Autographed');
    if (productType && !/^general$/i.test(productType)) collectorParts.push(productType);
    else if (rawTitle) collectorParts.push(rawTitle);
    if (teamOrBand && !collectorParts.join(' ').toLowerCase().includes(teamOrBand.toLowerCase())) {
      collectorParts.push(teamOrBand);
    }
    if (sizeToken) collectorParts.push(sizeToken);
    if (inscriptionToken) collectorParts.push(inscriptionToken);
  } else {
    if (brand) collectorParts.push(brand);
    if (model && !rawTitle.toLowerCase().includes(model.toLowerCase())) collectorParts.push(model);
    if (rawTitle && !collectorParts.join(' ').toLowerCase().includes(rawTitle.toLowerCase())) {
      collectorParts.push(rawTitle);
    } else if (productType && !/^general$/i.test(productType)) {
      collectorParts.push(productType);
    }
    if (sizeToken) collectorParts.push(sizeToken);
    if (condition && !/brand new \/ excellent/i.test(condition)) {
      collectorParts.push(condition.replace(/\s*\/\s*.*$/, ''));
    }
  }
  const collectorTitle = fitPreEmojiToBudget(
    dedupeAdjacentTokens(collectorParts.filter(Boolean).join(' ')),
    emoji,
    EBAY_TITLE_MAX_UTF16,
    itemData,
    options
  );

  // 3. Short Mobile-First (<= 62 UTF-16 chars for crisp mobile search fold)
  const mobileParts = [];
  if (isAutographed) {
    if (signer) mobileParts.push(signer);
    mobileParts.push('Signed');
    if (productType && !/^general$/i.test(productType)) mobileParts.push(productType);
    else if (rawTitle) mobileParts.push(rawTitle);
    if (sizeToken) mobileParts.push(sizeToken);
    if (authEval.isCertified) mobileParts.push(shortenAuthInText(authToken));
  } else {
    if (brand) mobileParts.push(brand);
    if (model && model.length <= 24) mobileParts.push(model);
    const core = rawTitle || productType || 'Item';
    if (!mobileParts.join(' ').toLowerCase().includes(core.toLowerCase())) {
      mobileParts.push(core);
    }
    if (sizeToken) mobileParts.push(sizeToken);
  }
  const shortMobileTitle = fitPreEmojiToBudget(
    dedupeAdjacentTokens(mobileParts.filter(Boolean).join(' ')),
    emoji,
    EBAY_TITLE_SHORT_MOBILE_MAX,
    itemData,
    options
  );

  return [
    {
      id: 'balanced',
      label: 'Balanced SEO',
      description: 'Front-loads signer/brand, item type, and COA',
      title: balancedTitle,
      utf16Length: computeUtf16Length(balancedTitle)
    },
    {
      id: 'collector',
      label: isAutographed ? 'Collector / COA' : 'Spec / Condition',
      description: isAutographed ? 'Leads with signer + authenticator + cert #' : 'Leads with brand, model, and condition',
      title: collectorTitle,
      utf16Length: computeUtf16Length(collectorTitle)
    },
    {
      id: 'short_mobile',
      label: 'Short Mobile',
      description: 'Compact <= 62 char title for mobile cards',
      title: shortMobileTitle,
      utf16Length: computeUtf16Length(shortMobileTitle)
    }
  ];
}

function dedupeAdjacentTokens(str) {
  const words = String(str || '').split(/\s+/).filter(Boolean);
  const out = [];
  for (const w of words) {
    if (out.length === 0 || out[out.length - 1].toLowerCase() !== w.toLowerCase()) {
      out.push(w);
    }
  }
  return out.join(' ');
}

/**
 * Extracts clickable keyword token chips that can be appended to the active eBay SEO title.
 */
export function extractTitleTokenChips(itemData = {}, options = {}) {
  const flags = {
    ...detectItemVariantFlags(itemData, options),
    signerName: String(options.athlete || itemData.athlete_person || '').trim()
  };
  const authEval = evaluateAuthenticator(options.authenticator || itemData.authenticator);
  const certNumber = String(options.certNumber || itemData.cert_number || '').trim();
  const sizeToken = resolveWearableSize({ ...itemData, ...options });
  const inscription = cleanTitleFragment(options.inscription || itemData.inscription || '', flags);
  const brand = (flags.isCustomJersey || flags.isPickguardSignedGuitar || flags.isUnbrandedGuitar)
    ? ''
    : cleanTitleFragment(options.brand || itemData.brand || '', flags);
  const chips = [];
  const pushChip = (label, token) => {
    const clean = sanitizeNoEmDash(String(token || '')).trim();
    if (!clean) return;
    if (!chips.some(c => c.token.toLowerCase() === clean.toLowerCase())) {
      chips.push({ label, token: clean });
    }
  };

  const signer = cleanTitleFragment(options.athlete || itemData.athlete_person || '', {
    ...flags,
    isPickguardSignedGuitar: false,
    isUnbrandedGuitar: false
  });
  const team = cleanTitleFragment(options.teamOrBand || itemData.team_or_band || '', flags);
  const model = cleanTitleFragment(options.subtitle || options.model || itemData.model || '', flags);
  const productType = cleanTitleFragment(options.productType || itemData.product_type || itemData.category || '', flags);

  if (signer) pushChip('Signer', signer);
  if (team) pushChip('Team/Band', team);
  if (brand) pushChip('Brand', brand);
  if (model) pushChip('Model', model);
  if (productType && !/^general$/i.test(productType)) pushChip('Type', productType);
  if (sizeToken) pushChip('Size', sizeToken);
  if (authEval.isCertified) pushChip('COA', formatAuthToken(authEval.authenticator, options.authType || itemData.auth_type));
  if (authEval.isCertified && certNumber) pushChip('Cert #', `#${certNumber}`);
  if (inscription) pushChip('Inscription', `"${inscription.replace(/^"+|"+$/g, '')}"`);

  return chips;
}

/**
 * Real-time compliance linter for custom-edited eBay SEO titles.
 */
export function lintEbayTitle(rawTitle = '', itemData = {}, options = {}) {
  const title = String(rawTitle || '');
  const trimmed = title.trim();
  const utf16Length = computeUtf16Length(trimmed);
  const flags = detectItemVariantFlags(itemData, { ...options, title: trimmed });
  const errors = [];
  const warnings = [];
  const badges = [];

  if (utf16Length === 0) {
    errors.push('Title is empty.');
  } else if (utf16Length > EBAY_TITLE_MAX_UTF16) {
    errors.push(`Exceeds eBay 80 UTF-16 char limit (${utf16Length}/80).`);
  } else if (utf16Length < 45) {
    warnings.push(`Short title (${utf16Length}/80 chars) - consider adding high-intent keywords.`);
  }

  const blockedEmojis = HARD_EMOJI_BLOCKLIST.filter(e => trimmed.includes(e));
  if (blockedEmojis.length > 0) {
    errors.push(`Blocked emoji used: ${blockedEmojis.join(' ')}`);
  }

  const hypeMatches = BANNED_HYPE_WORDS.filter(w => {
    const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(trimmed);
  });
  if (hypeMatches.length > 0) {
    errors.push(`Remove hype/spam word(s): ${hypeMatches.join(', ')}`);
  }

  const bannedCoa = BANNED_COA_ISSUERS.filter(c => trimmed.toLowerCase().includes(c.toLowerCase()));
  if (bannedCoa.length > 0) {
    errors.push(`Banned COA issuer detected: ${bannedCoa.join(', ')}`);
  }

  if (flags.isCustomJersey) {
    const leakedJerseyBrands = PROTECTED_JERSEY_BRANDS.filter(b => {
      const escaped = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`, 'i').test(trimmed);
    });
    if (leakedJerseyBrands.length > 0) {
      errors.push(`Remove protected brand/league token on custom jersey: ${leakedJerseyBrands.join(', ')}`);
    }
  }

  if (flags.isPickguardSignedGuitar || flags.isUnbrandedGuitar) {
    const signerName = String(options.athlete || itemData.athlete_person || '').trim();
    const maskedTitle = signerName
      ? trimmed.replace(new RegExp(`\\b${signerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), ' ')
      : trimmed;
    const leakedGuitarBrands = PROTECTED_GUITAR_BRANDS.filter(b => {
      const escaped = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`, 'i').test(maskedTitle);
    });
    if (leakedGuitarBrands.length > 0) {
      errors.push(`Remove protected guitar brand on display guitar: ${leakedGuitarBrands.join(', ')}`);
    }
  }

  if (/\b(?:Size|Sz)\s*[:.-]/i.test(trimmed)) {
    errors.push('Use standalone size token (e.g. "XL") without "Size:" or "Sz:".');
  }

  if (/[\u2014\u2013]/.test(trimmed)) {
    errors.push('Remove em/en dash; use standard hyphen (-) if needed.');
  }

  if (/\b(?:Lot|Item)\s*#\s*\d+/i.test(trimmed) || /\bB0[A-Z0-9]{8}\b/i.test(trimmed)) {
    errors.push('Remove internal Lot/Item tracking or ASIN from public title.');
  }

  if (isWearableItem({ ...itemData, ...options, title: trimmed })) {
    const size = resolveWearableSize({ ...itemData, ...options });
    if (size && !new RegExp(`\\b${size.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(trimmed)) {
      warnings.push(`Wearable size "${size}" not in title.`);
    }
  }

  if (errors.length === 0) {
    badges.push({ id: 'policy_ok', label: 'Policy Clean', tone: 'emerald' });
  }
  if (utf16Length > 0 && utf16Length <= EBAY_TITLE_MAX_UTF16) {
    badges.push({
      id: 'budget',
      label: utf16Length >= 60 ? 'Strong SEO Length' : 'Valid Budget',
      tone: utf16Length >= 60 ? 'emerald' : 'amber'
    });
  }

  const status = utf16Length === 0
    ? 'empty'
    : (utf16Length > EBAY_TITLE_MAX_UTF16 ? 'over' : (utf16Length >= 73 ? 'tight' : 'optimal'));

  return {
    utf16Length,
    maxUtf16: EBAY_TITLE_MAX_UTF16,
    status,
    passed: errors.length === 0,
    errors,
    warnings,
    badges
  };
}
