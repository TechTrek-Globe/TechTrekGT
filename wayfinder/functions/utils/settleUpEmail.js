// TechTrek Wayfinder - Colored Settle-Up Summary Email Builder & Sender
// Uses Cloudflare Workers Email Routing via dispatchEmail (inviteEmail.js).
// Mirrors the dark-mode KPI strip, Prepaid vs. On-Trip bar, Category Share bars,
// and itemized per-person expense breakdown in email-safe inline HTML tables.

import { dispatchEmail } from './inviteEmail.js';

const ON_TRIP_PREFIX_RE = /^(?:trip|tip)\s+expense\s*[-:]\s*/i;

const CATEGORY_META = {
  flight: { label: 'Flights', color: '#38bdf8' },
  lodging: { label: 'Hotels', color: '#34d399' },
  transit: { label: 'Rail/Trans', color: '#fbbf24' },
  activity: { label: 'Activities', color: '#a78bfa' },
  dining: { label: 'Dining', color: '#fb923c' },
  market: { label: 'Markets', color: '#c084fc' },
  other: { label: 'Other', color: '#94a3b8' },
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function normalizeCat(cat) {
  const c = String(cat || 'other').toLowerCase();
  if (c === 'hotel') return 'lodging';
  if (c === 'train' || c === 'rail') return 'transit';
  if (c === 'restaurant') return 'dining';
  if (c === 'excursion' || c === 'tour') return 'activity';
  return CATEGORY_META[c] ? c : 'other';
}

function getTiming(exp) {
  if (!exp) return 'prepaid';
  if (exp.expense_timing === 'on_trip') return 'on_trip';
  return ON_TRIP_PREFIX_RE.test(String(exp.description || '').trim()) ? 'on_trip' : 'prepaid';
}

function cleanTitle(desc = '') {
  const raw = String(desc || '').trim();
  if (!ON_TRIP_PREFIX_RE.test(raw)) return raw;
  return raw.replace(ON_TRIP_PREFIX_RE, '').trim() || raw;
}

function fmtMoney(amount, currency = 'USD') {
  const num = Number(amount) || 0;
  const cur = String(currency || 'USD').toUpperCase();
  const formatted = num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (cur === 'USD') return `$${formatted}`;
  if (cur === 'EUR') return `€${formatted}`;
  if (cur === 'GBP') return `£${formatted}`;
  return `${formatted} zł`;
}

function convertRaw(amount, fromCur, toCur, plnPerUnit) {
  const from = String(fromCur || 'PLN').toUpperCase();
  const to = String(toCur || 'PLN').toUpperCase();
  const num = Number(amount) || 0;
  if (from === to) return num;
  const fRate = Number(plnPerUnit[from]) > 0 ? Number(plnPerUnit[from]) : 1.0;
  const tRate = Number(plnPerUnit[to]) > 0 ? Number(plnPerUnit[to]) : 1.0;
  return (num * fRate) / tRate;
}

const toCents = (v) => Math.round(Number(v || 0) * 100);
const fromCents = (c) => Math.round(Number(c || 0)) / 100;

/**
 * Compute full settle-up summary data strictly from D1 records for one recipient.
 */
export function buildRecipientSummary({
  recipient,
  expenses = [],
  settlements = [],
  displayCurrency = 'USD',
  plnPerUnit = { PLN: 1, USD: 3.73, EUR: 4.30, GBP: 4.95 },
  tripDays = 10,
}) {
  const cur = String(displayCurrency || 'USD').toUpperCase();
  let totalRaw = 0;
  let prepaidRaw = 0;
  let onTripRaw = 0;
  let prepaidCount = 0;
  let onTripCount = 0;
  const catTotals = {};
  for (const k of Object.keys(CATEGORY_META)) catTotals[k] = 0;

  let paidRaw = 0;
  let owedRaw = 0;
  let sentRaw = 0;
  let recRaw = 0;

  // Map settled cents per split_id
  const settledBySplit = new Map();
  for (const st of settlements) {
    if (st.split_id) {
      settledBySplit.set(st.split_id, (settledBySplit.get(st.split_id) || 0) + toCents(st.amount));
    }
    const amtDisp = convertRaw(Number(st.amount || 0), st.currency || 'PLN', cur, plnPerUnit);
    if (st.from_user_id === recipient.id) sentRaw += amtDisp;
    if (st.to_user_id === recipient.id) recRaw += amtDisp;
  }

  // Pairwise balances to compute counterparty direction label
  const netByUser = new Map();
  const namesByUser = new Map();

  const itemRows = [];

  for (const exp of expenses) {
    const expCur = String(exp.currency_original || 'PLN').toUpperCase();
    const expAmt = Number(exp.amount_original || 0);
    const expDisp = convertRaw(expAmt, expCur, cur, plnPerUnit);
    const payerId = exp.paid_by_user_id || exp.user_id;
    const payerName = exp.paid_by_name || 'Member';
    const timing = getTiming(exp);
    const cat = normalizeCat(exp.category);

    totalRaw += expDisp;
    catTotals[cat] = (catTotals[cat] || 0) + expDisp;
    if (timing === 'on_trip') {
      onTripRaw += expDisp;
      onTripCount += 1;
    } else {
      prepaidRaw += expDisp;
      prepaidCount += 1;
    }

    if (payerId) {
      namesByUser.set(payerId, payerName);
      netByUser.set(payerId, (netByUser.get(payerId) || 0) + expDisp);
    }
    if (payerId === recipient.id) {
      paidRaw += expDisp;
    }

    const splits = exp.splits || [];
    let recipientSplit = null;
    if (splits.length > 0) {
      for (const s of splits) {
        const sDisp = convertRaw(Number(s.amount_owed || 0), expCur, cur, plnPerUnit);
        if (s.user_id) {
          namesByUser.set(s.user_id, s.user_name || 'Member');
          netByUser.set(s.user_id, (netByUser.get(s.user_id) || 0) - sDisp);
        }
        if (s.user_id === recipient.id) {
          owedRaw += sDisp;
          recipientSplit = s;
        }
      }
    } else if (payerId === recipient.id) {
      owedRaw += expDisp;
      netByUser.set(payerId, (netByUser.get(payerId) || 0) - expDisp);
    }

    if (payerId === recipient.id || recipientSplit) {
      const iPaid = payerId === recipient.id;
      const shareOrig = recipientSplit ? Number(recipientSplit.amount_owed || 0) : (iPaid && splits.length === 0 ? expAmt : 0);
      const shareDisp = convertRaw(shareOrig, expCur, cur, plnPerUnit);

      let statusLabel = 'Paid';
      let statusColor = '#38bdf8';
      let statusBg = '#0c4a6e';

      if (recipientSplit && !iPaid) {
        const owedCents = toCents(recipientSplit.amount_owed);
        const stCents = settledBySplit.get(recipientSplit.id) || (Number(recipientSplit.is_settled) === 1 ? owedCents : 0);
        const remCents = Math.max(0, owedCents - stCents);
        if (Number(recipientSplit.is_settled) === 1 || (owedCents > 0 && remCents === 0)) {
          statusLabel = 'Settled';
          statusColor = '#34d399';
          statusBg = '#064e3b';
        } else if (stCents > 0 && remCents > 0) {
          statusLabel = `Partial (${fmtMoney(fromCents(remCents), expCur)} left)`;
          statusColor = '#fbbf24';
          statusBg = '#78350f';
        } else {
          statusLabel = `Owes ${fmtMoney(shareOrig, expCur)}`;
          statusColor = '#fbbf24';
          statusBg = '#451a03';
        }
      } else if (iPaid && splits.some((s) => s.user_id !== recipient.id && Number(s.is_settled) !== 1)) {
        statusLabel = 'Paid (Awaiting)';
        statusColor = '#34d399';
        statusBg = '#064e3b';
      } else if (iPaid && splits.length > 1) {
        statusLabel = 'Paid & Settled';
        statusColor = '#34d399';
        statusBg = '#064e3b';
      }

      itemRows.push({
        date: exp.created_at ? String(exp.created_at).slice(0, 10) : '',
        title: cleanTitle(exp.description),
        timing,
        categoryLabel: CATEGORY_META[cat].label,
        categoryColor: CATEGORY_META[cat].color,
        payerName: iPaid ? 'You' : payerName.split(' ')[0],
        totalDisplay: fmtMoney(expDisp, cur),
        shareDisplay: fmtMoney(shareDisp, cur),
        statusLabel,
        statusColor,
        statusBg,
      });
    }
  }

  for (const st of settlements) {
    const amtDisp = convertRaw(Number(st.amount || 0), st.currency || 'PLN', cur, plnPerUnit);
    if (st.from_user_id) netByUser.set(st.from_user_id, (netByUser.get(st.from_user_id) || 0) + amtDisp);
    if (st.to_user_id) netByUser.set(st.to_user_id, (netByUser.get(st.to_user_id) || 0) - amtDisp);
  }

  const total = fromCents(toCents(totalRaw));
  const paid = fromCents(toCents(paidRaw));
  const owed = fromCents(toCents(owedRaw));
  const net = fromCents(toCents(paidRaw - owedRaw + sentRaw - recRaw));
  const prepaidTotal = fromCents(toCents(prepaidRaw));
  const onTripTotal = fromCents(toCents(onTripRaw));
  const totalAvgDay = tripDays > 0 ? fromCents(toCents(total / tripDays)) : 0;
  const onTripAvgDay = tripDays > 0 ? fromCents(toCents(onTripTotal / tripDays)) : 0;

  const prepaidPct = total > 0 ? Math.round((prepaidTotal / total) * 100) : 0;
  const onTripPct = total > 0 ? Math.max(0, 100 - prepaidPct) : 0;

  const categoryRows = Object.entries(catTotals)
    .map(([key, rawVal]) => {
      const amount = fromCents(toCents(rawVal));
      return {
        key,
        label: CATEGORY_META[key].label,
        color: CATEGORY_META[key].color,
        amount,
        formatted: fmtMoney(amount, cur),
        pct: total > 0 ? Math.round((amount / total) * 1000) / 10 : 0,
      };
    })
    .filter((r) => r.amount > 0)
    .sort((a, b) => b.amount - a.amount);

  // Direction label
  let directionText = 'All settled up';
  if (net < -0.01) {
    const topCreditor = [...netByUser.entries()]
      .filter(([uid, val]) => uid !== recipient.id && val > 0.01)
      .sort((a, b) => b[1] - a[1])[0];
    const credFirst = topCreditor ? (namesByUser.get(topCreditor[0]) || 'group').split(' ')[0] : 'group';
    directionText = `You owe ${credFirst}`;
  } else if (net > 0.01) {
    directionText = 'You are owed';
  }

  return {
    currency: cur,
    expenseCount: expenses.length,
    tripDays,
    total,
    paid,
    owed,
    net,
    directionText,
    prepaidTotal,
    onTripTotal,
    prepaidCount,
    onTripCount,
    prepaidPct,
    onTripPct,
    totalAvgDay,
    onTripAvgDay,
    categoryRows,
    itemRows,
  };
}

function buildHtmlEmail({ recipient, journeyTitle, summary, ledgerUrl, senderName }) {
  const cur = summary.currency;
  const netColor = summary.net > 0.01 ? '#34d399' : summary.net < -0.01 ? '#fbbf24' : '#cbd5e1';
  const netPrefix = summary.net > 0.01 ? '+' : '';
  const netFormatted = `${netPrefix}${fmtMoney(summary.net, cur)}`;

  // 2-column Category Share rows
  const catPairs = [];
  for (let i = 0; i < summary.categoryRows.length; i += 2) {
    catPairs.push(summary.categoryRows.slice(i, i + 2));
  }
  const catHtml = catPairs.map((pair) => {
    const cells = pair.map((cat) => `
      <td width="50%" valign="top" style="padding:6px 10px 6px 0;">
        <table width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="font-size:12px;font-weight:700;color:#e2e8f0;padding-bottom:4px;">${esc(cat.label)}</td>
            <td align="right" style="font-size:11px;font-family:monospace;color:#cbd5e1;padding-bottom:4px;">
              ${esc(cat.formatted)} <span style="color:#94a3b8;">(${cat.pct}%)</span>
            </td>
          </tr>
        </table>
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#1e293b;border-radius:999px;overflow:hidden;">
          <tr>
            <td width="${Math.max(2, Math.min(100, Math.round(cat.pct)))}%" style="height:6px;background-color:${cat.color};border-radius:999px;font-size:0;line-height:0;">&nbsp;</td>
            <td style="height:6px;font-size:0;line-height:0;">&nbsp;</td>
          </tr>
        </table>
      </td>
    `).join('');
    const filler = pair.length === 1 ? '<td width="50%">&nbsp;</td>' : '';
    return `<tr>${cells}${filler}</tr>`;
  }).join('');

  // Itemized Expense rows for recipient
  const itemRowsHtml = summary.itemRows.map((row) => `
    <tr>
      <td style="padding:10px 8px;border-bottom:1px solid #1e293b;font-size:12px;color:#f8fafc;">
        <div style="font-weight:700;color:#ffffff;margin-bottom:3px;">${esc(row.title)}</div>
        <div style="font-size:10px;color:#94a3b8;">
          ${row.date ? `<span style="font-family:monospace;margin-right:6px;">${esc(row.date)}</span>` : ''}
          <span style="display:inline-block;padding:1px 6px;border-radius:999px;font-weight:700;margin-right:6px;background-color:${row.timing === 'on_trip' ? '#134e4a' : '#312e81'};color:${row.timing === 'on_trip' ? '#5eead4' : '#a5b4fc'};">
            ${row.timing === 'on_trip' ? 'On-Trip' : 'Prepaid'}
          </span>
          <span style="color:${row.categoryColor};font-weight:600;margin-right:6px;">${esc(row.categoryLabel)}</span>
          <span>Paid by ${esc(row.payerName)}</span>
        </div>
      </td>
      <td align="right" valign="top" style="padding:10px 8px;border-bottom:1px solid #1e293b;font-size:12px;font-family:monospace;color:#cbd5e1;white-space:nowrap;">
        ${esc(row.totalDisplay)}
      </td>
      <td align="right" valign="top" style="padding:10px 8px;border-bottom:1px solid #1e293b;font-size:12px;font-family:monospace;font-weight:700;color:#c084fc;white-space:nowrap;">
        ${esc(row.shareDisplay)}
      </td>
      <td align="right" valign="top" style="padding:10px 8px;border-bottom:1px solid #1e293b;white-space:nowrap;">
        <span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:10px;font-weight:700;background-color:${row.statusBg};color:${row.statusColor};">
          ${esc(row.statusLabel)}
        </span>
      </td>
    </tr>
  `).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#020617;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f8fafc;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#020617;padding:20px 10px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:680px;background-color:#0f172a;border:1px solid #334155;border-radius:16px;overflow:hidden;">
          <!-- Header -->
          <tr>
            <td style="padding:22px 24px;background-color:#0b1222;border-bottom:1px solid #334155;">
              <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:#fbbf24;margin-bottom:4px;">
                TechTrek Wayfinder &bull; Shared Expense Ledger
              </div>
              <div style="font-size:22px;font-weight:900;color:#ffffff;margin-bottom:4px;">
                ${esc(journeyTitle)} Settle-Up Summary
              </div>
              <div style="font-size:13px;color:#cbd5e1;">
                Hi ${esc(recipient.name.split(' ')[0])}, ${esc(senderName || 'your trip organizer')} sent your updated expense breakdown.
              </div>
            </td>
          </tr>

          <!-- 4-Card KPI Strip -->
          <tr>
            <td style="padding:18px 24px 10px 24px;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td width="24%" valign="top" style="background-color:#0b1222;border:1px solid #334155;border-radius:12px;padding:12px;">
                    <div style="font-size:9px;font-weight:800;text-transform:uppercase;letter-spacing:0.6px;color:#94a3b8;margin-bottom:4px;">Total Trip Spend</div>
                    <div style="font-size:17px;font-weight:900;font-family:monospace;color:#ffffff;">${esc(fmtMoney(summary.total, cur))}</div>
                    <div style="font-size:10px;color:#94a3b8;margin-top:2px;">${summary.expenseCount} recorded entries</div>
                  </td>
                  <td width="1.3%">&nbsp;</td>
                  <td width="24%" valign="top" style="background-color:#082f49;border:1px solid #0369a1;border-radius:12px;padding:12px;">
                    <div style="font-size:9px;font-weight:800;text-transform:uppercase;letter-spacing:0.6px;color:#38bdf8;margin-bottom:4px;">You Paid</div>
                    <div style="font-size:17px;font-weight:900;font-family:monospace;color:#ffffff;">${esc(fmtMoney(summary.paid, cur))}</div>
                    <div style="font-size:10px;color:#bae6fd;margin-top:2px;">Out-of-pocket</div>
                  </td>
                  <td width="1.3%">&nbsp;</td>
                  <td width="24%" valign="top" style="background-color:#2e1065;border:1px solid #7e22ce;border-radius:12px;padding:12px;">
                    <div style="font-size:9px;font-weight:800;text-transform:uppercase;letter-spacing:0.6px;color:#c084fc;margin-bottom:4px;">Your Share</div>
                    <div style="font-size:17px;font-weight:900;font-family:monospace;color:#ffffff;">${esc(fmtMoney(summary.owed, cur))}</div>
                    <div style="font-size:10px;color:#e9d5ff;margin-top:2px;">Allocated split share</div>
                  </td>
                  <td width="1.3%">&nbsp;</td>
                  <td width="24%" valign="top" style="background-color:${summary.net > 0.01 ? '#064e3b' : summary.net < -0.01 ? '#451a03' : '#0b1222'};border:1px solid ${summary.net > 0.01 ? '#059669' : summary.net < -0.01 ? '#d97706' : '#334155'};border-radius:12px;padding:12px;">
                    <div style="font-size:9px;font-weight:800;text-transform:uppercase;letter-spacing:0.6px;color:#cbd5e1;margin-bottom:4px;">Your Net Balance</div>
                    <div style="font-size:17px;font-weight:900;font-family:monospace;color:${netColor};">${esc(netFormatted)}</div>
                    <div style="font-size:10px;color:#e2e8f0;margin-top:2px;">${esc(summary.directionText)}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Insights: Prepaid vs On-Trip + Category Share -->
          <tr>
            <td style="padding:8px 24px 16px 24px;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0b1222;border:1px solid #334155;border-radius:12px;padding:16px;">
                <tr>
                  <td>
                    <div style="font-size:13px;font-weight:800;color:#ffffff;margin-bottom:2px;">Trip Burn Rate &amp; Category Insights</div>
                    <div style="font-size:11px;color:#94a3b8;margin-bottom:12px;">
                      On-trip avg ${esc(fmtMoney(summary.onTripAvgDay, cur))} / day (${esc(fmtMoney(summary.totalAvgDay, cur))} total avg across ${summary.tripDays} days)
                    </div>

                    <!-- Prepaid vs On-Trip Bar -->
                    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:6px;">
                      <tr>
                        <td style="font-size:11px;color:#c7d2fe;font-weight:700;">
                          &#9679; Prepaid <span style="color:#ffffff;font-family:monospace;">${esc(fmtMoney(summary.prepaidTotal, cur))}</span>
                          <span style="color:#94a3b8;font-weight:400;">(${summary.prepaidCount} items, ${summary.prepaidPct}%)</span>
                        </td>
                        <td align="right" style="font-size:11px;color:#5eead4;font-weight:700;">
                          &#9679; On-Trip <span style="color:#ffffff;font-family:monospace;">${esc(fmtMoney(summary.onTripTotal, cur))}</span>
                          <span style="color:#94a3b8;font-weight:400;">(${summary.onTripCount} items, ${summary.onTripPct}%)</span>
                        </td>
                      </tr>
                    </table>
                    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:16px;border-radius:999px;overflow:hidden;">
                      <tr>
                        <td width="${summary.prepaidPct}%" style="height:9px;background-color:#818cf8;font-size:0;line-height:0;">&nbsp;</td>
                        <td width="${summary.onTripPct}%" style="height:9px;background-color:#2dd4bf;font-size:0;line-height:0;">&nbsp;</td>
                      </tr>
                    </table>

                    <!-- Category Share -->
                    <div style="font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:0.8px;color:#cbd5e1;margin-bottom:6px;">
                      Category Share <span style="float:right;font-family:monospace;color:#94a3b8;">${esc(fmtMoney(summary.total, cur))}</span>
                    </div>
                    <table width="100%" cellpadding="0" cellspacing="0" border="0">
                      ${catHtml}
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Itemized Expenses for Recipient -->
          <tr>
            <td style="padding:0 24px 18px 24px;">
              <div style="font-size:13px;font-weight:800;color:#ffffff;margin-bottom:8px;">
                Expense Details for ${esc(recipient.name)} (${summary.itemRows.length} entries)
              </div>
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0b1222;border:1px solid #334155;border-radius:12px;overflow:hidden;">
                <tr style="background-color:#1e293b;">
                  <th align="left" style="padding:8px;font-size:10px;text-transform:uppercase;color:#94a3b8;letter-spacing:0.5px;">Expense</th>
                  <th align="right" style="padding:8px;font-size:10px;text-transform:uppercase;color:#94a3b8;letter-spacing:0.5px;">Total</th>
                  <th align="right" style="padding:8px;font-size:10px;text-transform:uppercase;color:#c084fc;letter-spacing:0.5px;">Your Share</th>
                  <th align="right" style="padding:8px;font-size:10px;text-transform:uppercase;color:#94a3b8;letter-spacing:0.5px;">Status</th>
                </tr>
                ${itemRowsHtml}
              </table>
            </td>
          </tr>

          <!-- CTA -->
          <tr>
            <td align="center" style="padding:4px 24px 24px 24px;">
              <a href="${esc(ledgerUrl)}" style="display:inline-block;padding:12px 24px;border-radius:10px;background-color:#f59e0b;color:#020617;font-weight:800;font-size:13px;text-decoration:none;">
                Open Your Ledger Tab
              </a>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:14px 24px;background-color:#0b1222;border-top:1px solid #1e293b;font-size:11px;color:#94a3b8;text-align:center;">
              Sent via TechTrekGT Wayfinder Guide &bull; ${esc(journeyTitle)}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildTextEmail({ recipient, journeyTitle, summary, ledgerUrl }) {
  const cur = summary.currency;
  const netPrefix = summary.net > 0.01 ? '+' : '';
  const lines = [
    `${journeyTitle} Settle-Up Summary for ${recipient.name}`,
    '',
    `Total Trip Spend: ${fmtMoney(summary.total, cur)} (${summary.expenseCount} entries)`,
    `You Paid: ${fmtMoney(summary.paid, cur)}`,
    `Your Share: ${fmtMoney(summary.owed, cur)}`,
    `Your Net Balance: ${netPrefix}${fmtMoney(summary.net, cur)} (${summary.directionText})`,
    '',
    `Prepaid: ${fmtMoney(summary.prepaidTotal, cur)} (${summary.prepaidCount} items, ${summary.prepaidPct}%)`,
    `On-Trip: ${fmtMoney(summary.onTripTotal, cur)} (${summary.onTripCount} items, ${summary.onTripPct}%)`,
    `On-trip avg: ${fmtMoney(summary.onTripAvgDay, cur)}/day (${fmtMoney(summary.totalAvgDay, cur)}/day total across ${summary.tripDays} days)`,
    '',
    'Category Share:',
    ...summary.categoryRows.map((c) => `- ${c.label}: ${c.formatted} (${c.pct}%)`),
    '',
    `Expense Details for ${recipient.name}:`,
    ...summary.itemRows.map((r) => `- [${r.timing === 'on_trip' ? 'On-Trip' : 'Prepaid'}] ${r.title} (${r.categoryLabel}, Paid by ${r.payerName}) | Total: ${r.totalDisplay} | Your Share: ${r.shareDisplay} | ${r.statusLabel}`),
    '',
    `View online: ${ledgerUrl}`,
  ];
  return lines.join('\n');
}

export async function sendSettleUpSummaryEmail(env, {
  recipient,
  journeyTitle = 'Poland Christmas 2026',
  summary,
  ledgerUrl,
  senderName = 'Trip Organizer',
}) {
  const sender = env?.MAIL_FROM || 'noreply@techtrekgt.com';
  const cur = summary.currency;
  const netLabel = summary.net < -0.01
    ? `You owe ${fmtMoney(Math.abs(summary.net), cur)}`
    : summary.net > 0.01
      ? `You are owed ${fmtMoney(summary.net, cur)}`
      : 'All settled up';
  const subject = `${journeyTitle} Expense Summary: ${netLabel}`;
  const html = buildHtmlEmail({ recipient, journeyTitle, summary, ledgerUrl, senderName });
  const text = buildTextEmail({ recipient, journeyTitle, summary, ledgerUrl });

  return dispatchEmail(env, {
    sender,
    to: recipient.email,
    subject,
    text,
    html,
  });
}
