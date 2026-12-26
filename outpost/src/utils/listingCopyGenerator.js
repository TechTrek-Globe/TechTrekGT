import { getCertVerificationUrl } from './certLookup.js';
import { generateEbayListingHtml, wrapEbayFullTemplate, stripInternalTrackingNotes, escapeHtml, sanitizeListingHtml, sanitizeEbayDescription, scrubCustomJerseyClaims, cleanBrandValue } from './ebayTemplate.js';
import {
  SUPPORTED_PLATFORMS,
  PLATFORM_RULES_REGISTRY,
  getPlatformRules,
  computeUtf16Length,
  buildPlatformPayload,
  validatePlatformPayload,
  buildPlatformTags,
  detectItemVariantFlags,
  normalizeListingTitleTokens,
  sanitizeNoEmDash,
  scrubProtectedBrandsFromCopy
} from './platformListingRules.js';
import { computeFacebookLocalPricing } from './facebookPricing.js';
import { buildEbayTitleVariations, lintEbayTitle, extractTitleTokenChips } from './ebayTitleBuilder.js';

export {
  generateEbayListingHtml,
  stripInternalTrackingNotes,
  escapeHtml,
  sanitizeListingHtml,
  sanitizeEbayDescription,
  SUPPORTED_PLATFORMS,
  PLATFORM_RULES_REGISTRY,
  getPlatformRules,
  computeUtf16Length,
  buildPlatformPayload,
  validatePlatformPayload,
  computeFacebookLocalPricing,
  buildEbayTitleVariations,
  lintEbayTitle,
  extractTitleTokenChips
};

/**
 * Generate multi-channel formatted listing copy for sports cards, memorabilia, and general/Amazon inventory.
 */

