import { parseCleanNumber, formatExcelDate, extractMetadataFromTitle, cleanItemName } from './spreadsheetParser.js';
import { computePricingFloors, reprorateBatch, round2 } from './formulaPreview.js';
import { isAuthenticUsedMemorabilia } from './itemCategories.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_EST_SHIPPING_COST,
  DEFAULT_TARGET_MARGIN_PCT
} from '../../functions/utils/constants.js';

/**
 * Extract structured text lines from a PDF binary ArrayBuffer using PDF.js
 * Groups tokens by Y-coordinate to reconstruct exact lines and table layouts.
 *
 * @param {ArrayBuffer} buffer
 * @returns {Promise<string>}
 */
export async function extractTextFromPdfBuffer(buffer) {
  const [pdfjsLib, { default: pdfWorkerUrl }] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')
  ]);

  // Configure PDF.js worker in browser environments
  if (typeof window !== 'undefined' && pdfWorkerUrl) {
    try {
      if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      }
    } catch {
      // Ignore worker assignment if already set
    }
  }
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false
  });

  const pdf = await loadingTask.promise;
  const allLines = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();

    // Group items by vertical position (Y coordinate)
    const linesByY = new Map();
    for (const item of textContent.items) {
      if (!item.str || item.str.trim() === '') continue;
      // Round Y to 3pt grid to group text on the same line
      const y = Math.round((item.transform?.[5] || 0) / 3) * 3;
      if (!linesByY.has(y)) {
        linesByY.set(y, []);
      }
      linesByY.get(y).push({
        x: item.transform?.[4] || 0,
        text: item.str
      });
    }

    // Sort lines from top to bottom (descending Y)
    const sortedY = Array.from(linesByY.keys()).sort((a, b) => b - a);
    for (const y of sortedY) {
      const itemsOnLine = linesByY.get(y);
      // Sort tokens from left to right (ascending X)
      itemsOnLine.sort((a, b) => a.x - b.x);
      const lineText = itemsOnLine.map(it => it.text.trim()).filter(Boolean).join(' ');
      if (lineText) {
        allLines.push(lineText);
      }
    }
  }

  return allLines.join('\n');
}

/**
 * Extract the rightmost signed currency token from a line of PDF text.
 * Supports -$20.00, $-20.00, -$ 20.00, ($20.00), (20.00), -20.00, $20.00, and 20.00.
 *
 * @param {string} line
 * @returns {{ raw: string, value: number, abs: number, isNegative: boolean } | null}
 */
export function extractSignedCurrency(line) {
  if (!line || typeof line !== 'string') return null;
  const regex = /(?:-\$\s*|\$-\s*|\(\s*\$?\s*|\$\s*|-(?=\d))([0-9,]+\.\d{2})\)?|(?<![0-9.])([0-9,]+\.\d{2})/g;
  let match;
  let lastMatch = null;
  while ((match = regex.exec(line)) !== null) {
    lastMatch = match;
  }
  if (!lastMatch) return null;
  const raw = lastMatch[0].trim();
  const digits = (lastMatch[1] || lastMatch[2] || '').replace(/,/g, '');
  const numeric = parseFloat(digits);
  if (!Number.isFinite(numeric)) return null;
  const isNegative = raw.startsWith('-') || raw.includes('-$') || raw.includes('$-') || (raw.startsWith('(') && raw.endsWith(')'));
  return {
    raw,
    value: isNegative ? -numeric : numeric,
    abs: numeric,
    isNegative
  };
}

/**
 * Robust Pristine Auction PDF Text Parser.
 * Extracts:
 * - Invoice Reference & Date
 * - "AUCTIONS WON" Table: Lot #, Item #, Title, Final Price
 * - "ADJUSTMENTS" Table: Buyer's Premium, Shipping, Sales Tax, Discounts
 *
 * Computes proration weights, landed costs, min sell prices, and suggested list prices.
 *
 * @param {string} rawText - Extracted text content from the PDF invoice
 * @param {string} [fallbackDate] - Optional fallback acquired date
 * @returns {{ invoices: any[], items: any[], sales: any[], comps: any[], summary: any }}
 */
