/**
 * canonicalMetrics.js - Single canonical selector layer for Dashboard,
 * Sidebar, Inventory, and Item Edit Modal counts so conflicting labels
 * become impossible by construction (T1 + T2).
 * Pure ESM (zero React/DOM imports).
 */

import { computeListingCompleteness } from '../../functions/utils/listingCompleteness.js';

export const BLOCKER_DEDUCTION_CODES = new Set([
  'missing_ebay_title',
  'title_too_long',
  'missing_photos',
  'missing_condition',
  'missing_category_id',
  'missing_required_aspects',
  'missing_condition_descriptors',
  'missing_cert_number',
  'price_zero_or_missing',
  'price_below_floor'
]);

/**
 * Canonical single-item Readiness selector for EditModalSummaryBar,
 * EditTabNav, and EditTabReadiness so verdict, score, check count, badge,
 * and Fix now CTA cannot contradict each other (T2).
 *
 * Examples:
 *   - OP-261116-PG6L (score 89, Photos 5/15 with 2 photos, photos_under_4):
 *     verdict: 'Can Improve', grade: 'Good', passedChecks: 7, totalChecks: 8,
 *     blockerCount: 0, recommendedCount: 1, badgeCount: 1, ctaLabel: 'Fix now',
 *     summaryPill: '89/100 - 1 fix' (never 'Ready 6/6').
 *   - 100/100 with zero deductions:
 *     verdict: 'Ready', badgeCount: 0, ctaLabel: null, summaryPill: 'Ready 100/100'.
 */
export function selectItemReadiness({
  completeness = null,
  item = null,
  form = null,
  syncSettings = null,
  isSold = false
} = {}) {
  const sold = Boolean(isSold || form?.status === 'Sold' || item?.status === 'Sold');
  if (sold) {
    return {
      isSold: true,
      verdict: 'Sold',
      tone: 'slate',
      score: null,
      grade: null,
      passedChecks: 0,
      totalChecks: 0,
      blockerCount: 0,
      recommendedCount: 0,
      totalIssues: 0,
      badgeCount: 0,
      ctaLabel: null,
      summaryPill: 'Sold',
      deductions: [],
      categories: [],
      excludedNote: '',
      completeness: null
    };
  }

  let effectiveCompleteness = completeness && Array.isArray(completeness.categories)
    ? completeness
    : null;

  if (!effectiveCompleteness && (item || form)) {
    const trackShippingPackage = Number(syncSettings?.track_shipping_package ?? 1) !== 0;
    const trackStorageLocation = Number(syncSettings?.track_storage_location ?? 1) !== 0;
    effectiveCompleteness = computeListingCompleteness(
      { ...(item || {}), ...(form || {}) },
      { trackShippingPackage, trackStorageLocation }
    );
  }

  if (!effectiveCompleteness) {
    return {
      isSold: false,
      verdict: 'Loading',
      tone: 'slate',
      score: null,
      grade: null,
      passedChecks: 0,
      totalChecks: 0,
      blockerCount: 0,
      recommendedCount: 0,
      totalIssues: 0,
      badgeCount: 0,
      ctaLabel: null,
      summaryPill: '--/100',
      deductions: [],
      categories: [],
      excludedNote: '',
      completeness: null
    };
  }

  const categories = Array.isArray(effectiveCompleteness.categories)
    ? effectiveCompleteness.categories
    : [];
  const score = Number.isFinite(Number(effectiveCompleteness.score))
    ? Math.round(Number(effectiveCompleteness.score))
    : 0;
  const grade = effectiveCompleteness.grade || 'Poor';
  const belowFloor = Boolean(effectiveCompleteness?.health_checks?.belowFloor);
  const totalChecks = categories.length;
  const passedChecks = categories.filter(c => Number(c.earned || 0) >= Number(c.max || 0)).length;

  const rawDeductions = categories.flatMap(c =>
    (Array.isArray(c.deductions) ? c.deductions : []).map(d => ({
      ...d,
      categoryKey: c.key || '',
      categoryLabel: c.label || '',
      severity: BLOCKER_DEDUCTION_CODES.has(d?.code) ? 'blocker' : 'recommended'
    }))
  );

  rawDeductions.sort((a, b) => {
    const aBlk = a.severity === 'blocker' ? 1 : 0;
    const bBlk = b.severity === 'blocker' ? 1 : 0;
    if (bBlk !== aBlk) return bBlk - aBlk;
    return (Number(b.points) || 0) - (Number(a.points) || 0);
  });

  const blockerCount = rawDeductions.filter(d => d.severity === 'blocker').length;
  const recommendedCount = rawDeductions.length - blockerCount;
  const totalIssues = rawDeductions.length;
  const fixWord = totalIssues === 1 ? 'fix' : 'fixes';

  let verdict = 'Ready';
  let tone = 'emerald';
  let ctaLabel = null;
  let summaryPill = `Ready ${score}/100`;

  if (blockerCount > 0) {
    verdict = 'Needs Fixes';
    tone = (score < 60 || belowFloor) ? 'rose' : 'amber';
    ctaLabel = 'Fix now';
    summaryPill = `${score}/100 - ${totalIssues} ${fixWord}`;
  } else if (recommendedCount > 0) {
    verdict = 'Can Improve';
    tone = score >= 80 ? 'cyan' : 'amber';
    ctaLabel = 'Fix now';
    summaryPill = `${score}/100 - ${totalIssues} ${fixWord}`;
  }

  return {
    isSold: false,
    verdict,
    tone,
    score,
    grade,
    passedChecks,
    totalChecks,
    blockerCount,
    recommendedCount,
    totalIssues,
    badgeCount: totalIssues,
    ctaLabel,
    summaryPill,
    deductions: rawDeductions,
    categories,
    excludedNote: effectiveCompleteness.excluded_note || '',
    completeness: effectiveCompleteness
  };
}