export function generateEbayCopy(item = {}, options = {}) {
  let platformPayload = null;
  let platformValidation = null;
  if (options.enforcePlatformRules) {
    const built = buildPlatformPayload('ebay', item, options);
    platformPayload = built.payload;
    platformValidation = built.validation;
  }
  const athlete = (options.athlete || item.athlete_person || '').trim();
  const category = (options.category || item.category || 'General').trim();
  const rawAuth = (options.authenticator || item.authenticator || '').trim();
  const certNumber = (options.certNumber || item.cert_number) ? String(options.certNumber || item.cert_number).trim() : '';
  const isCertified = Boolean(rawAuth && !['Raw', 'Uncertified', 'None', 'Other', 'N/A'].includes(rawAuth));
  const authenticator = isCertified ? rawAuth : '';
  const certUrl = (isCertified && certNumber) ? getCertVerificationUrl(authenticator, certNumber) : null;
  const isAutographed = Boolean(athlete || isCertified || options.inscription || item.inscription);

  const titleInput = (options.title || item.item_name || '').trim();
  const brand = cleanBrandValue(options.brand || '');
  const productType = (options.productType || '').trim();
  const subtitle = (options.subtitle || (isAutographed
    ? `${authenticator ? `${authenticator} Authenticated` : 'Authentic Autograph'}${certNumber ? ` | Cert #${certNumber}` : ''}${item.inscription ? ` | "${item.inscription}"` : ''}`
    : `${category ? `${category}` : ''}${athlete ? ` | ${athlete}` : ''}`)).trim();

  const condition = options.condition || 'Brand New / Excellent';
  const isNew = condition.toLowerCase().includes('brand new') || condition.toLowerCase().includes('new');
  const conditionHeader = (options.conditionHeader || (isAutographed ? 'AUTHENTIC SIGNED MEMORABILIA' : (isNew ? 'BRAND NEW IN ORIGINAL UNOPENED BOX' : `${condition.toUpperCase()}`))).trim();
  const conditionSubheader = (options.conditionSubheader || (isAutographed ? 'Guaranteed Authentic • Smoke-Free Collection' : (isNew ? 'Never installed or used • Original Condition' : 'Carefully inspected and stored'))).trim();

  const shippingPolicy = options.shippingPolicy || 'Ships securely in bubble mailer / box with tracking within 1 business day.';
  const returnPolicy = options.returnPolicy || '30-Day Returns accepted if item is in original unaltered condition.';

  // Feature Bullet Points
  let features = [];
  if (Array.isArray(options.features)) {
    features = options.features.filter(Boolean);
  } else if (typeof options.features === 'string' && options.features.trim()) {
    features = options.features.split('\n').map(s => s.trim().replace(/^[-•*]\s*/, '')).filter(Boolean);
  }

  // Specifications
  let specs = [];
  if (Array.isArray(options.specs)) {
    specs = options.specs.filter(s => s && s.label && s.value);
  } else if (options.specs && typeof options.specs === 'object') {
    specs = Object.entries(options.specs).map(([label, value]) => ({ label, value: String(value) }));
  }

  // Vehicle Compatibility
  let compatibility = [];
  if (Array.isArray(options.compatibility)) {
    compatibility = options.compatibility.filter(c => c && c.label && c.value);
  } else if (options.compatibility && typeof options.compatibility === 'object') {
    compatibility = Object.entries(options.compatibility).map(([label, value]) => ({ label, value: String(value) }));
  }

  // Optimized eBay Title (80 character max)
  let title = platformPayload?.title || normalizeListingTitleTokens(titleInput, item, options);
  if (!platformPayload) {
    if (isCertified && authenticator && !title.toLowerCase().includes(authenticator.toLowerCase())) {
      title += ` ${authenticator}`;
    }
    if (certNumber && !title.includes(certNumber)) {
      title += ` #${certNumber}`;
    }
    title = normalizeListingTitleTokens(title, item, options);
    if (title.length > 80) {
      const truncated = title.substring(0, 80);
      const lastSpace = truncated.lastIndexOf(' ');
      title = (lastSpace > 40 ? truncated.substring(0, lastSpace) : truncated).trim();
    }
  }

  // Plain Text Version
  const textLines = [
    `ITEM: ${titleInput}`
  ];
  if (brand) {
    textLines.push(`BRAND: ${brand}`);
  }
  if (productType) {
    textLines.push(`PRODUCT TYPE: ${productType}`);
  }
  if (athlete) {
    textLines.push(`ATHLETE / SUBJECT: ${athlete}`);
  }
  if (category) {
    textLines.push(`CATEGORY: ${category}`);
  }
  if (isCertified || certNumber) {
    textLines.push(`AUTHENTICATION: ${authenticator || 'Certified'}${certNumber ? ` (Cert #${certNumber})` : ''}`);
  }
  if (isCertified && certNumber) {
    textLines.push(`OFFICIAL CERT VERIFICATION: Verify serial number ${certNumber} in the ${authenticator} online certification database.`);
  }
  textLines.push('', `CONDITION: ${condition}`, '');

  if (features.length > 0) {
    textLines.push('KEY FEATURES:');
    features.forEach(f => textLines.push(`- ${f}`));
    textLines.push('');
  }

  const rawDescription = (options.description || options.notes || item.description || item.notes || '').trim();
  const cleanDescription = stripInternalTrackingNotes(rawDescription);

  if (cleanDescription) {
    textLines.push('ITEM DESCRIPTION:', cleanDescription, '');
  } else if (isAutographed) {
    textLines.push(
      'ABOUT THIS PIECE:',
      '- 100% Guaranteed Authentic signed piece from a smoke-free collection.',
      certNumber && isCertified ? `- Certified and recorded under ${authenticator} database.` : null,
      '- Photos show the exact item you will receive.',
      ''
    );
  } else {
    textLines.push(
      'ABOUT THIS ITEM:',
      `- 100% Genuine, authentic ${brand ? `${brand} ` : ''}item in ${condition.toLowerCase()} condition.`,
      '- Photos show the exact item you will receive.',
      ''
    );
  }

  textLines.push(
    'SHIPPING & HANDLING:',
    `- Smoke-Free Collection: Stored in a clean, smoke-free collection.`,
    `- ${shippingPolicy}`,
    '- Packaged with extreme care for safe arrival.',
    '',
    'RETURN POLICY:',
    `- ${returnPolicy}`,
    '',
    'Thank you for viewing TechTrek Outpost inventory!'
  );
  const textBody = sanitizeEbayDescription(textLines.filter(line => line !== null).join('\n'));

  const inscription = options.inscription || item.inscription || '';
  const authType = options.authType || item.auth_type || authenticator;
  const additionalDescription = cleanDescription || stripInternalTrackingNotes(item.additional_description || '');

  // Build Item Details Table Rows
  const itemDetailsRows = [];
  if (brand) {
    itemDetailsRows.push({ label: 'Brand', value: brand });
  }
  if (productType) {
    itemDetailsRows.push({ label: 'Product Type', value: productType });
  } else {
    itemDetailsRows.push({ label: 'Item', value: titleInput });
  }
  if (category) {
    itemDetailsRows.push({ label: 'Category', value: category });
  }
  if (condition) {
    itemDetailsRows.push({ label: 'Condition', value: condition });
  }
  if (athlete) {
    itemDetailsRows.push({ label: 'Player / Subject', value: athlete });
  }
  if (isAutographed && athlete) {
    itemDetailsRows.push({ label: 'Signature', value: `Hand-signed by ${athlete}` });
  }
  if (inscription) {
    itemDetailsRows.push({ label: 'Inscription', value: `"${inscription}"` });
  }
  if (isCertified || certNumber) {
    itemDetailsRows.push({ label: 'Authentication', value: `${authType || authenticator || 'Certified'}${certNumber ? ` (Cert #${certNumber})` : ''}` });
  }
  // Add any custom specs not already included
  specs.forEach(s => {
    if (!itemDetailsRows.some(r => r.label.toLowerCase() === s.label.toLowerCase())) {
      itemDetailsRows.push({ label: s.label, value: s.value });
    }
  });

  const tableRowsHtml = itemDetailsRows.map(r => `      <tr>
        <td style="width: 34%; padding: 11px; background-color: rgb(247, 242, 232); color: rgb(17, 17, 17); border: 1px solid rgb(214, 181, 109); font-weight: bold; vertical-align: top;">
          ${escapeHtml(r.label)}
        </td>
        <td style="padding: 11px; background-color: rgb(255, 255, 255); color: rgb(17, 17, 17); border: 1px solid rgb(221, 221, 221); vertical-align: top;">
          ${escapeHtml(r.value)}
        </td>
      </tr>`).join('\n');

  // Generate modular card layout (between delimiters), reusing platformPayload HTML when enforced
  const insertHtml = platformPayload?.insert_html || generateEbayListingHtml({
    ...item,
    title,
    description: cleanDescription || additionalDescription,
    condition,
    conditionHeader: options.conditionHeader,
    conditionSubheader: options.conditionSubheader,
    conditionDetails: options.conditionHeader && options.conditionSubheader
      ? `${options.conditionHeader}: ${options.conditionSubheader}`
      : (condition ? `${condition}. Please review all photos carefully for the exact condition, quality, and details.` : undefined),
    brand: (options.isCustomJersey || item.is_custom_jersey) ? '' : cleanBrandValue(brand),
    model: options.model || (specs.find(s => s.label.toLowerCase() === 'model')?.value || item.model || ''),
    productType: productType || item.product_type || category,
    category,
    sportOrGenre: options.sportOrGenre || item.sport_genre || '',
    athlete,
    teamOrBand: options.teamOrBand || item.team_or_band || '',
    inscription,
    size: options.size || item.size || '',
    isWearable: options.isWearable ?? item.is_wearable,
    isCustomJersey: options.isCustomJersey ?? item.is_custom_jersey,
    isPickguardSignedGuitar: options.isPickguardSignedGuitar ?? item.is_pickguard_guitar,
    specs,
    features,
    authentication: (isCertified && certNumber) ? {
      provider: authenticator,
      certNumber,
      type: authType || (athlete ? `Witnessed (${athlete})` : 'Witnessed'),
      verificationUrl: null
    } : null,
    includedItems: options.includedInSale ? [options.includedInSale] : [],
    aiGeneratedMiddleSection: options.aiGeneratedMiddleSection || item.aiGeneratedMiddleSection || ''
  });

  // Full HTML Preview (includes Schema.org Product wrapper, header banner, delimiters, middle insertHtml, and compact footer)
  const htmlBody = platformPayload?.description_html || wrapEbayFullTemplate(insertHtml, options);

  if (platformPayload) {
    platformPayload.description_html = htmlBody;
    platformPayload.insert_html = insertHtml;
    platformPayload.description_plain_text = textBody;
  }

  const rawPrice = options.price ?? item.current_list_price ?? item.suggested_list_price ?? item.min_sell_price ?? item.unit_price ?? 0;
  const numPrice = Number(rawPrice) || 0;
  const priceFormatted = numPrice > 0 ? `$${numPrice.toFixed(2)}` : '';

  return {
    title,
    subtitle,
    price: priceFormatted,
    textBody,
    htmlBody,
    insertHtml,
    itemDetailsRows,
    tableRowsHtml,
    payload: platformPayload,
    validation: platformValidation
  };
}

function formatFacebookMarketplaceBody(item = {}, options = {}, payload = null, pricingComparison = null) {
  const flags = {
    ...detectItemVariantFlags(item, options),
    signerName: String(options.athlete || item.athlete_person || '').trim()
  };
  const titleInput = stripInternalTrackingNotes((options.title || item.item_name || '').trim());
  const athlete = (options.athlete || item.athlete_person || '').trim();
  const teamOrBand = (options.teamOrBand || item.team_or_band || '').trim();
  const rawAuth = (options.authenticator || item.authenticator || '').trim();
  const certNumber = (options.certNumber || item.cert_number) ? String(options.certNumber || item.cert_number).trim() : '';
  const isCertified = Boolean(rawAuth && !['Raw', 'Uncertified', 'None', 'Other', 'N/A'].includes(rawAuth));
  const authenticator = isCertified ? rawAuth : '';
  const certUrl = (isCertified && certNumber) ? getCertVerificationUrl(authenticator, certNumber) : null;
  const inscription = (options.inscription || item.inscription || '').trim();
  const size = (options.size || item.size || '').trim();
  const isWearable = Boolean(options.isWearable ?? item.is_wearable);
  const condition = payload?.condition || options.condition || item.item_condition || item.condition || 'Used - Like New';
  const brand = cleanBrandValue(payload ? payload.brand : (options.brand || item.brand || ''));
  const model = (options.subtitle || options.model || item.model || '').trim();
  const includedInSale = stripInternalTrackingNotes((options.includedInSale || item.included_in_sale || '').trim());

  const deliveryMode = options.deliveryMode || 'local_and_shipping';
  const defaultMeetup = payload?.logistics?.meetup_location || 'Safe public meetup (Local Police Precinct / QuikTrip Safe Place)';
  const pickupLocation = String(options.pickupLocation || '').trim() || defaultMeetup;
  const paymentTerms = options.paymentTerms || 'Cash or Apple Pay accepted at pickup';

  // Above-the-fold hook (first 1-2 lines under ~120 chars before FB "See more" fold)
  const subjectLead = athlete
    ? `Authentic hand-signed ${athlete} ${options.productType || titleInput || 'collectible'}`
    : (titleInput || options.productType || 'Clean ready-to-own item');
  const authShort = isCertified ? ` - ${authenticator}${certNumber ? ` (#${certNumber})` : ''} Certified` : '';
  const deliveryShort = deliveryMode === 'local_pickup'
    ? 'Local pickup ready.'
    : (deliveryMode === 'shipping' ? 'Tracked shipping available.' : 'Pickup or shipping ready.');
  const hookLine = `${subjectLead}${authShort} | ${condition}, ${deliveryShort}`.replace(/\s+/g, ' ').trim();

  // Scannable hyphen-prefixed specs block
  const specsLines = [];
  if (athlete) specsLines.push(`- Signer / Subject: ${athlete}${teamOrBand ? ` (${teamOrBand})` : ''}`);
  else if (brand) specsLines.push(`- Brand: ${brand}${model ? ` | Model: ${model}` : ''}`);
  else if (model) specsLines.push(`- Model: ${model}`);
  specsLines.push(`- Condition: ${condition}`);
  if (size && (isWearable || !athlete)) specsLines.push(`- Size / Dimensions: ${size}`);
  if (isCertified || certNumber) {
    specsLines.push(`- Authentication: ${authenticator || 'Certified'}${certNumber ? ` Cert #${certNumber}` : ''}${certUrl ? ` (Verify: ${certUrl})` : ''}`);
  }
  if (inscription) specsLines.push(`- Inscription: "${inscription}"`);
  if (includedInSale) specsLines.push(`- Included: ${includedInSale}`);

  // Features & details (plain text, zero HTML)
  let features = [];
  if (Array.isArray(options.features)) {
    features = options.features.map(f => stripInternalTrackingNotes(String(f || ''))).filter(Boolean);
  } else if (typeof options.features === 'string' && options.features.trim()) {
    features = options.features.split('\n').map(s => stripInternalTrackingNotes(s.trim().replace(/^[-•*]\s*/, ''))).filter(Boolean);
  }
  const cleanDescription = stripInternalTrackingNotes((options.description || options.notes || item.condition_notes || item.notes || '').trim());

  const logisticsLines = ['- Smoke-Free Collection (stored clean & climate-controlled).'];
  if (deliveryMode === 'local_pickup') {
    logisticsLines.push(`- Local Pickup Only: ${pickupLocation}. ${paymentTerms}.`);
  } else if (deliveryMode === 'shipping') {
    logisticsLines.push('- Tracked Shipping: Packed securely for safe arrival with tracking.');
    if (pricingComparison?.activeLocalPrice > 500) {
      logisticsLines.push('- High-Value Note: Facebook Checkout caps native protection at $500; insured shipping or local meetup available.');
    }
  } else {
    logisticsLines.push(`- Local Pickup: ${pickupLocation}. ${paymentTerms}.`);
    logisticsLines.push('- Shipping Available: Packed securely with tracking if shipped.');
  }

  if (flags.isCustomJersey) {
    logisticsLines.push('- Collector Note: Custom stitched display jersey; not affiliated with or manufactured by any pro sports league or apparel brand.');
  } else if (flags.isPickguardSignedGuitar) {
    logisticsLines.push('- Collector Note: Signed on custom insert pickguard mounted to a new, non-stage-played display acoustic guitar.');
  }

  const bodySections = [
    hookLine,
    '',
    'Item Specs:',
    ...specsLines
  ];

  if (features.length > 0) {
    bodySections.push('', 'Highlights:', ...features.slice(0, 6).map(f => `- ${f}`));
  }
  if (cleanDescription && cleanDescription.toLowerCase() !== hookLine.toLowerCase()) {
    bodySections.push('', 'Details:', cleanDescription);
  }

  bodySections.push(
    '',
    'Pickup, Shipping & Terms:',
    ...logisticsLines,
    '',
    'Message anytime with questions. If this listing is active, it is still available!'
  );

  let text = sanitizeNoEmDash(bodySections.join('\n').replace(/<[^>]+>/g, ''));
  text = scrubProtectedBrandsFromCopy(text, flags);
  if (flags.isCustomJersey) {
    text = scrubCustomJerseyClaims(text);
  }
  return text.trim();
}

export function generateFacebookCopy(item = {}, options = {}) {
  const pricingComparison = computeFacebookLocalPricing(item, {
    ebayListPrice: options.ebayListPrice ?? options.price,
    localPrice: options.localPrice,
    targetNet: options.targetNet
  });

  if (options.enforcePlatformRules) {
    const { payload, validation } = buildPlatformPayload('facebook', item, options);
    const bodyText = formatFacebookMarketplaceBody(item, options, payload, pricingComparison);
    payload.description_plain_text = bodyText;
    const displayPrice = options.localPrice && Number(options.localPrice) > 0
      ? Number(options.localPrice)
      : (pricingComparison.suggestedLocalPrice > 0
          ? pricingComparison.suggestedLocalPrice
          : (payload.pricing_guidance?.suggested_list_price ?? 0));

    return {
      title: payload.title,
      relistTitle: payload.relist_title,
      price: `$${Number(displayPrice).toFixed(2)}`,
      suggestedLocalPrice: pricingComparison.activeLocalPrice,
      pricingComparison,
      tags: payload.product_tags || [],
      description: bodyText,
      textBody: bodyText,
      payload,
      validation
    };
  }

  const titleInput = (options.title || item.item_name || '').trim();
  const brand = cleanBrandValue(options.brand || '');
  const condition = options.condition || item.condition || 'Brand New / Excellent';
  const tags = buildPlatformTags('facebook', item, options);

  if (!options.usePhase2Format) {
    const athlete = (options.athlete || item.athlete_person || '').trim();
    const rawAuth = (options.authenticator || item.authenticator || '').trim();
    const certNumber = (options.certNumber || item.cert_number) ? String(options.certNumber || item.cert_number).trim() : '';
    const isCertified = Boolean(rawAuth && !['Raw', 'Uncertified', 'None', 'Other', 'N/A'].includes(rawAuth));
    const authenticator = isCertified ? rawAuth : '';

    const rawPrice = options.localPrice ?? options.price ?? item.current_list_price ?? item.suggested_list_price ?? item.unit_price ?? 0;
    const numPrice = Number(rawPrice) || 0;
    const priceFormatted = numPrice > 0 ? `$${numPrice.toFixed(0)}` : '';
    const priceExact = numPrice > 0 ? `$${numPrice.toFixed(2)}` : '$0.00';

    let title = titleInput;
    if (brand && !title.toLowerCase().includes(brand.toLowerCase())) {
      title = `${brand} - ${title}`;
    }
    if (condition.toLowerCase().includes('brand new') && !title.toLowerCase().includes('new')) {
      title = `${title} (New)`;
    }
    if (title.length > 100) {
      const truncated = title.substring(0, 100);
      const lastSpace = truncated.lastIndexOf(' ');
      title = (lastSpace > 50 ? truncated.substring(0, lastSpace) : truncated).trim();
    }

    let features = [];
    if (Array.isArray(options.features)) {
      features = options.features.filter(Boolean);
    } else if (typeof options.features === 'string' && options.features.trim()) {
      features = options.features.split('\n').map(s => s.trim().replace(/^[-•*]\s*/, '')).filter(Boolean);
    }

    const rawDescription = (options.description || options.notes || item.description || item.notes || '').trim();
    const cleanDescription = stripInternalTrackingNotes(rawDescription);
    const pickupLocation = options.pickupLocation || 'Public meeting location / local pickup';
    const paymentTerms = options.paymentTerms || 'Cash, Venmo, or Zelle accepted upon pickup';

    const bodyLines = [
      titleInput,
      priceFormatted ? `Price: ${priceFormatted} (${priceExact})` : null,
      `Condition: ${condition}`,
      ''
    ];
    if (athlete) bodyLines.push(`Athlete / Subject: ${athlete}`);
    if (isCertified || certNumber) {
      bodyLines.push(`Authentication: ${authenticator || 'Certified'}${certNumber ? ` (Cert #${certNumber})` : ''}`);
      bodyLines.push('100% Guaranteed authentic.');
    }
    if (features.length > 0) {
      bodyLines.push('', 'Highlights & Features:');
      features.forEach(f => bodyLines.push(`• ${f}`));
    }
    if (cleanDescription) {
      bodyLines.push('', 'Details:', cleanDescription);
    }
    bodyLines.push(
      '',
      'Local Pickup & Terms:',
      '• Smoke-Free Collection',
      `• ${pickupLocation}`,
      `• ${paymentTerms}`,
      '• First come, first served. Serious inquiries only. No trades.',
      '',
      'Feel free to message with any questions. Thanks for looking!'
    );

    const textBody = bodyLines.filter(line => line !== null).join('\n');
    return {
      title,
      price: priceExact,
      suggestedLocalPrice: pricingComparison.activeLocalPrice,
      pricingComparison,
      tags,
      description: textBody,
      textBody
    };
  }

  let title = titleInput;
  if (brand && !title.toLowerCase().includes(brand.toLowerCase())) {
    title = `${brand} - ${title}`;
  }
  if (title.length > 80) {
    const truncated = title.substring(0, 80);
    const lastSpace = truncated.lastIndexOf(' ');
    title = (lastSpace > 40 ? truncated.substring(0, lastSpace) : truncated).trim();
  }

  const textBody = formatFacebookMarketplaceBody(item, options, null, pricingComparison);
  const activePrice = pricingComparison.activeLocalPrice > 0
    ? pricingComparison.activeLocalPrice
    : (Number(options.localPrice ?? options.price ?? item.current_list_price ?? item.suggested_list_price ?? item.unit_price ?? 0) || 0);
  const priceExact = activePrice > 0 ? `$${activePrice.toFixed(2)}` : '$0.00';

  return {
    title: sanitizeNoEmDash(title),
    relistTitle: sanitizeNoEmDash(title),
    price: priceExact,
    suggestedLocalPrice: pricingComparison.activeLocalPrice,
    pricingComparison,
    tags,
    description: textBody,
    textBody
  };
}

export function generateWhatnotCopy(item = {}, options = {}) {
  if (options.enforcePlatformRules) {
    const { payload, validation } = buildPlatformPayload('whatnot', item, options);
    return {
      title: payload.title,
      notes: payload.description_plain_text,
      payload,
      validation
    };
  }
  const titleInput = (options.title || item.item_name || '').trim();
  const athlete = (options.athlete || item.athlete_person || '').trim();
  const rawAuth = (options.authenticator || item.authenticator || '').trim();
  const isCertified = Boolean(rawAuth && !['Raw', 'Uncertified', 'None', 'Other', 'N/A'].includes(rawAuth));
  const authenticator = isCertified ? rawAuth : '';
  const cert = (options.certNumber || item.cert_number) ? `Cert #${options.certNumber || item.cert_number}` : '';
  const brand = cleanBrandValue(options.brand || '');

  const title = `${titleInput}${authenticator ? ` ${authenticator}` : ''}`.trim();
  const customNotes = stripInternalTrackingNotes(options.notes || options.description || '');
  const notes = [
    `🔥 ${titleInput}`,
    brand ? `🏷️ Brand: ${brand}` : null,
    athlete ? `⭐ Athlete: ${athlete}` : null,
    item.category ? `📦 Category: ${item.category}` : null,
    (authenticator || cert) ? `🛡️ Auth: ${authenticator || 'Certified'} ${cert}`.trim() : null,
    customNotes || null,
    '🏡 Smoke-Free Collection',
    `📦 Ships next-day securely packed!`
  ].filter(Boolean).join('\n');

  return { title, notes };
}

export function generateMercariCopy(item = {}, options = {}) {
  if (options.enforcePlatformRules) {
    const { payload, validation } = buildPlatformPayload('mercari', item, options);
    return {
      title: payload.title,
      description: payload.description_plain_text,
      hashtags: (payload.hashtags || []).join(' '),
      payload,
      validation
    };
  }
  const titleInput = (options.title || item.item_name || '').trim();
  const athlete = (options.athlete || item.athlete_person || '').trim();
  const rawAuth = (options.authenticator || item.authenticator || '').trim();
  const isCertified = Boolean(rawAuth && !['Raw', 'Uncertified', 'None', 'Other', 'N/A'].includes(rawAuth));
  const authenticator = isCertified ? rawAuth : '';
  const certNumber = (options.certNumber || item.cert_number) ? `#${options.certNumber || item.cert_number}` : '';
  const brand = cleanBrandValue(options.brand || '');
  const cleanDesc = stripInternalTrackingNotes(options.description || '');

  let title = `${titleInput}${authenticator ? ` ${authenticator}` : ''}${certNumber ? ` ${certNumber}` : ''}`.trim();
  if (title.length > 80) title = title.substring(0, 80).trim();

  const cleanTags = [
    item.category,
    brand ? brand.replace(/\s+/g, '') : '',
    athlete ? athlete.replace(/\s+/g, '') : '',
    authenticator,
    athlete ? 'Memorabilia' : 'Retail',
    athlete ? 'Autograph' : ''
  ].filter(Boolean);

  const hashtags = cleanTags.map(t => `#${t}`).join(' ');

  const descriptionLines = [
    titleInput,
    ''
  ];
  if (cleanDesc) descriptionLines.push(cleanDesc, '');
  if (brand) descriptionLines.push(`Brand: ${brand}`);
  if (athlete) descriptionLines.push(`Athlete / Subject: ${athlete}`);
  if (item.category) descriptionLines.push(`Category: ${item.category}`);
  if (authenticator || certNumber) descriptionLines.push(`Authentication: ${authenticator || 'Certified'} ${certNumber}`.trim());
  descriptionLines.push(
    'Condition: Excellent, exactly as pictured.',
    'Smoke-Free Collection.',
    'Fast & secure shipping with tracking.',
    ''
  );
  if (hashtags) descriptionLines.push(hashtags);

  const description = descriptionLines.join('\n');
  return { title, description, hashtags };
}

export function generateSocialCopy(item, options = {}) {
  const titleInput = (options.title || item.item_name || '').trim();
  const athlete = (options.athlete || item.athlete_person || '').trim();
  const rawAuth = (options.authenticator || item.authenticator || '').trim();
  const isCertified = Boolean(rawAuth && !['Raw', 'Uncertified', 'None', 'Other', 'N/A'].includes(rawAuth));
  const authenticator = isCertified ? rawAuth : '';
  const certNumber = (options.certNumber || item.cert_number) ? `#${options.certNumber || item.cert_number}` : '';
  const brand = cleanBrandValue(options.brand || '');
  const cleanDesc = stripInternalTrackingNotes(options.description || '');

  const tags = [
    'TechTrekOutpost',
    item.category?.replace(/\s+/g, ''),
    brand ? brand.replace(/\s+/g, '') : '',
    athlete ? athlete.replace(/[^a-zA-Z0-9]/g, '') : '',
    athlete ? 'TheHobby' : 'Deals',
    athlete ? 'AutographCollection' : 'OnlineShopping',
    authenticator
  ].filter(Boolean).map(t => `#${t}`).join(' ');

  const captionLines = [
    `🚨 AVAILABLE NOW: ${titleInput}`,
    ''
  ];
  if (cleanDesc) captionLines.push(cleanDesc, '');
  if (brand) captionLines.push(`🏷️ Brand: ${brand}`);
  if (athlete) captionLines.push(`⭐ Subject: ${athlete}`);
  if (item.category) captionLines.push(`📦 Category: ${item.category}`);
  if (authenticator || certNumber) captionLines.push(`🛡️ Certified by: ${authenticator || 'Certified'} ${certNumber}`.trim());
  captionLines.push(
    '💰 DM for pricing or link in bio to purchase!',
    '',
    '📦 Packed safe & shipped fast with tracking.',
    ''
  );
  if (tags) captionLines.push(tags);

  const caption = captionLines.join('\n');
  return { caption, tags };
}

export function generateReverbCopy(item = {}, options = {}) {
  const { payload, validation } = buildPlatformPayload('reverb', item, options);
  return {
    title: payload.title,
    htmlBody: payload.description_html,
    textBody: payload.description_html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    payload,
    validation
  };
}

export function generatePlatformListing(platform = 'ebay', item = {}, options = {}) {
  const normPlatform = String(platform || 'ebay').toLowerCase().trim();
  return buildPlatformPayload(normPlatform, item, options);
}