export function parsePristineAuctionInvoiceText(rawText, fallbackDate = null) {
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('No readable text found in PDF document.');
  }

  const lines = rawText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0);

  // 1. Extract Header Metadata (Invoice #, Date, Order #)
  let invoiceRef = '';
  let dateAcquired = fallbackDate || null;

  for (const line of lines) {
    // Invoice # matching: "Invoice #: 4809173", "Invoice # 4809173", "Invoice: 4809173", "Invoice 4809173"
    const invMatch = line.match(/(?:invoice\s*(?:#|number|ref|id|no)?[:\s]+)([A-Za-z0-9-]+)/i);
    if (invMatch && !invoiceRef) {
      invoiceRef = invMatch[1].trim();
    }

    // Date matching: "Invoice Date: 06/24/2026", "Date: 2026-06-24", "June 24, 2026"
    const dateMatch = line.match(/(?:invoice\s*date|date\s*acquired|date)[:\s]+([A-Za-z0-9/,\s-]+)/i);
    if (dateMatch && !dateAcquired) {
      const parsedDate = formatExcelDate(dateMatch[1].trim());
      if (parsedDate) dateAcquired = parsedDate;
    }
  }

  // If invoiceRef was not found in specific regex, look for standalone 6-8 digit invoice numbers
  if (!invoiceRef) {
    for (const line of lines.slice(0, 20)) {
      const standaloneMatch = line.match(/\b(48\d{5}|49\d{5}|50\d{5}|\d{7})\b/);
      if (standaloneMatch) {
        invoiceRef = standaloneMatch[1];
        break;
      }
    }
  }

  // Date fallback scan
  if (!dateAcquired) {
    for (const line of lines.slice(0, 20)) {
      const dateScanMatch = line.match(/\b(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/);
      if (dateScanMatch) {
        dateAcquired = formatExcelDate(dateScanMatch[1]);
        break;
      }
    }
  }

  if (!invoiceRef) {
    invoiceRef = dateAcquired ? `Pristine-${dateAcquired}` : `Pristine-${new Date().toISOString().slice(0, 10)}`;
  }

  if (!dateAcquired) {
    dateAcquired = new Date().toISOString().split('T')[0];
  }

  // 2. State-machine & line scanning to parse "AUCTIONS WON" and "ADJUSTMENTS"
  const rawWonItems = [];
  const adjustments = {
    rowDiscounts: 0,
    otherFees: 0,
    shipping: 0,
    tax: 0,
    buyersPremium: 0,
    adjustmentTotal: 0,
    hasAdjustmentTotal: false,
    grandTotal: 0,
    hasGrandTotal: false,
    subtotal: 0,
    entries: []
  };

  let inAuctionsWonSection = false;
  let inAdjustmentsSection = false;
  let sawAdjustmentsSection = false;

  const SUMMARY_KEYWORDS = /sub\s*total|total\s*due|amount\s*paid|grand\s*total|invoice\s*total|balance\s*due|adjustment(?:s)?\s*total|total\s*adjustment(?:s)?|auctions?\s*won\s*total/i;
  const ADJUSTMENT_KEYWORDS = /shipping|freight|handling|s&h|sales\s*tax|tax|discount|promo|credit|coupon|voucher|rebate|buyer'?s?\s*premium|\bbp\b/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lower = line.toLowerCase();
    const amountInfo = extractSignedCurrency(line);

    // Section transitions: only skip pure header lines (lines without a currency amount)
    if (/auctions\s*won|won\s*items|items\s*won|items\s*purchased|winning\s*bids/i.test(line) && !amountInfo) {
      inAuctionsWonSection = true;
      inAdjustmentsSection = false;
      continue;
    }

    if (/adjustments|invoice\s*breakdown|charges\s*&\s*credits|payment\s*summary|order\s*summary/i.test(line) && !amountInfo) {
      inAdjustmentsSection = true;
      sawAdjustmentsSection = true;
      inAuctionsWonSection = false;
      continue;
    }

    if (SUMMARY_KEYWORDS.test(line) && !inAuctionsWonSection) {
      inAdjustmentsSection = true;
    }

    // --- AUCTIONS WON PARSING ---
    if (inAuctionsWonSection) {
      // Check if we hit the adjustments or totals section
      if ((ADJUSTMENT_KEYWORDS.test(line) || SUMMARY_KEYWORDS.test(line)) && amountInfo) {
        inAuctionsWonSection = false;
        inAdjustmentsSection = true;
      }
    }

    if (inAuctionsWonSection) {
      // Skip header labels row
      if ((/lot\s*#|item\s*#|final\s*price|winning\s*bid/i.test(line)) && (/title|description/i.test(line))) {
        continue;
      }

      // Format 1: [Lot #] [Item #] [Title] [Final Price] e.g. "4809173-1 8192031 Shawn Kemp Signed Card $17.01"
      const fullMatch = line.match(/^([A-Za-z0-9-]+)\s+(\d{4,10})\s+(.+?)\s+\$?([0-9,]+\.\d{2})$/);
      if (fullMatch) {
        rawWonItems.push({
          lotNum: fullMatch[1].trim(),
          itemNum: fullMatch[2].trim(),
          title: fullMatch[3].trim(),
          finalPrice: parseCleanNumber(fullMatch[4], 0)
        });
        continue;
      }

      // Format 2: [Item # or Lot #] [Title] [Final Price] e.g. "8192031 Shawn Kemp Signed Card $17.01"
      const idTitleMatch = line.match(/^([A-Za-z0-9-]+)\s+(.+?)\s+\$?([0-9,]+\.\d{2})$/);
      if (idTitleMatch && !SUMMARY_KEYWORDS.test(line) && !ADJUSTMENT_KEYWORDS.test(line)) {
        const firstToken = idTitleMatch[1].trim();
        const titleText = idTitleMatch[2].trim();
        const price = parseCleanNumber(idTitleMatch[3], 0);

        if (titleText.length >= 3 && price > 0) {
          rawWonItems.push({
            lotNum: /^\d+-\d+$/.test(firstToken) ? firstToken : '',
            itemNum: /^\d{5,10}$/.test(firstToken) ? firstToken : '',
            title: titleText,
            finalPrice: price
          });
          continue;
        }
      }

      // Format 3: Title ending with price
      const priceEndMatch = line.match(/^(.+?)\s+\$?([0-9,]+\.\d{2})$/);
      if (priceEndMatch && !SUMMARY_KEYWORDS.test(line) && !ADJUSTMENT_KEYWORDS.test(line)) {
        const titleText = priceEndMatch[1].trim();
        const price = parseCleanNumber(priceEndMatch[2], 0);
        if (titleText.length >= 5 && price > 0) {
          rawWonItems.push({
            lotNum: '',
            itemNum: '',
            title: titleText,
            finalPrice: price
          });
        }
      }
    }

    // --- ADJUSTMENTS & SUMMARY PARSING ---
    if (!inAuctionsWonSection && (inAdjustmentsSection || ADJUSTMENT_KEYWORDS.test(line) || SUMMARY_KEYWORDS.test(line) || /adjustment/i.test(line))) {
      if (amountInfo) {
        if (/adjustment(?:s)?\s*total|total\s*adjustment(?:s)?/i.test(lower)) {
          adjustments.adjustmentTotal = amountInfo.value;
          adjustments.hasAdjustmentTotal = true;
          sawAdjustmentsSection = true;
        } else if (/shipping|freight|delivery|handling|s&h/i.test(lower)) {
          adjustments.shipping = round2(adjustments.shipping + amountInfo.abs);
        } else if (/sales\s*tax|\btax\b/i.test(lower) && !/tax\s*id|exempt/i.test(lower)) {
          adjustments.tax = round2(adjustments.tax + amountInfo.abs);
        } else if (/buyer'?s?\s*premium|\bbp\b/i.test(lower)) {
          adjustments.buyersPremium = round2(adjustments.buyersPremium + amountInfo.abs);
        } else if (/grand\s*total|invoice\s*total|total\s*due|amount\s*paid|balance\s*due/i.test(lower)) {
          adjustments.grandTotal = amountInfo.value;
          adjustments.hasGrandTotal = true;
        } else if (/sub\s*total|auctions?\s*won\s*total|items?\s*total|lot\s*total/i.test(lower)) {
          adjustments.subtotal = amountInfo.abs;
        } else if (/discount|promo|credit|coupon|voucher|rebate|referral|reward/i.test(lower)) {
          adjustments.rowDiscounts = round2(adjustments.rowDiscounts + amountInfo.abs);
          adjustments.entries.push({ label: line, amount: -amountInfo.abs });
        } else if (inAdjustmentsSection && amountInfo.isNegative) {
          // Unrecognized negative adjustment row inside ADJUSTMENTS (e.g. "Armyatc22 Fan -$20.00")
          adjustments.rowDiscounts = round2(adjustments.rowDiscounts + amountInfo.abs);
          adjustments.entries.push({ label: line, amount: amountInfo.value });
        } else if (/^total\b/i.test(lower) && !adjustments.hasGrandTotal) {
          adjustments.grandTotal = amountInfo.value;
          adjustments.hasGrandTotal = true;
        } else if (inAdjustmentsSection && amountInfo.value > 0 && !/total|paid|payment|visa|mastercard|amex|discover|card/i.test(lower)) {
          // Unrecognized positive adjustment fee inside ADJUSTMENTS
          adjustments.otherFees = round2(adjustments.otherFees + amountInfo.abs);
          adjustments.entries.push({ label: line, amount: amountInfo.abs });
        }
      }
    }
  }

  // Fallback scan across all lines if no section header was encountered
  if (rawWonItems.length === 0) {
    for (const line of lines) {
      if (SUMMARY_KEYWORDS.test(line) || ADJUSTMENT_KEYWORDS.test(line)) continue;
      if (/invoice|page\s*\d|customer|billing|shipping\s*to|date|thank\s*you/i.test(line)) continue;

      const fullMatch = line.match(/^([A-Za-z0-9-]+)\s+(\d{4,10})\s+(.+?)\s+\$?([0-9,]+\.\d{2})$/);
      if (fullMatch) {
        rawWonItems.push({
          lotNum: fullMatch[1].trim(),
          itemNum: fullMatch[2].trim(),
          title: fullMatch[3].trim(),
          finalPrice: parseCleanNumber(fullMatch[4], 0)
        });
        continue;
      }

      const idTitleMatch = line.match(/^([A-Za-z0-9-]+)\s+([A-Za-z].+?)\s+\$?([0-9,]+\.\d{2})$/);
      if (idTitleMatch) {
        const firstToken = idTitleMatch[1].trim();
        const titleText = idTitleMatch[2].trim();
        const price = parseCleanNumber(idTitleMatch[3], 0);
        if (titleText.length >= 4 && price > 0) {
          rawWonItems.push({
            lotNum: /^\d+-\d+$/.test(firstToken) ? firstToken : '',
            itemNum: /^\d{5,10}$/.test(firstToken) ? firstToken : '',
            title: titleText,
            finalPrice: price
          });
        }
      }
    }
  }

  if (rawWonItems.length === 0) {
    throw new Error('No items could be extracted from "AUCTIONS WON" section in PDF text.');
  }

  // 3. Reconcile Adjustments & Build Invoices/Items Structure with Hamilton cent proration
  let effectiveDiscount = adjustments.rowDiscounts;
  let effectiveOtherFees = adjustments.otherFees;

  if (adjustments.hasAdjustmentTotal) {
    const netRowAdj = round2(adjustments.otherFees - adjustments.rowDiscounts);
    if (adjustments.adjustmentTotal < 0) {
      if (adjustments.rowDiscounts === 0 || Math.abs(netRowAdj - adjustments.adjustmentTotal) > 0.02) {
        effectiveDiscount = round2(Math.abs(adjustments.adjustmentTotal));
        effectiveOtherFees = 0;
      }
    } else if (adjustments.adjustmentTotal > 0 && adjustments.otherFees === 0 && adjustments.rowDiscounts === 0) {
      effectiveOtherFees = round2(adjustments.adjustmentTotal);
    }
  }

  const baseTotal = round2(rawWonItems.reduce((sum, it) => sum + it.finalPrice, 0));
  const totalTaxAndFees = round2((adjustments.tax || 0) + (adjustments.buyersPremium || 0) + (effectiveOtherFees || 0));

  if (effectiveDiscount === 0 && adjustments.hasGrandTotal && sawAdjustmentsSection) {
    const expectedWithoutDiscount = round2(baseTotal + adjustments.shipping + totalTaxAndFees);
    const diff = round2(expectedWithoutDiscount - adjustments.grandTotal);
    if (diff > 0.01) {
      effectiveDiscount = diff;
    }
  }

  const invoice = {
    invoice_ref: invoiceRef,
    description: `Pristine Auction - Invoice #${invoiceRef}`,
    source_vendor: 'Pristine Auction',
    base_total: baseTotal,
    discount: round2(effectiveDiscount),
    shipping: round2(adjustments.shipping),
    tax: totalTaxAndFees,
    date_acquired: dateAcquired,
    item_count: rawWonItems.length
  };

  const proratedRows = reprorateBatch(
    rawWonItems.map((won, idx) => ({ _idx: idx, unit_price: won.finalPrice })),
    invoice
  );

  const items = rawWonItems.map((won, idx) => {
    const inferred = extractMetadataFromTitle(won.title);
    const unitPrice = won.finalPrice;
    const pr = proratedRows[idx];
    const trueTotalCost = Math.max(0, pr.true_total_cost);

    const defaultPlatform = { fee_pct: DEFAULT_PLATFORM_FEE_PCT, flat_fee: DEFAULT_PLATFORM_FLAT_FEE, est_shipping: DEFAULT_EST_SHIPPING_COST };
    const floors = computePricingFloors({
      true_total_cost: trueTotalCost,
      est_shipping_cost: defaultPlatform.est_shipping,
      platform_fee_pct: defaultPlatform.fee_pct,
      platform_flat_fee: defaultPlatform.flat_fee,
      boost_pct: 0,
      target_margin_pct: DEFAULT_TARGET_MARGIN_PCT
    });

    const notesParts = [];
    if (won.lotNum) notesParts.push(`Lot #${won.lotNum}`);
    const joinedNotes = notesParts.join(' · ');
    const defaultCondition = isAuthenticUsedMemorabilia({ item_name: won.title, notes: joinedNotes })
      ? 'Authentic Used / Game-Used'
      : 'Like New';

    return {
      id: `item-${crypto.randomUUID()}`,
      invoice_ref: invoiceRef,
      item_name: cleanItemName(won.title),
      category: inferred.category || 'Other Memorabilia',
      item_type: inferred.item_type || undefined,
      sport_genre: inferred.sport_genre || '',
      athlete_person: inferred.athlete_person || '',
      authenticator: inferred.authenticator || '',
      cert_number: inferred.cert_number || '',
      framing_status: inferred.framing_status || undefined,
      inscription: inferred.inscription || undefined,
      dimensions: inferred.dimensions || undefined,
      source_vendor: 'Pristine Auction',
      item_condition: defaultCondition,
      unit_price: unitPrice,
      item_base_total: unitPrice,
      proration_weight: pr.proration_weight,
      prorated_discount: pr.prorated_discount,
      prorated_shipping: pr.prorated_shipping,
      prorated_tax: pr.prorated_tax,
      true_total_cost: trueTotalCost,
      status: 'Available',
      platform: 'eBay',
      platform_fee_pct: defaultPlatform.fee_pct,
      platform_flat_fee: defaultPlatform.flat_fee,
      est_shipping_cost: defaultPlatform.est_shipping,
      boost_pct: 0,
      min_sell_price: floors.min_sell_price,
      suggested_list_price: floors.suggested_list_price,
      current_list_price: null,
      actual_sell_price: null,
      target_margin_pct: DEFAULT_TARGET_MARGIN_PCT,
      date_acquired: dateAcquired,
      date_listed: null,
      date_sold: null,
      days_on_market: null,
      notes: notesParts.join(' · '),
      best_listing_window: 'Year-Round'
    };
  });

  return {
    invoices: [invoice],
    items,
    sales: [],
    comps: [],
    summary: {
      invoiceCount: 1,
      itemCount: items.length,
      salesCount: 0,
      compsCount: 0,
      totalCapital: round2(items.reduce((sum, it) => sum + (it.true_total_cost ?? it.unit_price), 0))
    }
  };
}

/**
 * Parses raw ArrayBuffer of a PDF in the browser or Worker environment.
 * Extracts text stream and passes through the Pristine Auction Parser.
 *
 * @param {ArrayBuffer} buffer
 * @returns {Promise<{ invoices: any[], items: any[], sales: any[], comps: any[], summary: any }>}
 */
export async function parsePristineAuctionPdf(buffer) {
  const extractedText = await extractTextFromPdfBuffer(buffer);
  return parsePristineAuctionInvoiceText(extractedText);
}