/**
 * Canonical Attention count selector.
 * Source: GET /api/attention?status=open -> counts.critical + counts.warning + counts.actionable
 * Excludes passive info store reports.
 */
export function selectAttentionCounts(attentionSummary) {
  const counts = attentionSummary?.counts || {};
  const critical = Number(counts.critical || 0);
  const warning = Number(counts.warning || 0);
  const actionable = Number(counts.actionable || 0);
  const info = Number(counts.info || 0);
  const storeReportsCount = Number(counts.store_reports_count || 0);
  return {
    critical,
    warning,
    actionable,
    actionableTotal: critical + warning + actionable,
    info,
    storeReportsCount,
    basis: 'Open critical + warning + actionable items (excludes passive info store reports)'
  };
}

/**
 * Canonical Listing Completeness / Quality selector.
 * Source: GET /api/items/completeness?status=Listed,Available
 */
export function selectCompletenessCounts(completenessSummary) {
  const s = completenessSummary || {};
  const byGrade = s.by_grade || {};
  const total = Number(s.total || 0);
  const avgScore = Number(s.avg_score || 0);
  const poorCount = Number(byGrade.Poor || 0);
  const needsWorkCount = Number(byGrade['Needs Work'] || 0);
  const aboveMarket = Number(s.above_market || 0);
  const belowMarket = Number(s.below_market || 0);
  const staleOrMissingComps = Number(s.no_snapshot || 0) + Number(s.stale || 0);
  return {
    total,
    avgScore,
    poorCount,
    needsWorkCount,
    aboveMarket,
    belowMarket,
    staleOrMissingComps,
    basis: 'Listed + Available items'
  };
}

/**
 * Canonical Outpost item status counts selector.
 * Source: GET /api/items/enriched -> status_counts (SQL GROUP BY i.status, non-Sold).
 * Strictly separate from Facebook channel drafts (channels_summary.fb_draft).
 */
export function selectStatusCounts(statusCounts = {}, totalCount = 0) {
  const raw = statusCounts && typeof statusCounts === 'object' ? statusCounts : {};
  const keys = Object.keys(raw);
  const byStatus = {};
  let sum = 0;
  for (const k of keys) {
    const val = Number(raw[k] || 0);
    byStatus[k] = val;
    sum += val;
  }
  return {
    all: keys.length > 0 ? sum : Number(totalCount || 0),
    listed: Number(byStatus.Listed || 0),
    available: Number(byStatus.Available || 0),
    draft: Number(byStatus.Draft || 0),
    keptForSelf: Number(byStatus['Kept for Self'] || 0),
    unsold: Number(byStatus.Unsold || 0),
    returned: Number(byStatus.Returned || 0),
    byStatus,
    basis: 'Outpost item status (excludes Sold and Facebook drafts)'
  };
}

function isLowOrMissingPhotoDeduction(code) {
  const c = String(code || '').toLowerCase();
  return c === 'photos_none' || c === 'photos_missing' || c === 'photos_under_4' || c === 'photo_missing';
}

/**
 * Canonical Photo Health selector.
 * Separates:
 *   1. Link & eBay match checks (GET /api/photos/summary -> broken, parity_drift, mismatch_flagged, duplicate_groups)
 *   2. Readiness photo-count gaps (0 photos or <4 photos attached) from completenessMap / completenessSummary
 */
