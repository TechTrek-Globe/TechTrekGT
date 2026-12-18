/**
 * Pristine Auction URL & Smart Paste Parser for TechTrek Outpost.
 * Pure client-side ESM utility (string/regex parsing only, no Node built-ins, no network bypass).
 *
 * Extracts structured memorabilia metadata, lot references, COA details, and
 * pasted image URLs from Pristine Auction URLs, copied page text, or pasted HTML.
 */

import { extractMetadataFromTitle } from './spreadsheetParser.js';
import {
  ITEM_TYPES,
  ITEM_TYPE_PROFILES,
  resolveItemType,
  isAuthenticUsedMemorabilia,
  PRISTINE_DEFAULT_CONDITION_NOTE
} from './itemCategories.js';
import { TEAM_MASCOT_MAP } from './platformListingRules.js';
import {
  normalizeExtractedItemPayload,
  isAllowedPristineUrl
} from '../../functions/utils/extractionNormalizer.js';

const UPPERCASE_TOKENS = new Set([
  'JSA', 'PSA', 'DNA', 'BAS', 'BGS', 'COA', 'LOA', 'HOF', 'MVP', 'NFL', 'MLB',
  'NBA', 'NHL', 'NCAA', 'UFC', 'WWE', 'MMA', 'UGA', 'SWAU', 'ACOA', 'SGC', 'CGC',
  'UDA', 'BAM', 'LP', 'CD', 'EP', 'DVD', 'TV', 'XL', 'XXL', 'XXXL', '2XL', '3XL',
  '4XL', 'OML', 'ONL', 'UV', 'USA', 'US', 'UK', 'II', 'III', 'IV', 'SB', 'AFC',
  'NFC', 'AL', 'NL', 'CY', 'ROY', 'WBA', 'WBC', 'IBF', 'RC', 'RPA', 'SP', 'SSP',
  'BGS', 'GM', 'NY', 'LA', 'SF', 'KC', 'GB', 'NE', 'TB', 'NO'
]);

const SMALL_WORDS = new Set(['of', 'the', 'and', 'in', 'on', 'at', 'to', 'for', 'by', 'with', 'from', 'or', 'vs']);
const NAME_SUFFIX_RE = /^(?:jr|sr|ii|iii|iv|v)\.?$/i;

const AMBIGUOUS_MASCOT_RULES = Object.freeze({
  cardinals: [
    { keywords: /\b(baseball|bat|oml|onl|mlb|world\s+series|glove|dugout|st\.?\s*louis)\b/i, team: 'St. Louis Cardinals', sport: 'Baseball' },
    { keywords: /\b(football|nfl|helmet|mini\s*helmet|arizona)\b/i, team: 'Arizona Cardinals', sport: 'Football' }
  ],
  giants: [
    { keywords: /\b(baseball|bat|oml|onl|mlb|world\s+series|san\s*francisco|mays|posey|bonds)\b/i, team: 'San Francisco Giants', sport: 'Baseball' },
    { keywords: /\b(football|nfl|helmet|mini\s*helmet|new\s*york|taylor|manning|simms|strahan)\b/i, team: 'New York Giants', sport: 'Football' }
  ],
  rangers: [
    { keywords: /\b(hockey|nhl|puck|stanley|new\s*york|messier|lundqvist)\b/i, team: 'New York Rangers', sport: 'Hockey' },
    { keywords: /\b(baseball|bat|mlb|texas|ryan|seager)\b/i, team: 'Texas Rangers', sport: 'Baseball' }
  ],
  panthers: [
    { keywords: /\b(hockey|nhl|puck|stanley|florida|barkov|tkachuk)\b/i, team: 'Florida Panthers', sport: 'Hockey' },
    { keywords: /\b(football|nfl|helmet|mini\s*helmet|carolina|newton|kuechly)\b/i, team: 'Carolina Panthers', sport: 'Football' }
  ],
  kings: [
    { keywords: /\b(hockey|nhl|puck|stanley|los\s*angeles|gretzky|kopitar)\b/i, team: 'Los Angeles Kings', sport: 'Hockey' },
    { keywords: /\b(basketball|nba|sacramento|spalding|wilson\s+basketball)\b/i, team: 'Sacramento Kings', sport: 'Basketball' }
  ],
  jets: [
    { keywords: /\b(hockey|nhl|puck|stanley|winnipeg)\b/i, team: 'Winnipeg Jets', sport: 'Hockey' },
    { keywords: /\b(football|nfl|helmet|mini\s*helmet|new\s*york|namath|martin)\b/i, team: 'New York Jets', sport: 'Football' }
  ]
});

function noEmDash(val) {
  return String(val || '')
    .replace(/\u2014|\u2013/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    });
}

