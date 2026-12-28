/**
 * AI-008 Issue 18: Identity-only comps query builder.
 * Prevents sibling/invoice/lot/SKU/order leakage into market comps queries.
 */

function cleanStr(val) {
  return String(val ?? '').trim();
}

export function buildIdentityOnlyCompsQuery(item = {}, attrs = {}) {
  const parts = [];
  const subject = cleanStr(item.athlete_person || attrs.athlete_person || attrs.artist || '');
  const teamOrBand = cleanStr(item.team_or_band || attrs.team_or_band || attrs.band || '');
  const subtype = cleanStr(item.item_subtype || attrs.item_subtype || attrs.media_format || item.item_type || '');
  const authenticator = cleanStr(item.authenticator || attrs.authenticator || '');

  if (subject) parts.push(subject);
  if (teamOrBand && !subject.toLowerCase().includes(teamOrBand.toLowerCase())) {
    parts.push(teamOrBand);
  }
  if (subtype) parts.push(subtype);

  const isSigned = Boolean(
    item.signed ||
    attrs.signed ||
    authenticator ||
    cleanStr(item.cert_number || attrs.cert_number || '')
  );
  if (isSigned) {
    parts.push('Signed');
  }
  if (authenticator && !/^(raw|uncertified|none|n\/a|other)$/i.test(authenticator)) {
    parts.push(authenticator);
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function isSiblingCompLeakage(compTitle = '', { item = {}, siblingCerts = [] } = {}) {
  const title = cleanStr(compTitle).toUpperCase();
  if (!title) return false;
  const ownCert = cleanStr(item.cert_number || '').toUpperCase();
  for (const certRaw of siblingCerts || []) {
    const cert = cleanStr(certRaw).toUpperCase();
    if (!cert || cert === ownCert) continue;
    if (title.includes(cert)) return true;
  }
  return false;
}
