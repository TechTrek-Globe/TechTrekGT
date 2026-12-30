import { describe, it, expect } from 'vitest';
import { parseMoney, isValidMoney } from '../src/utils/formatters.js';
import { validateBudgetPayloadDetailed, BUDGET_LIMITS, ALLOWED_BUDGET_KEYS } from '../src/worker.js';
import { HOSTILE_CURRENCY_INPUTS, HOSTILE_BUDGET_PAYLOADS } from './helpers/hostilePayloads.js';
import { sanitizeFormulaCell } from '../src/utils/importerHelpers.js';
import { validateRestorePayload } from '../src/utils/restoreValidation.js';

describe('Taint & Hostile Input Sanitization Defense', () => {

  describe('1. Currency & Monetary Input Sanitization', () => {
    it('neutralizes SQL injection, XSS, and script payloads safely without exceptions', () => {
      for (const hostile of HOSTILE_CURRENCY_INPUTS) {
        expect(() => {
          const parsed = parseMoney(hostile);
          expect(typeof parsed).toBe('number');
          expect(Number.isFinite(parsed)).toBe(true);
        }).not.toThrow();
      }
    });

    it('identifies malicious script and SQL injection inputs as invalid money', () => {
      expect(isValidMoney("<script>alert('xss')</script>")).toBe(false);
      expect(isValidMoney("100.00'; DROP TABLE users; --")).toBe(false);
      expect(isValidMoney("100.00 UNION SELECT password_hash FROM users")).toBe(false);
    });

    it('rejects non-finite IEEE 754 edge numbers (NaN, Infinity, -Infinity)', () => {
      expect(isValidMoney(NaN)).toBe(false);
      expect(isValidMoney(Infinity)).toBe(false);
      expect(isValidMoney(-Infinity)).toBe(false);

      expect(parseMoney(NaN, 0)).toBe(0);
      expect(parseMoney(Infinity, 0)).toBe(0);
      expect(parseMoney(-Infinity, 0)).toBe(0);
    });

    it('safely parses accounting parentheses formatted currency', () => {
      expect(parseMoney('(150.25)')).toBe(-150.25);
      expect(parseMoney('($2,500.00)')).toBe(-2500.00);
      expect(parseMoney('(0.00)')).toBe(0);
    });
  });

  describe('2. Cloud Vault Schema & Boundary Sanitization', () => {
    it('rejects payloads with unauthorized/injected top-level keys', () => {
      const res = validateBudgetPayloadDetailed(HOSTILE_BUDGET_PAYLOADS.unauthorizedKeys);
      expect(res.valid).toBe(false);
      expect(res.reason).toContain('Unknown top-level key');
    });

    it('rejects payloads exceeding the 25,000 transaction boundary ceiling', () => {
      const res = validateBudgetPayloadDetailed(HOSTILE_BUDGET_PAYLOADS.oversizedTransactions);
      expect(res.valid).toBe(false);
      expect(res.reason).toContain(`must be an array <= ${BUDGET_LIMITS.MAX_TRANSACTIONS}`);
    });

    it('rejects oversized note/description strings exceeding text length limits', () => {
      const res = validateBudgetPayloadDetailed(HOSTILE_BUDGET_PAYLOADS.oversizedDescription);
      expect(res.valid).toBe(false);
      expect(res.reason).toContain('notes invalid');
    });

    it('accepts valid, fully populated budget payloads conforming to schema', () => {
      const validPayload = {
        schemaVersion: 8,
        theme: 'dark',
        accounts: [
          {
            id: 'acc_main',
            name: 'Primary Checking',
            type: 'checking',
            startingBalance: 1500.00,
            extraStartingBalance: 0,
            enableExtraSavings: false,
            isArchived: false
          }
        ],
        people: [
          { id: 'usr_1', name: 'Jordan', role: 'Primary' }
        ],
        bills: [
          { id: 'bill_1', name: 'Rent', amount: 1850.00, dueDay: 1, accountId: 'acc_main' }
        ],
        dailyMatrix: {
          'acc_main_2026-01_1_bill_bill_1': 1850.00,
          'acc_main_2026-01_1_other_desc': 'Manual adjustment'
        }
      };

      const res = validateBudgetPayloadDetailed(validPayload);
      expect(res.valid).toBe(true);
      expect(res.reason).toBeUndefined();
    });
  });

  describe('3. Formula-Injection & Prototype-Pollution Restore Defense (FIN-SEC-12)', () => {
    it('prefixes formula-leading cells so spreadsheet engines treat them as text', () => {
      expect(sanitizeFormulaCell('=HYPERLINK("http://evil")')).toBe("'=HYPERLINK(\"http://evil\")");
      expect(sanitizeFormulaCell('+1+1')).toBe("'+1+1");
      expect(sanitizeFormulaCell('-2+3')).toBe("'-2+3");
      expect(sanitizeFormulaCell('@cmd')).toBe("'@cmd");
      expect(sanitizeFormulaCell('\ttab')).toBe("'\ttab");
      expect(sanitizeFormulaCell('plain')).toBe('plain');
    });

    it('rejects __proto__/constructor/prototype keys at the top level', () => {
      expect(() => validateRestorePayload(JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow(/Forbidden property key/);
      expect(() => validateRestorePayload({ constructor: {} })).toThrow(/Forbidden property key/);
      expect(() => validateRestorePayload({ prototype: {} })).toThrow(/Forbidden property key/);
    });

    it('rejects nested __proto__/constructor keys at every nesting level', () => {
      expect(() => validateRestorePayload(JSON.parse('{"accounts":[{"nested":{"__proto__":{}}}]}'))).toThrow(/Forbidden property key/);
      expect(() => validateRestorePayload({ dailyMatrix: { 'x_constructor': 1 } })).not.toThrow();
      expect(() => validateRestorePayload({ bills: [{ splits: { constructor: 1 } }] })).toThrow(/Forbidden property key/);
      expect(() => validateRestorePayload({ a: { b: { c: { prototype: [] } } } })).toThrow(/Forbidden property key/);
    });

    it('caps nesting depth to prevent deeply nested payloads', () => {
      let deep = {};
      let cursor = deep;
      for (let i = 0; i < 25; i++) {
        cursor.next = {};
        cursor = cursor.next;
      }
      expect(() => validateRestorePayload(deep)).toThrow(/maximum nesting depth/);
    });

    it('accepts a well-formed budget payload', () => {
      expect(() => validateRestorePayload({
        schemaVersion: 9,
        accounts: [{ id: 'a', name: 'Checking', startingBalance: 1.5 }],
        people: [{ id: 'p', name: 'Alex' }],
        bills: [{ id: 'b', name: 'Rent', amount: 100, splits: { p: 50 } }],
        dailyMatrix: { 'a_2026-01_1_other_desc': 'note', 'a_2026-01_1_other_amount': 12.34 }
      })).not.toThrow();
    });

    it('rejects non-finite numbers and unsupported types in restore payload', () => {
      expect(() => validateRestorePayload({ accounts: [{ startingBalance: NaN }] })).toThrow(/non-finite number/);
      expect(() => validateRestorePayload({ accounts: [{ startingBalance: Infinity }] })).toThrow(/non-finite number/);
    });
  });
});