function stripHtmlTags(html) {
  if (!html) return '';
  const withoutBlocks = String(html)
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(withoutBlocks)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeUrlInput(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(?:www\.)?pristineauction\.com\//i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

/**
 * Returns true if the string looks like a Pristine Auction item/lot URL.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isPristineAuctionUrl(rawUrl) {
  const normalized = normalizeUrlInput(rawUrl);
  if (!normalized || /\s/.test(normalized)) return false;
  try {
    const parsed = new URL(normalized);
    return /(?:^|\.)pristineauction\.com$/i.test(parsed.hostname);
  } catch (_) {
    return false;
  }
}

/**
 * Converts a dashed Pristine URL slug into a readable title while preserving acronyms.
 * @param {string} slug
 * @returns {string}
 */
export function formatPristineSlugTitle(slug) {
  if (!slug || typeof slug !== 'string') return '';
  let cleanSlug = decodeURIComponent(slug)
    .replace(/\.html?$/i, '')
    .replace(/\bPSA-DNA\b/gi, 'PSA/DNA')
    .replace(/_/g, '-');

  const rawWords = cleanSlug.split('-').filter(Boolean);
  const words = rawWords.map((word, idx) => {
    const upper = word.toUpperCase();
    if (UPPERCASE_TOKENS.has(upper) || upper === 'PSA/DNA') {
      return upper;
    }
    const lower = word.toLowerCase();
    if (idx > 0 && SMALL_WORDS.has(lower)) {
      return lower;
    }
    if (/^\d+(?:st|nd|rd|th)$/i.test(lower)) {
      return lower;
    }
    if (/^[a-z0-9]+$/i.test(word)) {
      return word.charAt(0).toUpperCase() + word.slice(1);
    }
    return word;
  });

  return noEmDash(words.join(' '));
}

function normalizeSignerString(rawSigner) {
  const cleaned = noEmDash(String(rawSigner || '').replace(/\bby\s*$/i, '').replace(/[,;:\s]+$/, ''));
  if (!cleaned) return '';

  // Convert explicit "Name A and Name B" to "Name A & Name B"
  if (/\s+and\s+/i.test(cleaned) && !cleaned.includes('&')) {
    return cleaned.replace(/\s+and\s+/gi, ' & ');
  }

  // Handle two adjacent First Last pairs decoded from a URL slug without punctuation
  // (e.g. "Mike Singletary Dan Hampton" -> "Mike Singletary & Dan Hampton")
  if (!cleaned.includes('&') && !cleaned.includes(',')) {
    const parts = cleaned.split(/\s+/).filter(Boolean);
    if (parts.length === 4 && parts.every(p => !NAME_SUFFIX_RE.test(p) && !SMALL_WORDS.has(p.toLowerCase()))) {
      return `${parts[0]} ${parts[1]} & ${parts[2]} ${parts[3]}`;
    }
  }

  return cleaned;
}

function inferTeamAndSport(text) {
  const hay = String(text || '');
  const lower = hay.toLowerCase();
  if (!lower) return { team: '', sport: '' };

  for (const [mascotLower, candidates] of Object.entries(AMBIGUOUS_MASCOT_RULES)) {
    const mascotRe = new RegExp(`\\b${mascotLower}\\b`, 'i');
    if (mascotRe.test(lower)) {
      for (const candidate of candidates) {
        if (candidate.keywords.test(lower)) {
          return { team: candidate.team, sport: candidate.sport };
        }
      }
    }
  }

  // Match longer full team names first, then unique mascot names
  const entries = Object.entries(TEAM_MASCOT_MAP);
  for (const [fullTeam] of entries) {
    const esc = fullTeam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${esc}\\b`, 'i').test(hay)) {
      return { team: fullTeam, sport: inferSportFromTeamOrText(fullTeam, hay) };
    }
  }

  for (const [fullTeam, mascot] of entries) {
    const mLower = String(mascot || '').toLowerCase();
    if (!mLower || AMBIGUOUS_MASCOT_RULES[mLower]) continue;
    const esc = mascot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${esc}\\b`, 'i').test(hay)) {
      return { team: fullTeam, sport: inferSportFromTeamOrText(fullTeam, hay) };
    }
  }

  return { team: '', sport: '' };
}

function inferSportFromTeamOrText(fullTeam, hay) {
  const lower = `${fullTeam} ${hay}`.toLowerCase();
  if (/\b(bears|packers|lions|vikings|chiefs|cowboys|eagles|49ers|bills|ravens|bengals|browns|steelers|texans|colts|jaguars|titans|broncos|chargers|raiders|commanders|falcons|saints|buccaneers|seahawks|rams|dolphins|patriots|nfl|football)\b/i.test(lower)) {
    return 'Football';
  }
  if (/\b(yankees|red sox|dodgers|cubs|white sox|braves|astros|phillies|mets|mariners|orioles|tigers|twins|brewers|padres|pirates|reds|guardians|royals|rockies|marlins|nationals|rays|athletics|blue jays|diamondbacks|angels|mlb|baseball)\b/i.test(lower)) {
    return 'Baseball';
  }
  if (/\b(lakers|celtics|bulls|warriors|heat|knicks|nets|spurs|mavericks|nuggets|suns|bucks|sixers|76ers|cavaliers|hawks|hornets|pistons|pacers|clippers|grizzlies|timberwolves|pelicans|thunder|magic|blazers|jazz|wizards|raptors|nba|basketball)\b/i.test(lower)) {
    return 'Basketball';
  }
  if (/\b(bruins|blackhawks|red wings|maple leafs|canadiens|oilers|avalanche|lightning|golden knights|penguins|capitals|flyers|devils|islanders|canucks|flames|kraken|hurricanes|sabres|blues|wild|predators|senators|sharks|ducks|stars|blue jackets|nhl|hockey)\b/i.test(lower)) {
    return 'Hockey';
  }
  return '';
}

