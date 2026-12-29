import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUYER_REQUEST_PERMISSION_REQUIRED_MSG,
  BUYER_REQUEST_MESSAGE_MAX_CHARS,
  evaluateBuyerRequestCapabilities,
  hasFamilyScope,
  resolveCaseFamily,
  validateBuyerRequestMessage,
  hashBuyerRequestMessage,
  hashBuyerRequestState,
  buildBuyerRequestDeadlineWarning,
  buildBuyerRequestPreviewFinancials,
  buildBuyerRequestPreviewSummary,
  createBuyerRequestPreviewToken,
  verifyBuyerRequestPreviewToken,
  logBuyerRequestEvent
} from '../functions/utils/buyerRequestControl.js';
import {
  EBAY_SCOPE_SELL_RETURN,
  EBAY_SCOPE_SELL_CANCELLATION,
  EBAY_SCOPE_SELL_INQUIRY,
  EBAY_SCOPE_SELL_PAYMENT_DISPUTE
} from '../functions/utils/ebayScopes.js';
import {
  onRequestCases,
  onRequestBuyerRequestsSync,
  onRequestBuyerRequestsPreview,
  onRequestBuyerRequestsApply
} from '../functions/api/ebay/operations.js';
import { ATTENTION_RULES, evaluateAttentionRules } from '../functions/utils/attentionEngine.js';
import {
  formatCaseSourceLabel,
  formatCapabilityStatusLabel
} from '../src/utils/orderFormatting.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

