// @ts-nocheck
/**
 * Dedicated Browser Web Worker for offloading CPU-intensive spreadsheet parsing (MED-001).
 * Executes XLSX/CSV parsing, workbook inspection, and sheet row normalization in a
 * background thread to eliminate main-thread blocking during large file imports.
 */
import { inspectWorkbookSheets, parseGenericFlat } from '../utils/importer.js';
import { parseSpreadsheet, parseSingleSheet } from '../utils/spreadsheetParser.js';
import { withTimeout, SPREADSHEET_PARSE_TIMEOUT_MS } from '../utils/importerHelpers.js';

function executeOperation(type, payload) {
  switch (type) {
    case 'INSPECT_WORKBOOK': {
      const { arrayBuffer, fileName, existingAccounts } = payload;
      return inspectWorkbookSheets(arrayBuffer, fileName, existingAccounts);
    }
    case 'PARSE_SINGLE_SHEET': {
      return parseSingleSheet(payload);
    }
    case 'PARSE_SPREADSHEET': {
      const { fileData, fileName, existingBills } = payload;
      return parseSpreadsheet(fileData, fileName, existingBills);
    }
    case 'PARSE_GENERIC_FLAT': {
      const { arrayBuffer, fileName, options } = payload;
      return parseGenericFlat(arrayBuffer, fileName, options);
    }
    default:
      throw new Error(`Unknown worker operation: ${type}`);
  }
}

if (typeof self !== 'undefined') {
  self.onmessage = async (e) => {
    const { id, type, payload } = e.data || {};
    try {
      const result = await withTimeout(
        () => executeOperation(type, payload),
        SPREADSHEET_PARSE_TIMEOUT_MS,
        'Spreadsheet parse timed out.'
      );
      self.postMessage({ id, success: true, result });
    } catch (error) {
      self.postMessage({ id, success: false, error: error?.message || String(error) });
    }
  };
}