export function selectPhotoHealth(photoSummary = null, completenessMapOrSummary = null) {
  const ps = photoSummary || {};
  const checked = Number(ps.checked || 0);
  const broken = Number(ps.broken || 0);
  const parityDrift = Number(ps.parity_drift || 0);
  const mismatchFlagged = Number(ps.mismatch_flagged || 0);
  const duplicateGroups = Number(ps.duplicate_groups || 0);
  const linkIssuesTotal = broken + parityDrift + mismatchFlagged + duplicateGroups;

  let lowOrMissingPhotoCount = 0;
  if (completenessMapOrSummary && typeof completenessMapOrSummary === 'object') {
    if (typeof completenessMapOrSummary.listed_photos_under_4_count === 'number') {
      lowOrMissingPhotoCount = completenessMapOrSummary.listed_photos_under_4_count;
    } else if (typeof completenessMapOrSummary.low_or_missing_photos === 'number') {
      lowOrMissingPhotoCount = completenessMapOrSummary.low_or_missing_photos;
    } else if (typeof completenessMapOrSummary.total === 'number' && completenessMapOrSummary.by_grade) {
      // Summary object without per-item map
      lowOrMissingPhotoCount = Number(completenessMapOrSummary.missing_photo || 0) + Number(completenessMapOrSummary.under_4_photos || 0);
    } else {
      // Per-item completenessMap { [itemId]: { status, deductions/top_deductions, photo_count, photo_source, listed_photos_under_4 } }
      for (const row of Object.values(completenessMapOrSummary)) {
        if (!row || typeof row !== 'object') continue;
        if (row.bundle_parent_id) continue;
        if (typeof row.status === 'string' && row.status !== 'Listed') continue;
        if (typeof row.listed_photos_under_4 === 'boolean') {
          if (row.listed_photos_under_4) lowOrMissingPhotoCount += 1;
          continue;
        }
        const photoSource = String(row.photo_source ?? row.photoSource ?? '');
        if (photoSource === 'outpost_image_count') continue;
        const deductions = [
          ...(Array.isArray(row.deductions) ? row.deductions : []),
          ...(Array.isArray(row.top_deductions) ? row.top_deductions : [])
        ];
        const hasPhotoGap = deductions.some(d => isLowOrMissingPhotoDeduction(d?.code || d));
        const rawPhotoCount = row.photo_count ?? row.photoCount;
        const photoCount = rawPhotoCount === undefined || rawPhotoCount === null ? NaN : Number(rawPhotoCount);
        if (hasPhotoGap || (Number.isFinite(photoCount) && photoCount < 4)) {
          lowOrMissingPhotoCount += 1;
        }
      }
    }
  }

  return {
    checked,
    broken,
    parityDrift,
    mismatchFlagged,
    duplicateGroups,
    linkIssuesTotal,
    lowOrMissingPhotoCount,
    linkBasis: `${checked} checked`,
    countBasis: 'Listed items (<4 photos or 0 photos)'
  };
}

/**
 * Canonical Portfolio Value selector with explicit scope/basis labels.
 * Distinguishes Dashboard "Listed Asking Value" (Listed only) from
 * Inventory "Active Asking Value" (Available + Listed + Draft) and Filtered scope.
 */
export function selectPortfolioValue({
  dashboardInventory = null,
  enrichedKpis = null,
  isFiltered = false,
  filteredCost = 0,
  filteredListValue = 0,
  filteredCount = 0
} = {}) {
  if (dashboardInventory) {
    return {
      cost: Number(dashboardInventory.capital_tied_up || 0),
      listValue: Number(dashboardInventory.listed_potential_revenue || 0),
      costBasis: 'Listed + Available',
      listValueBasis: 'Listed items only'
    };
  }
  if (isFiltered) {
    const n = Number(filteredCount || 0);
    return {
      cost: Number(filteredCost || 0),
      listValue: Number(filteredListValue || 0),
      costBasis: `Filtered (${n} ${n === 1 ? 'item' : 'items'})`,
      listValueBasis: `Filtered (${n} ${n === 1 ? 'item' : 'items'})`
    };
  }
  return {
    cost: Number(enrichedKpis?.total_landed_cost ?? 0),
    listValue: Number(enrichedKpis?.total_list_value ?? 0),
    costBasis: 'All Active (Available + Listed + Draft)',
    listValueBasis: 'All Active (Available + Listed + Draft)'
  };
}

/**
 * Canonical Aging / Reprice count selector.
 * Source: GET /api/dashboard -> aging_summary (Listed >30d, excl. bundle children).
 */
export function selectAgingRepriceCount(agingSummary = null) {
  const a = agingSummary || {};
  const freshCount = Number(a.fresh_count || 0);
  const decay10Count = Number(a.decay_10_count || 0);
  const decay20Count = Number(a.decay_20_count || 0);
  const clearanceCount = Number(a.liquidation_count || 0);
  const lockedAgedCount = Number(a.locked_aged_count || 0);
  const candidatesCount = Number(a.aging_candidates_count ?? (decay10Count + decay20Count + clearanceCount));
  const totalListedAged = Number(a.total_listed_aged ?? (freshCount + decay10Count + decay20Count + clearanceCount));
  return {
    candidatesCount,
    freshCount,
    decay10Count,
    decay20Count,
    clearanceCount,
    lockedAgedCount,
    totalListedAged,
    basis: 'Listed >30d (excl. bundle children)'
  };
}