async function createSignedAuthCookie(userId = 'user-1', secret = 'test-secret-phase26') {
  const enc = new TextEncoder();
  const b64url = (u8) => Buffer.from(u8).toString('base64url');
  const headerB64 = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payloadB64 = b64url(enc.encode(JSON.stringify({
    userId,
    tv: 1,
    exp: Math.floor(Date.now() / 1000) + 3600
  })));
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${headerB64}.${payloadB64}`));
  return `auth_token=${headerB64}.${payloadB64}.${b64url(new Uint8Array(sig))}`;
}

function createMockKv() {
  const store = new Map();
  return {
    store,
    async get(key, opts) {
      const val = store.get(key);
      if (val === undefined) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
      store.set(key, val);
    }
  };
}

function createMockDb({
  userId = 'user-1',
  scopes = '',
  cases = [],
  sales = [],
  items = [],
  recons = []
} = {}) {
  const auditRows = [];
  const state = {
    cases: cases.map(c => ({ ...c })),
    sales: sales.map(s => ({ ...s })),
    items: items.map(i => ({ ...i })),
    recons: recons.map(r => ({ ...r })),
    auditRows
  };

  function makeStmt(sql) {
    let bound = [];
    const stmt = {
      sql,
      bind(...args) {
        bound = args;
        return stmt;
      },
      async first() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM users WHERE id = ?')) {
          return { id: bound[0], email: 'owner@test.local', name: 'Owner', status: 'Active', role: 'user', token_version: 1, email_verified: 1 };
        }
        if (s.includes('SELECT scopes FROM ebay_oauth_tokens')) {
          return bound[0] === userId ? { scopes } : null;
        }
        if (s.includes('SELECT * FROM ebay_post_order_cases WHERE id = ? AND user_id = ?')) {
          return state.cases.find(c => c.id === bound[0] && c.user_id === bound[1]) || null;
        }
        if (s.includes('SELECT * FROM auction_sales WHERE id = ? AND user_id = ?')) {
          return state.sales.find(r => r.id === bound[0] && r.user_id === bound[1]) || null;
        }
        if (s.includes('SELECT * FROM auction_items WHERE id = ? AND user_id = ?')) {
          return state.items.find(r => r.id === bound[0] && r.user_id === bound[1]) || null;
        }
        if (s.includes('SELECT * FROM ebay_fee_reconciliations WHERE sale_id = ? AND user_id = ?')) {
          return state.recons.find(r => r.sale_id === bound[0] && r.user_id === bound[1]) || null;
        }
        return null;
      },
      async all() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('SELECT COUNT(*) AS total FROM ebay_post_order_cases')) {
          return { results: [{ total: state.cases.filter(c => c.user_id === bound[0]).length }] };
        }
        if (s.includes('FROM ebay_post_order_cases c')) {
          return { results: state.cases.filter(c => c.user_id === bound[0]) };
        }
        if (s.includes('FROM ebay_funds_snapshots')) {
          return { results: [{ capabilities_json: '{}' }] };
        }
        return { results: [] };
      },
      async run() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('INSERT INTO sync_audit')) {
          auditRows.push({ sql: s, binds: [...bound] });
          return { meta: { changes: 1 } };
        }
        if (s.startsWith('UPDATE ebay_post_order_cases SET case_status = ?')) {
          const [nextStatus, nextReqAction, caseId, uid] = bound;
          const row = state.cases.find(c => c.id === caseId && c.user_id === uid);
          if (row) {
            row.case_status = nextStatus;
            row.requires_action = nextReqAction;
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        return { meta: { changes: 0 } };
      }
    };
    return stmt;
  }

  return {
    state,
    prepare: makeStmt,
    async batch(stmts) {
      const out = [];
      for (const st of stmts) {
        if (st.sql.trim().toUpperCase().startsWith('SELECT')) {
          out.push(await st.all());
        } else {
          out.push(await st.run());
        }
      }
      return out;
    }
  };
}

describe('Phase 2.6A Buyer Requests Inbox', () => {
  it('1. gates all 4 families independently using token-exact scope checks (sell.payment.dispute only)', () => {
    const partialScopes = `${EBAY_SCOPE_SELL_RETURN} ${EBAY_SCOPE_SELL_INQUIRY}`;
    const caps = evaluateBuyerRequestCapabilities(partialScopes, { EBAY_BUYER_REQUESTS_ACTIONS_ENABLED: 'false' });
    assert.deepEqual(caps, {
      returns: true,
      cancellations: false,
      inquiries: true,
      payment_disputes: false,
      actions_enabled: false
    });
    assert.equal(hasFamilyScope(EBAY_SCOPE_SELL_PAYMENT_DISPUTE, 'payment_disputes'), true);
    assert.equal(hasFamilyScope('https://api.ebay.com/oauth/api_scope/sell.fulfillment', 'payment_disputes'), false);
    assert.equal(hasFamilyScope('sell.return.readonly', 'returns'), false);
    assert.equal(hasFamilyScope(EBAY_SCOPE_SELL_CANCELLATION, 'cancellations'), true);
    assert.equal(resolveCaseFamily({ case_source: 'finances_dispute', case_type: 'dispute' }), 'payment_disputes');
    assert.equal(resolveCaseFamily({ case_source: 'post_order_inquiry', case_type: 'inquiry' }), 'inquiries');
    assert.equal(resolveCaseFamily({ case_source: 'fulfillment_cancel', case_type: 'cancellation' }), 'cancellations');
    assert.equal(resolveCaseFamily({ case_source: 'post_order_return', case_type: 'return' }), 'returns');
  });

  it('2. returns local D1 rows with 0 outbound fetch calls when families are ungranted', async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('Outbound fetch must not be called');
    };
    try {
      const db = createMockDb({
        scopes: EBAY_SCOPE_SELL_RETURN,
        cases: [
          {
            id: 'case-1',
            user_id: 'user-1',
            case_source: 'fulfillment_cancel',
            external_case_id: 'ext-1',
            case_type: 'cancellation',
            case_status: 'IN_PROGRESS',
            requires_action: 1,
            ebay_order_id: '11-22222-33333',
            claim_amount: 50
          }
        ]
      });
      const env = { DB: db, JWT_SECRET: 'test-secret-phase26', RATE_LIMIT_KV: createMockKv(), EBAY_BUYER_REQUESTS_ACTIONS_ENABLED: 'false' };
      const cookie = await createSignedAuthCookie('user-1', env.JWT_SECRET);

      const listRes = await onRequestCases({
        request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/cases', { headers: { Cookie: cookie } }),
        env
      });
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.cases.length, 1);
      assert.equal(listJson.degraded, true);
      assert.equal(listJson.degraded_message, BUYER_REQUEST_PERMISSION_REQUIRED_MSG);
      assert.equal(listJson.capabilities.buyer_requests.returns, true);
      assert.equal(listJson.capabilities.buyer_requests.cancellations, false);
      assert.equal(listJson.family_messages.cancellations, BUYER_REQUEST_PERMISSION_REQUIRED_MSG);

      const syncRes = await onRequestBuyerRequestsSync({
        request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/buyer-requests/sync', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ family: 'all' })
        }),
        env
      });
      assert.equal(syncRes.status, 200);
      const syncJson = await syncRes.json();
      assert.equal(syncJson.family_status.cancellations.available, false);
      assert.equal(syncJson.family_status.cancellations.message, BUYER_REQUEST_PERMISSION_REQUIRED_MSG);
      assert.equal(syncJson.family_status.returns.probe_pending, true);
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('3. computes exact financial waterfall, unlinked incomplete state, and deadline warnings', () => {
    const fin = buildBuyerRequestPreviewFinancials({
      action: 'issue_partial_refund',
      caseRow: { claim_amount: 76.95 },
      sale: { gross_sale_price: 70, buyer_shipping_paid: 6.95, true_total_cost: 1, net_profit: 54.74, platform_fees_amt: 11.86 },
      item: { true_total_cost: 1 },
      recon: { final_value_fee: 11.86 },
      refundAmount: 25,
      shippingLoss: 2.5
    });
    assert.equal(fin.sale_linked, true);
    assert.equal(fin.estimate_complete, true);
    assert.equal(fin.refund_amount, 25);
    assert.equal(fin.estimated_fee_credit, 3.85);
    assert.equal(fin.unrecovered_shipping_loss, 2.5);
    assert.equal(fin.net_profit_impact, -23.65);
    assert.equal(fin.projected_net_profit, 31.09);

    const unlinked = buildBuyerRequestPreviewFinancials({
      action: 'issue_full_refund',
      caseRow: { claim_amount: 40 },
      sale: null
    });
    assert.equal(unlinked.estimate_complete, false);
    assert.equal(unlinked.estimated_fee_credit, null);
    assert.equal(unlinked.projected_net_profit, null);
    assert.equal(unlinked.warning_badge, 'Cost estimate incomplete');

    const nowMs = Date.parse('2026-12-29T12:00:00Z');
    const overdue = buildBuyerRequestDeadlineWarning('2026-12-29T10:00:00Z', nowMs);
    assert.equal(overdue.urgent, true);
    assert.equal(overdue.overdue, true);
    const soon = buildBuyerRequestDeadlineWarning('2026-12-29T20:00:00Z', nowMs);
    assert.equal(soon.urgent, true);
    assert.equal(soon.overdue, false);
    const summary = buildBuyerRequestPreviewSummary({ action: 'issue_partial_refund', financials: fin, deadlineWarning: soon });
    assert.equal(summary.action_fee_usd, 0);
    assert.equal(summary.requires_confirmation, true);
    assert.equal(summary.local_ledger_policy, 'owner_confirmation_required');
  });

  it('4. blocks (never silently strips) SKU, lot, invoice, email, phone, and address in 500-char notes', () => {
    const clean = validateBuyerRequestMessage('Thanks for letting me know. I am reviewing this right away.');
    assert.equal(clean.ok, true);

    const tooLong = validateBuyerRequestMessage('a'.repeat(BUYER_REQUEST_MESSAGE_MAX_CHARS + 1));
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.code, 'MESSAGE_TOO_LONG');

    for (const sample of [
      'Checking OP-260820-3Z88 for you',
      'Order is in Lot #12862710',
      'See invoice 987654 please',
      'Email me at buyer@example.com',
      'Call 555-123-4567 anytime',
      'Ship to 123 Main Street instead'
    ]) {
      const res = validateBuyerRequestMessage(sample);
      assert.equal(res.ok, false, `Should block: ${sample}`);
      assert.equal(res.code, 'MESSAGE_CONTAINS_SENSITIVE_INFO');
    }
  });

  it('5. verifies 5-min user-bound HMAC preview_token (tampered, expired, cross-user)', async () => {
    const env = { JWT_SECRET: 'test-secret-phase26' };
    const msgHash = await hashBuyerRequestMessage('Happy to help.');
    const stateHash = await hashBuyerRequestState({ id: 'case-1', case_status: 'OPEN', requires_action: 1 });
    const signed = await createBuyerRequestPreviewToken(env, {
      userId: 'user-1',
      caseId: 'case-1',
      externalCaseId: 'ext-1',
      requestFamily: 'returns',
      action: 'issue_partial_refund',
      refundAmount: 15,
      shippingLoss: 0,
      messageHash: msgHash,
      stateHash
    });
    const okCheck = await verifyBuyerRequestPreviewToken(env, signed.token, { userId: 'user-1' });
    assert.equal(okCheck.ok, true);

    const crossUser = await verifyBuyerRequestPreviewToken(env, signed.token, { userId: 'user-2' });
    assert.equal(crossUser.ok, false);
    assert.equal(crossUser.code, 'PREVIEW_TOKEN_MISMATCH');

    const tampered = await verifyBuyerRequestPreviewToken(env, `${signed.token}x`, { userId: 'user-1' });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, 'PREVIEW_TOKEN_INVALID');

    const expired = await createBuyerRequestPreviewToken(env, {
      userId: 'user-1',
      caseId: 'case-1',
      requestFamily: 'returns',
      action: 'approve_return',
      refundAmount: 0,
      shippingLoss: 0,
      messageHash: msgHash,
      stateHash
    }, -1000);
    const expCheck = await verifyBuyerRequestPreviewToken(env, expired.token, { userId: 'user-1' });
    assert.equal(expCheck.ok, false);
    assert.equal(expCheck.code, 'PREVIEW_TOKEN_EXPIRED');
  });

  it('6. enforces kill switch (503), confirmed:true (400), KV idempotency replay, closed-case (409), and zero silent ledger mutations', async () => {
    const kv = createMockKv();
    const db = createMockDb({
      scopes: EBAY_SCOPE_SELL_RETURN,
      cases: [{
        id: 'case-ret-1',
        user_id: 'user-1',
        case_source: 'post_order_return',
        external_case_id: 'ret-1',
        case_type: 'return',
        case_status: 'OPEN',
        requires_action: 1,
        sale_id: 'sale-1',
        item_id: 'item-1',
        claim_amount: 70
      }],
      sales: [{
        id: 'sale-1',
        user_id: 'user-1',
        item_id: 'item-1',
        gross_sale_price: 70,
        buyer_shipping_paid: 0,
        true_total_cost: 10,
        platform_fees_amt: 10,
        net_profit: 50
      }],
      items: [{
        id: 'item-1',
        user_id: 'user-1',
        status: 'Sold',
        true_total_cost: 10
      }]
    });
    const secret = 'test-secret-phase26';
    const cookie = await createSignedAuthCookie('user-1', secret);

    // Kill switch OFF (default)
    const disabledEnv = { DB: db, JWT_SECRET: secret, RATE_LIMIT_KV: kv, EBAY_BUYER_REQUESTS_ACTIONS_ENABLED: 'false' };
    const killRes = await onRequestBuyerRequestsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/buyer-requests/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, idempotency_key: 'k0', preview_token: 'a.b' })
      }),
      env: disabledEnv
    });
    assert.equal(killRes.status, 503);

    // Enabled for guard verification
    const enabledEnv = { DB: db, JWT_SECRET: secret, RATE_LIMIT_KV: kv, EBAY_BUYER_REQUESTS_ACTIONS_ENABLED: 'true' };
    const prevRes = await onRequestBuyerRequestsPreview({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/buyer-requests/preview', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ case_id: 'case-ret-1', action: 'issue_full_refund', message: 'Processing your return.' })
      }),
      env: enabledEnv
    });
    assert.equal(prevRes.status, 200);
    const prevJson = await prevRes.json();
    assert.ok(prevJson.preview_token);

    // Missing confirmed: true
    const noConf = await onRequestBuyerRequestsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/buyer-requests/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotency_key: 'k1', preview_token: prevJson.preview_token, message: 'Processing your return.' })
      }),
      env: enabledEnv
    });
    assert.equal(noConf.status, 400);

    // Adapter pending fails closed with 503 and writes sync_audit intent + outcome
    const pendingRes = await onRequestBuyerRequestsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/buyer-requests/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, idempotency_key: 'k-pending', preview_token: prevJson.preview_token, message: 'Processing your return.' })
      }),
      env: enabledEnv
    });
    assert.equal(pendingRes.status, 503);
    assert.equal(db.state.auditRows.length, 2);

    // Successful apply via injected adapter updates case status ONLY (zero silent auction_sales / auction_items change)
    let adapterCalls = 0;
    const applyAdapter = async () => {
      adapterCalls++;
      return { ok: true, http_status: 200, next_status: 'IN_PROGRESS', requires_action: 0 };
    };
    const applyRes1 = await onRequestBuyerRequestsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/buyer-requests/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, idempotency_key: 'k-apply-1', preview_token: prevJson.preview_token, message: 'Processing your return.' })
      }),
      env: enabledEnv,
      applyAdapter
    });
    assert.equal(applyRes1.status, 200);
    assert.equal(adapterCalls, 1);
    assert.equal(db.state.sales.length, 1, 'auction_sales must NOT be deleted automatically');
    assert.equal(db.state.items[0].status, 'Sold', 'auction_items status must NOT be overwritten automatically');

    // KV idempotency replay does NOT re-call adapter
    const applyRes2 = await onRequestBuyerRequestsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/buyer-requests/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, idempotency_key: 'k-apply-1', preview_token: prevJson.preview_token, message: 'Processing your return.' })
      }),
      env: enabledEnv,
      applyAdapter
    });
    assert.equal(applyRes2.status, 200);
    const replayJson = await applyRes2.json();
    assert.equal(replayJson.idempotent_replay, true);
    assert.equal(adapterCalls, 1);

    // Closed case returns 409
    db.state.cases[0].case_status = 'CLOSED';
    const closedPrev = await onRequestBuyerRequestsPreview({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/buyer-requests/preview', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ case_id: 'case-ret-1', action: 'approve_return' })
      }),
      env: enabledEnv
    });
    assert.equal(closedPrev.status, 409);
  });

  it('7. evaluates Attention deadline rules (+0 subrequests), removes buyer_handle, and updates Returns & Cancels copy', () => {
    const nowMs = Date.parse('2026-12-29T12:00:00Z');
    const { findings, evaluatedRules } = evaluateAttentionRules({
      opsTablesAvailable: true,
      opsCases: [
        {
          id: 'c-overdue',
          case_source: 'post_order_return',
          external_case_id: 'ret-overdue',
          case_type: 'return',
          case_status: 'OPEN',
          requires_action: 1,
          buyer_handle: 'do_not_expose_buyer',
          ebay_order_id: '11-11111-11111',
          response_due_at: '2026-12-29T10:00:00Z',
          claim_amount: 30
        },
        {
          id: 'c-soon',
          case_source: 'fulfillment_cancel',
          external_case_id: 'can-soon',
          case_type: 'cancellation',
          case_status: 'IN_PROGRESS',
          requires_action: 1,
          buyer_handle: 'do_not_expose_buyer_2',
          ebay_order_id: '22-22222-22222',
          response_due_at: '2026-12-29T20:00:00Z',
          claim_amount: 45
        }
      ],
      mode: 'd1_only',
      nowMs
    });

    assert.ok(evaluatedRules.has(ATTENTION_RULES.BUYER_REQUEST_DEADLINE_OVERDUE));
    assert.ok(evaluatedRules.has(ATTENTION_RULES.BUYER_REQUEST_DEADLINE_SOON));
    const overdue = findings.find(f => f.rule === ATTENTION_RULES.BUYER_REQUEST_DEADLINE_OVERDUE);
    const soon = findings.find(f => f.rule === ATTENTION_RULES.BUYER_REQUEST_DEADLINE_SOON);
    const openAction = findings.find(f => f.rule === ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION);
    assert.ok(overdue);
    assert.ok(soon);
    assert.ok(openAction);
    assert.equal(overdue.evidence.tab, 'returns');
    assert.equal(soon.evidence.tab, 'returns');
    assert.equal('buyer_handle' in openAction.evidence, false);
    assert.equal('buyer_handle' in overdue.evidence, false);
    assert.ok(openAction.evidence.clears_when.includes('Sales Log > Returns & Cancels'));
  });

  it('8. redacts structured JSON logs strictly to allowlisted fields', () => {
    const captured = [];
    const origLog = console.log;
    console.log = (line) => captured.push(line);
    try {
      logBuyerRequestEvent('info', {
        correlation_id: 'corr-123',
        request_family: 'returns',
        action: 'preview',
        outcome: 'previewed',
        duration_ms: 12,
        buyer_handle: 'secret_handle',
        message: 'private message text',
        preview_token: 'tok.secret',
        evidence_file: 'receipt.pdf',
        address: '123 Main St'
      });
    } finally {
      console.log = origLog;
    }
    assert.equal(captured.length, 1);
    const parsed = JSON.parse(captured[0]);
    assert.equal(parsed.scope, 'ebay_buyer_requests');
    assert.equal(parsed.correlation_id, 'corr-123');
    assert.equal(parsed.request_family, 'returns');
    assert.equal(parsed.action, 'preview');
    assert.equal(parsed.outcome, 'previewed');
    assert.equal(parsed.duration_ms, 12);
    assert.equal('buyer_handle' in parsed, false);
    assert.equal('message' in parsed, false);
    assert.equal('preview_token' in parsed, false);
    assert.equal('evidence_file' in parsed, false);
    assert.equal('address' in parsed, false);
  });

  it('9. enforces plain-English UI hygiene, zero banned terms, zero em dashes, OPS_TABS === 5, and zero shortened dispute alias', () => {
    const returnsSrc = fs.readFileSync(path.join(ROOT, 'src/components/operations/ReturnsCasesTab.jsx'), 'utf8');
    const salesSrc = fs.readFileSync(path.join(ROOT, 'src/components/SalesLogView.jsx'), 'utf8');
    const fmtSrc = fs.readFileSync(path.join(ROOT, 'src/utils/orderFormatting.js'), 'utf8');
    const ctrlSrc = fs.readFileSync(path.join(ROOT, 'functions/utils/buyerRequestControl.js'), 'utf8');

    const tabsBlock = salesSrc.match(/const OPS_TABS = \[([\s\S]*?)\];/);
    assert.ok(tabsBlock, 'OPS_TABS declaration must exist');
    const tabIds = tabsBlock[1].match(/id:\s*'/g) || [];
    assert.equal(tabIds.length, 5, 'OPS_TABS must stay at 5');

    assert.equal(formatCaseSourceLabel('FULFILLMENT_CANCEL'), 'Order update');
    assert.equal(formatCapabilityStatusLabel('unavailable_scope_or_app_approval'), BUYER_REQUEST_PERMISSION_REQUIRED_MSG);

    for (const [label, src] of [
      ['ReturnsCasesTab.jsx', returnsSrc],
      ['orderFormatting.js', fmtSrc],
      ['buyerRequestControl.js', ctrlSrc]
    ]) {
      assert.equal(src.includes('\u2014'), false, `${label} must contain zero em dashes`);
      assert.equal(src.includes('sell.dispute'), false, `${label} must not reference shortened dispute alias`);
      assert.equal(src.includes('marketplace_insights'), false, `${label} must not reference marketplace_insights`);
      assert.equal(src.includes('api.dll'), false, `${label} must not reference Trading XML`);
    }

    assert.equal(salesSrc.includes('Post-Order Returns:'), false, 'SalesLogView banner must not leak raw poCap');
    for (const banned of ['sell.return', 'sell.cancellation', 'sell.inquiry', 'sell.payment.dispute', 'Post-Order', 'unavailable_scope_or_app_approval', 'Phase 2.6', 'Phase 3A', 'HMAC']) {
      assert.equal(returnsSrc.includes(banned), false, `ReturnsCasesTab.jsx must not display ${banned}`);
    }
    assert.ok(returnsSrc.includes('$0.00 to check or reply'));
    assert.ok(returnsSrc.includes('Action needed'));
    assert.ok(returnsSrc.includes('Waiting on buyer or eBay'));
    assert.ok(returnsSrc.includes('Resolved history'));
    assert.ok(returnsSrc.includes('Check eBay requests'));
  });
});