function normalizeAuthenticatorName(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/psa/i.test(s)) return 'PSA';
  if (/jsa|spence/i.test(s)) return 'JSA';
  if (/beckett|bgs|bas/i.test(s)) return 'Beckett';
  if (/fanatics/i.test(s)) return 'Fanatics';
  if (/swau/i.test(s)) return 'SWAU';
  if (/b\.?a\.?m/i.test(s)) return 'B.A.M.';
  if (/upper\s*deck|uda/i.test(s)) return 'Upper Deck';
  if (/steiner/i.test(s)) return 'Steiner';
  if (/schwartz/i.test(s)) return 'Schwartz';
  if (/acoa|autographcoa/i.test(s)) return 'ACOA';
  if (/tristar/i.test(s)) return 'Tristar';
  if (/sgc/i.test(s)) return 'SGC';
  if (/cgc/i.test(s)) return 'CGC';
  if (/mlb/i.test(s)) return 'MLB Authenticated';
  if (/nfl/i.test(s)) return 'NFL Authenticated';
  if (/nba/i.test(s)) return 'NBA Authenticated';
  return s;
}

function buildMemorabiliaExtras(title, rawText = '', existing = {}) {
  const combined = `${title || ''} ${rawText || ''}`;
  const lower = combined.toLowerCase();
  const specs = { ...(existing.specs || {}) };
  let brand = existing.brand || '';
  let equipmentModel = existing.equipment_model || '';

  if (/\bspeed\s+mini\s+helmet\b/i.test(lower)) {
    if (!brand) brand = 'Riddell';
    if (!equipmentModel) equipmentModel = 'Riddell Speed Mini Helmet';
    if (!specs['Equipment Model']) specs['Equipment Model'] = 'Riddell Speed Mini Helmet';
  } else if (/\blunar\s+eclipse\b/i.test(lower)) {
    if (!brand) brand = 'Riddell';
    if (!equipmentModel) equipmentModel = 'Riddell Lunar Eclipse Helmet';
    if (!specs['Equipment Model']) specs['Equipment Model'] = 'Riddell Lunar Eclipse Helmet';
  } else if (/\bspeedflex\b/i.test(lower)) {
    if (!brand) brand = 'Riddell';
    if (!equipmentModel) equipmentModel = 'Riddell SpeedFlex';
    if (!specs['Equipment Model']) specs['Equipment Model'] = 'Riddell SpeedFlex';
  } else if (/\briddell\b/i.test(lower)) {
    if (!brand) brand = 'Riddell';
  } else if (/\bschutt\b/i.test(lower)) {
    if (!brand) brand = 'Schutt';
  } else if (/\brawlings\b/i.test(lower)) {
    if (!brand) brand = 'Rawlings';
  } else if (/\bwilson\b/i.test(lower)) {
    if (!brand) brand = 'Wilson';
  } else if (/\bspalding\b/i.test(lower)) {
    if (!brand) brand = 'Spalding';
  } else if (/\bmitchell\s*&\s*ness\b/i.test(lower)) {
    if (!brand) brand = 'Mitchell & Ness';
  } else if (/\blouisville\s+slugger\b/i.test(lower)) {
    if (!brand) brand = 'Louisville Slugger';
  } else if (/\bfender\b/i.test(lower)) {
    if (!brand) brand = 'Fender';
  } else if (/\bgibson\b/i.test(lower)) {
    if (!brand) brand = 'Gibson';
  }

  let authTier = '';
  if (/\bwitnessed\b|\bwitness\s+protection\b|\bitp\b|\bin\s+the\s+presence\b/i.test(lower)) {
    authTier = 'Witnessed';
    if (!specs['Authentication Tier']) specs['Authentication Tier'] = 'Witnessed';
  } else if (/\bfull\s+loa\b|\bletter\s+of\s+authenticity\b/i.test(lower)) {
    authTier = 'Full LOA';
    if (!specs['Authentication Tier']) specs['Authentication Tier'] = 'Full LOA';
  } else if (/\bbasic\s+cert\b|\bcoa\s+card\b/i.test(lower)) {
    authTier = 'Basic Cert';
  }

  let signatureLocation = '';
  const sigLocMatch = combined.match(/(?:signature\s+location|signed\s+location)\s*[:\-]\s*([^\n\r|.]{2,40})/i)
    || combined.match(/\bsigned\s+(?:on\s+)?(?:the\s+)?(side\s+panel|front\s+panel|sweet\s+spot|back\s+number|pick\s*guard|guitar\s+body|album\s+cover|front\s+booklet|crown|visor|bill|brim|barrel|on[- ]?card|side|front|top|back)\b/i);
  if (sigLocMatch) {
    signatureLocation = noEmDash(sigLocMatch[1]);
    specs['Signature Location'] = signatureLocation;
  } else if (/\bsweet\s*spot\b/i.test(lower)) {
    signatureLocation = 'Sweet Spot';
  } else if (/\bpick\s*guard\b/i.test(lower)) {
    signatureLocation = 'Pickguard';
  } else if (/\bon[- ]?card\b/i.test(lower)) {
    signatureLocation = 'On-Card';
  }

  let inkColor = '';
  const inkMatch = combined.match(/(?:ink\s*\/\s*pen\s*color|ink\s*color|pen\s*color)\s*[:\-]\s*([^\n\r|.]{2,35})/i)
    || combined.match(/\b((?:silver|gold|white|red|blue|black|green|orange|purple)\s+(?:paint\s+pen|paint|sharpie|felt[- ]?tip(?:\s+(?:pen|marker))?|marker|ink|ballpoint))\b/i)
    || combined.match(/\bsigned\s+in\s+(silver|gold|white|red|blue|black)\b/i);
  if (inkMatch) {
    inkColor = noEmDash(inkMatch[1]);
  }

  let color = '';
  const colorMatch = combined.match(/\b(?:item\s+|helmet\s+|jersey\s+)?color\s*[:\-]\s*([^\n\r|.]{2,30})/i)
    || combined.match(/\b(royal\s+blue|forest\s+green|matte\s+black|navy\s+blue|navy|black|white|red|blue|green|gold|yellow|orange|purple|silver|gray|grey|maroon|teal|pink|brown|sunburst|chrome|camo|slate)\s+(?:[A-Za-z0-9&'-]+\s+){0,5}(?:jersey|mini\s+helmet|helmet|cap|hat|guitar|glove|trunks|shorts|baseball|football|basketball)\b/i)
    || combined.match(/\b(?:mini[- ]?helmet|helmet|jersey)\s+(?:in\s+|\()(navy|black|white|red|royal\s+blue|blue|green|gold|silver|chrome|camo|matte\s+black)\b/i);
  if (colorMatch) {
    color = noEmDash(colorMatch[1]);
  } else if (/\bchrome\b/i.test(lower) && /\bhelmet\b/i.test(lower)) {
    color = 'Chrome';
  } else if (/\bslate\b/i.test(lower) && /\bhelmet\b/i.test(lower)) {
    color = 'Gray';
  }

  let jerseyStyle = '';
  if (/\bcustom\s+(?:stitched\s+)?jersey\b/i.test(lower)) jerseyStyle = 'Custom Stitched';
  else if (/\bgame[- ]?used\b|\bteam[- ]?issued\b/i.test(lower) && /\bjersey\b/i.test(lower)) jerseyStyle = 'Game-Used / Team-Issued';
  else if (/\bauthentic\b|\bon[- ]?field\b/i.test(lower) && /\bjersey\b/i.test(lower)) jerseyStyle = 'Authentic / On-Field';
  else if (/\breplica\b|\bswingman\b/i.test(lower) && /\bjersey\b/i.test(lower)) jerseyStyle = 'Replica / Swingman';

  let photoFinish = '';
  if (/\bglossy\b/i.test(lower)) photoFinish = 'Glossy';
  else if (/\bmatte\b/i.test(lower)) photoFinish = 'Matte';
  else if (/\bcanvas\b/i.test(lower)) photoFinish = 'Canvas';
  else if (/\blithograph\b/i.test(lower)) photoFinish = 'Lithograph / Print';

  let guitarType = '';
  if (/\bpick\s*guard\b/i.test(lower) && !/\bguitar\b/i.test(lower)) guitarType = 'Pickguard Only';
  else if (/\belectric\s+guitar\b|\bstratocaster\b|\btelecaster\b|\bles\s+paul\b/i.test(lower)) guitarType = 'Electric Guitar';
  else if (/\b38["']?\s*(?:acoustic|display)\b|\bdisplay\s+acoustic\b/i.test(lower)) guitarType = 'Display Acoustic (38")';
  else if (/\bacoustic\s+guitar\b/i.test(lower)) guitarType = 'Full-Size Acoustic';

  const framingStatus = existing.framing_status || '';
  if (framingStatus && !specs['Display / Framing']) {
    specs['Display / Framing'] = framingStatus;
  } else if (/\bmini\s*helmet\b|\bhelmet\b|\bfootball\b|\bbaseball\b|\bbasketball\b/i.test(lower) && !specs['Display / Framing']) {
    specs['Display / Framing'] = 'Unframed';
  }

  let frameDimensions = '';
  const frameDimMatch = combined.match(/frame(?:d)?\s+(?:size|dimensions|measures?)\s*[:\-]?\s*(\d{1,2}\s*x\s*\d{1,2}(?:\s*in(?:ches)?)?)/i);
  if (frameDimMatch) {
    frameDimensions = noEmDash(frameDimMatch[1]);
  }

  return {
    brand,
    equipmentModel,
    authTier,
    signatureLocation,
    inkColor,
    color,
    jerseyStyle,
    photoFinish,
    guitarType,
    frameDimensions,
    specs
  };
}

function buildExtractedPayload({
  title,
  lotRef,
  sourceUrl,
  rawText = '',
  authenticator = '',
  certNumber = '',
  athlete = '',
  team = '',
  sport = '',
  inscription = '',
  dimensions = '',
  framingStatus = '',
  size = '',
  description = '',
  imageUrls = [],
  confidenceNote = ''
}) {
  const cleanTitle = noEmDash(title);
  const titleMeta = extractMetadataFromTitle(cleanTitle);

  let resolvedAthlete = normalizeSignerString(athlete || titleMeta.athlete_person || '');
  if (!resolvedAthlete && cleanTitle) {
    const altMatch = cleanTitle.match(/^(.+?)\s+(?:Signed|Autographed|Auto'd|Inscribed)\b/i);
    if (altMatch) {
      resolvedAthlete = normalizeSignerString(altMatch[1]);
    }
  }

  const inferredTeamSport = inferTeamAndSport(`${cleanTitle} ${rawText}`);
  const resolvedTeam = noEmDash(team || inferredTeamSport.team);
  const resolvedSport = noEmDash(sport || titleMeta.sport_genre || inferredTeamSport.sport);
  const resolvedAuth = normalizeAuthenticatorName(authenticator || titleMeta.authenticator);
  const resolvedCert = noEmDash(certNumber || titleMeta.cert_number).replace(/^#/, '');
  const resolvedCategory = titleMeta.category || 'Other Memorabilia';
  const resolvedType = resolveItemType(resolvedCategory, cleanTitle);
  const resolvedTypeLabel = ITEM_TYPE_PROFILES[resolvedType]?.label || 'Memorabilia / Collectible';
  const resolvedFraming = framingStatus || titleMeta.framing_status || '';
  const resolvedDims = dimensions || titleMeta.dimensions || '';
  const resolvedInscription = noEmDash(inscription || titleMeta.inscription || '');

  const lower = `${cleanTitle} ${rawText}`.toLowerCase();
  const isCustomJersey = /\bcustom\b/.test(lower) && /\bjersey\b/.test(lower);
  const isWearable = resolvedType === ITEM_TYPES.AUTOGRAPHED_APPAREL || resolvedType === ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR;
  const isPickguard = /\b(pickguard|pick\s*guard)\b/.test(lower) && /\bguitar\b/.test(lower);

  const isGameUsed = isAuthenticUsedMemorabilia({ item_name: cleanTitle, notes: rawText });
  const condition = isGameUsed ? 'Authentic Used / Game-Used' : 'Like New';
  const conditionSubheader = isGameUsed ? '' : PRISTINE_DEFAULT_CONDITION_NOTE;

  const extras = buildMemorabiliaExtras(cleanTitle, rawText, {
    framing_status: resolvedFraming
  });

  if (resolvedAuth) {
    extras.specs['Authentication'] = resolvedCert ? `${resolvedAuth} (#${resolvedCert})` : resolvedAuth;
  }
  if (lotRef) {
    extras.specs['Pristine Lot #'] = lotRef;
  }

  const features = [];
  if (resolvedAthlete) features.push(`Hand-signed by ${resolvedAthlete}`);
  if (resolvedAuth) {
    features.push(`Authenticated by ${resolvedAuth}${resolvedCert ? ` (Cert #${resolvedCert})` : ''}`);
  }
  if (resolvedInscription) features.push(`Includes "${resolvedInscription}" inscription`);
  if (extras.equipmentModel) features.push(extras.equipmentModel);

  const uniqueImages = Array.from(new Set(
    (imageUrls || []).map(u => String(u || '').trim()).filter(u => /^https?:\/\//i.test(u))
  ));

  return normalizeExtractedItemPayload({
    title: cleanTitle,
    item_type: resolvedType,
    item_type_label: resolvedTypeLabel,
    category: resolvedCategory,
    product_type: resolvedCategory,
    item_subtype: extras.equipmentModel || extras.jerseyStyle || extras.guitarType || '',
    brand: extras.brand,
    equipment_model: extras.equipmentModel,
    signature_location: extras.signatureLocation,
    signed_surface: extras.signatureLocation,
    ink_color: extras.inkColor,
    color: extras.color,
    jersey_style: extras.jerseyStyle,
    photo_finish: extras.photoFinish,
    guitar_type: extras.guitarType,
    frame_dimensions: extras.frameDimensions,
    condition,
    condition_header: condition,
    condition_subheader: conditionSubheader,
    condition_notes: conditionSubheader,
    athlete: resolvedAthlete,
    team_or_band: resolvedTeam,
    sport_genre: resolvedSport,
    authenticator: resolvedAuth,
    auth_type: extras.authTier,
    cert_number: resolvedCert,
    inscription: resolvedInscription,
    framing_status: resolvedFraming,
    dimensions: resolvedDims,
    size: noEmDash(size),
    is_wearable: isWearable,
    is_custom_jersey: isCustomJersey,
    is_pickguard_guitar: isPickguard,
    source_vendor: 'Pristine Auction',
    source_lot_ref: lotRef || '',
    source_url: sourceUrl || '',
    image_url: uniqueImages[0] || '',
    image_urls: uniqueImages,
    description: noEmDash(description),
    features,
    specs: extras.specs,
    confidence_notes: noEmDash(confidenceNote)
  });
}

/**
 * Parses a Pristine Auction lot URL into structured Outpost item fields.
 * Example: https://www.pristineauction.com/a13638692-Mike-Singletary-Dan-Hampton-Signed-Bears-Speed-Mini-Helmet-JSA
 *
 * @param {string} rawUrl
 * @returns {{ ok: boolean, error?: string, lotRef?: string, url?: string, extracted?: object }}
 */
export function parsePristineAuctionUrl(rawUrl) {
  const normalized = normalizeUrlInput(rawUrl);
  if (!isAllowedPristineUrl(normalized) || !isPristineAuctionUrl(normalized)) {
    return {
      ok: false,
      error: 'Enter a valid pristineauction.com item URL (for example: https://www.pristineauction.com/a13638692-... ).'
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(normalized);
  } catch (_) {
    return { ok: false, error: 'Could not parse Pristine Auction URL.' };
  }

  const pathname = parsedUrl.pathname || '';
  const searchId = parsedUrl.searchParams.get('id') || '';

  let lotRef = '';
  let slugTitle = '';

  const slugMatch = pathname.match(/\/a(\d{5,12})(?:-([^/?#]+))?/i);
  if (slugMatch) {
    lotRef = slugMatch[1];
    slugTitle = formatPristineSlugTitle(slugMatch[2] || '');
  } else {
    const lotPathMatch = pathname.match(/\/(?:lot\/(?:index\/)?|item\/)(\d{5,12})/i);
    if (lotPathMatch) {
      lotRef = lotPathMatch[1];
    } else if (/^\d{5,12}$/.test(searchId)) {
      lotRef = searchId;
    }
  }

  if (!lotRef && !slugTitle) {
    return {
      ok: false,
      error: 'Could not find a Pristine Auction Lot # or item slug in that URL.'
    };
  }

  const extracted = buildExtractedPayload({
    title: slugTitle || `Pristine Auction Lot #${lotRef}`,
    lotRef,
    sourceUrl: parsedUrl.toString(),
    confidenceNote: lotRef
      ? `Parsed from Pristine Auction URL (Lot #${lotRef}). Drop 1-2 photos or use Smart Paste from your open Pristine tab for Cert # and high-res image assets.`
      : 'Parsed from Pristine Auction URL slug.'
  });

  return {
    ok: true,
    lotRef,
    url: parsedUrl.toString(),
    extracted
  };
}

function normalizeExtractedImageUrl(raw) {
  let u = decodeHtmlEntities(String(raw || '').trim());
  if (!u) return '';
  if (u.startsWith('//')) u = `https:${u}`;
  else if (u.startsWith('/_next/image')) {
    try {
      const parsed = new URL(`https://www.pristineauction.com${u}`);
      const inner = parsed.searchParams.get('url');
      if (inner) return normalizeExtractedImageUrl(inner);
    } catch (_) {}
  } else if (u.startsWith('/')) {
    u = `https://www.pristineauction.com${u}`;
  }
  return u;
}

function isUsefulPristineImageUrl(url) {
  const u = normalizeExtractedImageUrl(url);
  if (!/^https?:\/\//i.test(u)) return false;
  const lower = u.toLowerCase();
  if (/\.(?:svg|ico)(?:\?|$)/i.test(lower)) return false;
  if (/(?:^|[/_-])(?:logo|avatar|favicon|sprite|placeholder|spinner|pixel|analytics|cloudflare|visa|mastercard|amex|discover|paypal|apple-pay|facebook|instagram|twitter|tiktok|youtube)(?:[/_.-]|$)/i.test(lower)) {
    return false;
  }
  return /\.(?:jpe?g|png|webp|avif)(?:\?|$)/i.test(lower)
    || /pristineauction\.com\/.*(?:uploads|images|lot|media|catalog|products|auction)/i.test(lower)
    || /cloudfront\.net|amazonaws\.com|imgix\.net/i.test(lower);
}

function extractImagesFromHtml(html) {
  const found = [];
  if (!html) return found;

  const pushIfUseful = (raw) => {
    const norm = normalizeExtractedImageUrl(raw);
    if (norm && isUsefulPristineImageUrl(norm)) found.push(norm);
  };

  const ogMatches = html.matchAll(/<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["'][^>]+content=["']([^"']+)["']/gi);
  for (const m of ogMatches) {
    pushIfUseful(m[1]);
  }

  const imgMatches = html.matchAll(/<(?:img|source|a)[^>]+(?:src|data-src|data-original|data-full-src|data-zoom-image|data-large|href)=["']([^"']+)["']/gi);
  for (const m of imgMatches) {
    pushIfUseful(m[1]);
  }

  const srcsetMatches = html.matchAll(/srcset=["']([^"']+)["']/gi);
  for (const m of srcsetMatches) {
    const candidates = String(m[1] || '')
      .split(',')
      .map(part => part.trim().split(/\s+/)[0])
      .filter(Boolean);
    if (candidates.length > 0) {
      pushIfUseful(candidates[candidates.length - 1]);
    }
  }

  const bgMatches = html.matchAll(/background(?:-image)?\s*:\s*url\(["']?([^"')]+)["']?\)/gi);
  for (const m of bgMatches) {
    pushIfUseful(m[1]);
  }

  const jsonUrlMatches = html.matchAll(/["'](https?:\/\/[^"'\s\\]+\.(?:jpe?g|png|webp|avif)(?:\?[^"'\s\\]*)?)["']/gi);
  for (const m of jsonUrlMatches) {
    pushIfUseful(m[1]);
  }

  return Array.from(new Set(found)).slice(0, 12);
}

/**
 * Parses copied Pristine Auction page text or pasted HTML (from the user's open browser tab),
 * optionally combined with a Pristine Auction URL hint.
 *
 * @param {string} rawInput
 * @param {string} [urlHint]
 * @returns {{ ok: boolean, isChallengePage?: boolean, error?: string, extracted?: object }}
 */
export function parsePristineAuctionHtmlOrText(rawInput, urlHint = '') {
  const input = String(rawInput || '').trim();
  const cleanUrlHint = normalizeUrlInput(urlHint);

  if (!input && cleanUrlHint) {
    return parsePristineAuctionUrl(cleanUrlHint);
  }
  if (!input) {
    return {
      ok: false,
      error: 'Paste a Pristine Auction item URL or copied page text/HTML first.'
    };
  }

  // If the pasted text itself is just a single Pristine URL
  if (!input.includes('\n') && isPristineAuctionUrl(input)) {
    return parsePristineAuctionUrl(input);
  }

  const looksLikeHtml = /<(?:html|body|div|h1|meta|title|img|span|p)\b/i.test(input);
  const plainText = looksLikeHtml ? stripHtmlTags(input) : input;

  if (/(?:just a moment\.\.\.|verify you are human|enable javascript and cookies to continue|_cf_chl_opt)/i.test(input)) {
    return {
      ok: false,
      isChallengePage: true,
      error: 'That HTML appears to be a browser verification screen rather than the loaded item page. Copy the text from inside the loaded Pristine item page after it finishes opening.'
    };
  }

  const urlParsed = cleanUrlHint && isPristineAuctionUrl(cleanUrlHint)
    ? parsePristineAuctionUrl(cleanUrlHint)
    : null;
  const fallbackUrlData = urlParsed?.ok ? urlParsed.extracted : {};

  let htmlTitle = '';
  let htmlDesc = '';
  let imageUrls = [];

  if (looksLikeHtml) {
    const ogTitle = input.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    const h1Match = input.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const titleTag = input.match(/<title>([\s\S]*?)<\/title>/i);
    htmlTitle = decodeHtmlEntities(stripHtmlTags(
      (ogTitle?.[1] || h1Match?.[1] || titleTag?.[1] || '')
    ))
      .replace(/\s*\|\s*Pristine\s*Auction.*$/i, '')
      .replace(/\s*-\s*Pristine\s*Auction.*$/i, '')
      .trim();

    const ogDesc = input.match(/<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]+content=["']([^"']+)["']/i);
    if (ogDesc?.[1]) {
      htmlDesc = noEmDash(decodeHtmlEntities(ogDesc[1]));
    }
    imageUrls = extractImagesFromHtml(input);
  }

  // Extract Lot / Auction ID from text or URL
  const lotMatch = plainText.match(/\b(?:Auction\s*ID|Lot\s*#?|Item\s*ID|Pristine\s*ID)\s*[:#]?\s*a?(\d{5,12})\b/i);
  const lotRef = lotMatch?.[1] || fallbackUrlData.source_lot_ref || '';

  // Extract Title from plain text if HTML tags did not provide one
  let candidateTitle = htmlTitle;
  if (!candidateTitle) {
    const lines = plainText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l.length >= 8 && !/^(?:home|auctions?|sign in|register|bid now|current bid|auction id|lot #)/i.test(l));
    const sigLine = lines.find(l => /\b(?:signed|autographed|jsa|beckett|psa|fanatics|helmet|jersey|photo|baseball|football|basketball|guitar)\b/i.test(l));
    candidateTitle = sigLine || lines[0] || '';
    candidateTitle = candidateTitle
      .replace(/\s*\|\s*Pristine\s*Auction.*$/i, '')
      .replace(/^(?:Title|Item)\s*:\s*/i, '')
      .trim();
  }
  if (!candidateTitle && fallbackUrlData.title) {
    candidateTitle = fallbackUrlData.title;
  }
  if (!candidateTitle) {
    return {
      ok: false,
      error: 'Could not detect an item title from the pasted content. Paste the Pristine Auction URL or full lot description text.'
    };
  }

  // Extract COA Authenticator and Certificate Number from text
  let authenticator = '';
  const authLineMatch = plainText.match(/\b(?:Authentication|Authenticator|COA|Authenticated\s+By)\s*[:\-]\s*([A-Za-z0-9/.\s&-]{2,40})/i);
  if (authLineMatch) {
    authenticator = normalizeAuthenticatorName(authLineMatch[1]);
  }
  if (!authenticator) {
    authenticator = fallbackUrlData.authenticator || '';
  }

  const certMatch = plainText.match(
    /\b(?:Certificate\s*(?:Number|No\.?|#)|Cert(?:ification)?\s*(?:Number|No\.?|#)|Hologram\s*(?:Number|No\.?|#)|Serial\s*(?:Number|No\.?|#)|COA\s*#|(?:JSA|PSA|BAS|BGS|Beckett)\s*(?:Cert(?:ificate)?\s*)?#)\s*[:#-]?\s*([A-Za-z0-9-]{4,20})\b/i
  );
  const certNumber = certMatch ? certMatch[1].trim() : '';

  const extractInscriptions = (text = '') => {
    const srcText = String(text || '');
    // 1. Quotes directly preceding "inscription(s)" (e.g. with "HOF 98" and "HOF 02" inscriptions)
    const preMatch = srcText.match(
      /(?:["'][^"'\n\r]{1,40}["'](?:\s*(?:,|&|and|\/)\s*)?){1,4}\s*inscriptions?\b/i
    );
    if (preMatch) {
      const quotes = [...preMatch[0].matchAll(/"([^"\n\r]{1,40})"|'([^'\n\r]{1,40})'/g)]
        .map(m => (m[1] || m[2] || '').trim())
        .filter(Boolean);
      if (quotes.length > 0) return quotes.join(' / ');
    }

    // 2. Quotes following "Inscribed" / "Inscription:" / "adding the inscription"
    const inscContextMatch = srcText.match(
      /\b(?:inscriptions?|inscribed|adding(?:\s+the\s+inscription)?)\s*(?::|-|\s+(?=["']))([^\n\r.]{2,120})/i
    );
    if (inscContextMatch) {
      const clause = inscContextMatch[1];
      const quotes = [...clause.matchAll(/"([^"\n\r]{1,40})"|'([^'\n\r]{1,40})'/g)]
        .map(m => (m[1] || m[2] || '').trim())
        .filter(Boolean);
      if (quotes.length > 0) return quotes.join(' / ');
    }

    // 3. Unquoted fallback after Inscription: or Inscribed
    const singleMatch = srcText.match(
      /\b(?:inscription|inscribed)\s*[:\-]?\s*(?:"([^"\n\r]{1,60})"|'([^'\n\r]{1,60})'|([A-Za-z0-9#!?&,'/\-\s]{2,50}))/i
    );
    if (singleMatch) {
      const rawInsc = (singleMatch[1] || singleMatch[2] || singleMatch[3] || '').trim();
      if (rawInsc && !/^(?:by|with|in|on|yes|none|no|n\/a)\b/i.test(rawInsc)) {
        return rawInsc.replace(/\s+(?:and|with)\s+(?:the|a|an|jsa|beckett|psa).*$/i, '').trim();
      }
    }
    return '';
  };

  const inscription = extractInscriptions(plainText) || extractInscriptions(candidateTitle);

  const sizeMatch = plainText.match(/\bSize\s*[:\-]\s*([A-Za-z0-9/.-]{1,12})\b/i);
  const size = sizeMatch ? sizeMatch[1].trim() : '';

  const dimMatch = plainText.match(/\b(?:Dimensions|Measurements|Measures)\s*[:\-]\s*([^\n\r|.]{3,40})/i)
    || plainText.match(/\b(8\s*x\s*10|11\s*x\s*14|16\s*x\s*20|18\s*x\s*24|24\s*x\s*36)\b/i);
  const dimensions = dimMatch ? noEmDash(dimMatch[1]).replace(/\s*x\s*/gi, 'x') : '';

  let framingStatus = '';
  if (/\bcustom\s+framed\s+and\s+matted\b|\bframed\s*\+\s*matted\b/i.test(plainText)) {
    framingStatus = 'Framed + Matted';
  } else if (/\bcustom\s+framed\b|\bprofessionally\s+framed\b/i.test(plainText)) {
    framingStatus = 'Framed';
  }

  // Extract a clean description snippet
  let description = htmlDesc;
  if (!description && plainText.length > candidateTitle.length + 20) {
    const descMatch = plainText.match(/\b(?:Description|Item\s+Details|Lot\s+Description)\s*[:\-]\s*([\s\S]{15,600})/i);
    if (descMatch) {
      description = descMatch[1].split(/\n\s*\n/)[0].trim();
    } else if (plainText.length <= 500) {
      description = plainText;
    }
  }

  const extracted = buildExtractedPayload({
    title: candidateTitle,
    lotRef,
    sourceUrl: cleanUrlHint || fallbackUrlData.source_url || '',
    rawText: plainText,
    authenticator,
    certNumber,
    athlete: fallbackUrlData.athlete,
    team: fallbackUrlData.team_or_band,
    sport: fallbackUrlData.sport_genre,
    inscription,
    dimensions,
    framingStatus,
    size,
    description,
    imageUrls,
    confidenceNote: `Extracted from Pristine Auction${lotRef ? ` Lot #${lotRef}` : ''}${imageUrls.length > 0 ? ` with ${imageUrls.length} image URL(s)` : ''}.`
  });

  return {
    ok: true,
    lotRef,
    url: cleanUrlHint || fallbackUrlData.source_url || '',
    extracted
  };
}
