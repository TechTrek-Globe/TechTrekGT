/**
 * Normalizes trip-date availability badge styles for Poland 2026 POI cards.
 */
export function getTripStatusMeta(item) {
  if (!item?.tripStatus) return null;
  const status = String(item.tripStatus).toLowerCase();
  if (status === 'closed') {
    return {
      status: 'closed',
      label: item.tripStatusLabel || 'CLOSED on travel dates',
      badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-400/50',
      dotClass: 'bg-rose-400',
    };
  }
  if (status === 'partial') {
    return {
      status: 'partial',
      label: item.tripStatusLabel || 'Partial hours on trip dates',
      badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-400/40',
      dotClass: 'bg-amber-400',
    };
  }
  return {
    status: 'open',
    label: item.tripStatusLabel || 'Open on trip dates',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/35',
    dotClass: 'bg-emerald-400',
  };
}
