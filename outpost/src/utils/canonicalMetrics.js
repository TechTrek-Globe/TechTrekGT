/**
 * canonicalMetrics.js - Single canonical selector layer for Dashboard,
 * Sidebar, and Inventory counts so conflicting labels become impossible
 * by construction (T1).
 * Pure ESM (zero React/DOM imports).
 */

/**
 * Canonical Attention count selector.
 * Source: GET /api/attention?status=open -> counts.critical + counts.warning
 * Excludes info alerts and standing store reports.
 */
export function selectAttentionCounts(attentionSummary) {
  const counts = attentionSummary?.counts || {};
  const critical = Number(counts.critical || 0);
  const warning = Number(counts.warning || 0);
  const info = Number(counts.info || 0);
  const storeReportsCount = Number(counts.store_reports_count || 0);
  return {
    critical,
    warning,
    actionableTotal: critical + warning,
    info,
    storeReportsCount,
    basis: 'Open critical + warning items (excludes info and store reports)'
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
    if (typeof completenessMapOrSummary.low_or_missing_photos === 'number') {
      lowOrMissingPhotoCount = completenessMapOrSummary.low_or_missing_photos;
    } else if (typeof completenessMapOrSummary.total === 'number' && completenessMapOrSummary.by_grade) {
      // Summary object without per-item map
      lowOrMissingPhotoCount = Number(completenessMapOrSummary.missing_photo || 0) + Number(completenessMapOrSummary.under_4_photos || 0);
    } else {
      // Per-item completenessMap { [itemId]: { deductions: [...] } }
      for (const row of Object.values(completenessMapOrSummary)) {
        if (!row || typeof row !== 'object') continue;
        const deductions = Array.isArray(row.deductions) ? row.deductions : [];
        const hasPhotoGap = deductions.some(d => isLowOrMissingPhotoDeduction(d?.code || d));
        const photoCount = Number(row.photo_count ?? row.photoCount);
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
    countBasis: 'Listed + Available (<4 photos or 0 photos)'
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
