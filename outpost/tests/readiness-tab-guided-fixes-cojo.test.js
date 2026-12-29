import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import {
  isNonNumberedAuthenticator,
  getAuthenticatorPolicy
} from '../functions/utils/authenticatorPolicy.js';
import { computeListingCompleteness, getNonOverlappingSpecificsDetails } from '../functions/utils/listingCompleteness.js';
import { evaluateAttentionRules, ATTENTION_RULES } from '../functions/utils/attentionEngine.js';
import { resolveAttentionOpenTarget } from '../src/utils/attentionHelpers.js';
import { DEDUCTION_FIX_MAP, resolveGuidedFixTarget } from '../src/utils/completenessFixMap.js';
import { computeListingReadiness } from '../src/utils/listingReadiness.js';
import { AUTHENTICATORS } from '../src/utils/certLookup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

describe('COJO / non-numbered authenticator policy', () => {
  it('recognizes COJO, all aliases, and generic paper COAs as non-numbered', () => {
    const nonNumbered = [
      'COJO',
      'cojo',
      'COJO Sports',
      'COJO Sportscards',
      'COJO Memorabilia',
      'COJO Sport Collectables',
      'COJO Sports Collectables',
      'COJO Sport Collectibles',
      'COJO Sports Collectibles',
      'COJO Collectables',
      'COJO Collectibles',
      'In-Person COA',
      'Store COA',
      'Promoter COA',
      'Gallery COA'
    ];
    for (const auth of nonNumbered) {
      assert.equal(isNonNumberedAuthenticator(auth), true, `Expected non-numbered: ${auth}`);
      const policy = getAuthenticatorPolicy(auth);
      assert.equal(policy.isNonNumbered, true);
      assert.equal(policy.requiresCertNumber, false);
      assert.equal(policy.supportsOnlineLookup, false);
    }
  });

  it('keeps strict numbered policy for PSA, JSA, Beckett, Fanatics, and other major authenticators', () => {
    const numbered = [
      'PSA',
      'PSA/DNA',
      'JSA',
      'James Spence Authentication',
      'Beckett',
      'BAS',
      'BGS',
      'Fanatics',
      'SWAU',
      'Upper Deck',
      'Steiner',
      'Schwartz',
      'MLB Authenticated',
      'NFL Authenticated',
      'NBA Authenticated',
      'ACOA',
      'SGC',
      'CGC',
      'Tristar'
    ];
    for (const auth of numbered) {
      assert.equal(isNonNumberedAuthenticator(auth), false, `Expected numbered: ${auth}`);
      const policy = getAuthenticatorPolicy(auth);
      assert.equal(policy.isNonNumbered, false);
      assert.equal(policy.requiresCertNumber, true);
      assert.equal(policy.supportsOnlineLookup, true);
    }
  });

  it('includes COJO entry in certLookup AUTHENTICATORS and exempts COJO in listingReadiness', () => {
    const cojoEntry = AUTHENTICATORS.find(a => a.id === 'COJO');
    assert.ok(cojoEntry, 'Expected COJO in AUTHENTICATORS');
    assert.equal(cojoEntry.nonNumbered, true);

    const cojoReadiness = computeListingReadiness({
      item_name: 'COJO Signed Mini Helmet',
      authenticator: 'COJO Sport Collectables',
      cert_number: '',
      item_condition: 'New',
      true_total_cost: 20,
      current_list_price: 80,
      est_shipping_cost: 9.95,
      image_url: 'https://i.ebayimg.com/images/g/abc/s-l1200.jpg'
    });
    assert.equal(cojoReadiness.checks.cert, true);

    const jsaReadiness = computeListingReadiness({
      item_name: 'JSA Signed Mini Helmet',
      authenticator: 'JSA',
      cert_number: '',
      item_condition: 'New',
      true_total_cost: 20,
      current_list_price: 80,
      est_shipping_cost: 9.95,
      image_url: 'https://i.ebayimg.com/images/g/abc/s-l1200.jpg'
    });
    assert.equal(jsaReadiness.checks.cert, false);
  });
});

describe('computeListingCompleteness COJO scoring and fix metadata', () => {
  it('scores COJO 10/10 when cert_verified=1 even with no cert_number', () => {
    const res = computeListingCompleteness({
      authenticator: 'COJO Sport Collectables',
      cert_number: '',
      cert_verified: 1
    });
    const authCat = res.categories.find(c => c.key === 'authentication');
    assert.equal(authCat.earned, 10);
    assert.equal(authCat.max, 10);
    assert.equal(authCat.deductions.length, 0);
    assert.equal(authCat.meta?.auth_mode, 'non_numbered_coa');
    assert.equal(authCat.meta?.authenticator, 'COJO');
    assert.equal(authCat.meta?.coa_confirmed, true);
  });

  it('scores COJO 10/10 when photoVerification.visual_status is verified', () => {
    const res = computeListingCompleteness(
      { authenticator: 'COJO', cert_number: '', cert_verified: 0 },
      { photoVerification: { visual_status: 'verified' } }
    );
    const authCat = res.categories.find(c => c.key === 'authentication');
    assert.equal(authCat.earned, 10);
    assert.equal(authCat.deductions.length, 0);
    assert.equal(authCat.meta?.coa_confirmed, true);
  });

  it('scores unconfirmed COJO 5/10 with only coa_unconfirmed (no cert/hologram penalty)', () => {
    const res = computeListingCompleteness(
      { authenticator: 'COJO', cert_number: '', cert_verified: 0 },
      { photoVerification: { visual_status: 'unverified' } }
    );
    const authCat = res.categories.find(c => c.key === 'authentication');
    assert.equal(authCat.earned, 5);
    assert.deepEqual(authCat.deductions.map(d => d.code), ['coa_unconfirmed']);
    assert.equal(authCat.deductions[0].fix.tab, 'details');
    assert.equal(authCat.deductions[0].fix.anchor, 'fix-anchor-auth-cert');
  });

  it('does NOT confirm COJO when photoVerification.visual_status is mismatch_flagged', () => {
    const res = computeListingCompleteness(
      { authenticator: 'COJO', cert_number: '', cert_verified: 1 },
      { photoVerification: { visual_status: 'mismatch_flagged' } }
    );
    const authCat = res.categories.find(c => c.key === 'authentication');
    assert.equal(authCat.earned, 5);
    assert.deepEqual(authCat.deductions.map(d => d.code), ['coa_unconfirmed']);
    assert.equal(authCat.meta?.coa_confirmed, false);
  });

  it('keeps strict 0/10 penalties for numbered authenticators without cert_number', () => {
    const res = computeListingCompleteness({
      authenticator: 'JSA',
      cert_number: '',
      cert_verified: 0
    });
    const authCat = res.categories.find(c => c.key === 'authentication');
    assert.equal(authCat.earned, 0);
    assert.deepEqual(
      authCat.deductions.map(d => d.code).sort(),
      ['cert_unverified', 'missing_cert_number']
    );
  });

  it('maps 100% of emitted deduction codes to completenessFixMap with matching tab and anchor', () => {
    const emptyItem = computeListingCompleteness({
      authenticator: 'JSA',
      cert_number: '',
      cert_verified: 0,
      est_shipping_cost: 0,
      current_list_price: 0
    });
    const shortItem = computeListingCompleteness({
      authenticator: 'COJO',
      cert_number: '',
      cert_verified: 0,
      current_list_price: 10,
      floor_price: 50,
      attributes: JSON.stringify({
        ebay_title: 'Short title',
        ebay_description: 'Short desc',
        category_id: '12345',
        ebay_aspects: { Brand: 'Test' },
        condition_descriptor_required_ids: ['40001'],
        image_urls: ['https://i.ebayimg.com/images/g/1/s-l1200.jpg']
      })
    });
    const tooLongAndMidPhotos = computeListingCompleteness({
      attributes: JSON.stringify({
        ebay_title: 'A'.repeat(90),
        category_id: '12345',
        ebay_aspects_required: ['Player/Athlete'],
        ebay_aspects: {},
        image_urls: [
          'https://i.ebayimg.com/images/g/1/s-l1200.jpg',
          'https://i.ebayimg.com/images/g/2/s-l1200.jpg',
          'https://i.ebayimg.com/images/g/3/s-l1200.jpg',
          'https://i.ebayimg.com/images/g/4/s-l1200.jpg'
        ]
      })
    });

    const allDeductions = [emptyItem, shortItem, tooLongAndMidPhotos]
      .flatMap(r => r.categories)
      .flatMap(c => c.deductions || []);

    const seenCodes = new Set();
    for (const d of allDeductions) {
      seenCodes.add(d.code);
      assert.ok(DEDUCTION_FIX_MAP[d.code], `Missing DEDUCTION_FIX_MAP entry for ${d.code}`);
      const target = resolveGuidedFixTarget(d);
      assert.equal(d.fix.anchor, target.anchorId, `Anchor mismatch for ${d.code}`);
      const listingRoutedCodes = new Set([
        'description_empty',
        'description_short',
        'missing_category_id',
        'missing_required_aspects',
        'few_aspects_filled',
        'missing_condition_descriptors',
        'shipping_estimate_low',
        'price_zero_or_missing',
        'price_below_floor',
        'missing_floor_price'
      ]);
      if (listingRoutedCodes.has(d.code)) {
        assert.equal(target.tab, 'listing', `Expected merged listing tab for ${d.code}`);
      } else if (d.fix.tab === 'financial') {
        assert.equal(target.tab, 'listing', `Expected merged listing tab for legacy financial code ${d.code}`);
      } else {
        assert.equal(d.fix.tab, target.tab, `Tab mismatch for ${d.code}`);
      }
      assert.ok(target.anchorId.startsWith('fix-anchor-'), `Invalid anchor for ${d.code}`);
      assert.ok(target.instructions.length > 10, `Missing instructions for ${d.code}`);
    }
    assert.ok(seenCodes.has('required_aspects_unknown'));
    assert.ok(seenCodes.has('coa_unconfirmed'));
    assert.ok(seenCodes.has('missing_condition_descriptors'));
    assert.ok(seenCodes.has('title_too_long'));
    assert.ok(seenCodes.has('title_short'));
    assert.ok(seenCodes.has('photos_under_8'));
  });

  it('awards full credit with zero required_aspects_unknown deduction when ebay_aspects_required is explicitly []', () => {
    const baseAspects = {
      Brand: 'Riddell',
      Player: 'Joe Montana',
      Sport: 'Football',
      Team: 'San Francisco 49ers',
      Original: 'Original',
      Signed: 'Yes',
      Authentication: 'JSA',
      Product: 'Helmet'
    };

    // Case 1: explicitly loaded empty array [] -> full 20/20, no required_aspects_unknown
    const loadedEmpty = computeListingCompleteness({
      attributes: JSON.stringify({
        category_id: '27286',
        ebay_aspects: baseAspects,
        ebay_aspects_required: []
      })
    });
    const catLoaded = loadedEmpty.categories.find(c => c.key === 'category_specifics');
    assert.equal(catLoaded.earned, 20);
    assert.equal(catLoaded.max, 20);
    assert.equal(catLoaded.deductions.some(d => d.code === 'required_aspects_unknown'), false);
    assert.equal(catLoaded.meta?.required_aspects_loaded, true);
    assert.equal(catLoaded.meta?.required_aspects_total, 0);
    assert.equal(getNonOverlappingSpecificsDetails(loadedEmpty).required_aspects_known, true);

    // Case 2: null -> still emits required_aspects_unknown (-5 pts)
    const explicitNull = computeListingCompleteness({
      attributes: JSON.stringify({
        category_id: '27286',
        ebay_aspects: baseAspects,
        ebay_aspects_required: null
      })
    });
    const catNull = explicitNull.categories.find(c => c.key === 'category_specifics');
    assert.equal(catNull.earned, 15);
    assert.equal(catNull.max, 20);
    const nullDed = catNull.deductions.find(d => d.code === 'required_aspects_unknown');
    assert.ok(nullDed, 'Expected required_aspects_unknown deduction for null');
    assert.equal(nullDed.points, 5);
    assert.equal(catNull.meta?.required_aspects_loaded, false);
    assert.equal(getNonOverlappingSpecificsDetails(explicitNull).required_aspects_known, false);

    // Case 3: undefined / missing key -> still emits required_aspects_unknown (-5 pts)
    const missingKey = computeListingCompleteness({
      attributes: JSON.stringify({
        category_id: '27286',
        ebay_aspects: baseAspects
      })
    });
    const catMissing = missingKey.categories.find(c => c.key === 'category_specifics');
    assert.equal(catMissing.earned, 15);
    assert.equal(catMissing.max, 20);
    const missingDed = catMissing.deductions.find(d => d.code === 'required_aspects_unknown');
    assert.ok(missingDed, 'Expected required_aspects_unknown deduction for undefined');
    assert.equal(missingDed.points, 5);
    assert.equal(catMissing.meta?.required_aspects_loaded, false);
    assert.equal(getNonOverlappingSpecificsDetails(missingKey).required_aspects_known, false);
  });
});

describe('attentionEngine COJO exemption and deep-link routing', () => {
  it('does not fire missing_cert_on_signed for COJO while firing it for JSA', () => {
    const res = evaluateAttentionRules({
      items: [
        {
          id: 'item-cojo',
          sku: 'OP-COJO-1',
          item_name: 'COJO Signed Bat',
          status: 'Listed',
          authenticator: 'COJO Sport Collectables',
          cert_number: '',
          cert_verified: 0,
          current_list_price: 100,
          floor_price: 50,
          attributes: '{}'
        },
        {
          id: 'item-jsa',
          sku: 'OP-JSA-1',
          item_name: 'JSA Signed Bat',
          status: 'Listed',
          authenticator: 'JSA',
          cert_number: '',
          cert_verified: 0,
          current_list_price: 100,
          floor_price: 50,
          attributes: '{}'
        }
      ],
      mode: 'd1_only',
      nowMs: Date.UTC(2026, 11, 26)
    });

    const missingCertFindings = res.findings.filter(f => f.rule === ATTENTION_RULES.MISSING_CERT_ON_SIGNED);
    assert.equal(missingCertFindings.length, 1);
    assert.equal(missingCertFindings[0].item_id, 'item-jsa');
  });

  it('routes Attention rules to the correct modal tabs and guided fix anchors', () => {
    const specifics = resolveAttentionOpenTarget('listing_specifics_incomplete', {
      missing_codes: ['required_aspects_unknown', 'photos_under_4']
    });
    assert.equal(specifics.tab, 'readiness');
    assert.deepEqual(specifics.highlightDeductionCodes, ['required_aspects_unknown', 'photos_under_4']);

    for (const r of [
      'missing_ebay_title',
      'outpost_description_empty_ebay_present',
      'missing_package_weight_dims',
      'missing_storage_location',
      'missing_cert_on_signed',
      'cert_unverified_aged'
    ]) {
      assert.equal(resolveAttentionOpenTarget(r).tab, 'readiness', `Expected readiness for ${r}`);
    }

    for (const r of [
      'photo_url_broken',
      'photo_duplicate_across_items',
      'photo_ebay_parity_drift',
      'photo_hologram_mismatch'
    ]) {
      const target = resolveAttentionOpenTarget(r);
      assert.equal(target.tab, 'details');
      assert.equal(target.initialFixGuide?.anchorId, 'fix-anchor-photo-verification');
    }

    assert.equal(resolveAttentionOpenTarget('price_above_market').tab, 'listing');
    assert.equal(resolveAttentionOpenTarget('price_below_floor').tab, 'listing');
    assert.equal(resolveAttentionOpenTarget('price_below_floor').initialFixGuide?.anchorId, 'fix-anchor-pricing-controls');
  });
});

describe('Readiness tab and GuidedFixBanner SSR smoke + em-dash guard', () => {
  it('renders EditItemModal, EditTabNav, EditTabReadiness, and GuidedFixBanner cleanly via SSR', async () => {
    const vite = await createServer({
      root: outpostRoot,
      configFile: false,
      plugins: [react()],
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      resolve: { dedupe: ['react', 'react-dom'] },
      ssr: { external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react'] },
      optimizeDeps: { noDiscovery: true, include: [] }
    });

    try {
      const React = requireFromOutpost('react');
      const { renderToString } = requireFromOutpost('react-dom/server');
      const { EditItemModal } = await vite.ssrLoadModule('/src/components/EditItemModal.jsx');
      const { EditTabNav, TABS } = await vite.ssrLoadModule('/src/components/edit/EditTabNav.jsx');
      const { EditTabReadiness } = await vite.ssrLoadModule('/src/components/edit/EditTabReadiness.jsx');
      const { EditTabDetails } = await vite.ssrLoadModule('/src/components/edit/EditTabDetails.jsx');
      const { GuidedFixBanner } = await vite.ssrLoadModule('/src/components/edit/GuidedFixBanner.jsx');

      assert.equal(TABS[2].id, 'readiness');
      assert.equal(TABS[2].label, 'Readiness');

      const sampleCompleteness = computeListingCompleteness({
        authenticator: 'COJO',
        cert_number: '',
        cert_verified: 0,
        current_list_price: 0
      });

      const navHtml = renderToString(React.createElement(EditTabNav, {
        activeTab: 'readiness',
        setActiveTab: () => {},
        form: { status: 'Listed' },
        completeness: sampleCompleteness
      }));
      assert.ok(navHtml.includes('Readiness'));

      const readinessHtml = renderToString(React.createElement(EditTabReadiness, {
        completeness: sampleCompleteness,
        highlightDeductionCodes: ['coa_unconfirmed'],
        onFixDeduction: () => {},
        onSwitchTab: () => {},
        onRefreshCompleteness: () => {}
      }));
      assert.ok(readinessHtml.includes('From Attention'));
      assert.ok(readinessHtml.includes('Paper COA'));

      const bannerHtml = renderToString(React.createElement(GuidedFixBanner, {
        guide: resolveGuidedFixTarget({ code: 'required_aspects_unknown', points: 5 }),
        anchorId: 'fix-anchor-ebay-specifics',
        onDismiss: () => {},
        onBackToReadiness: () => {}
      }));
      assert.ok(bannerHtml.includes('Load Required Item Specifics'));
      assert.ok(bannerHtml.includes('Back to Readiness'));

      const modalHtml = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: {
          id: 'item-ssr-readiness',
          sku: 'OP-260101-RD01',
          item_name: 'COJO Test Signed Jersey',
          status: 'Listed',
          authenticator: 'COJO',
          cert_verified: 1,
          current_list_price: 120,
          est_shipping_cost: 6.95
        },
        initialTab: 'readiness',
        highlightDeductionCodes: ['photos_under_4'],
        onClose: () => {},
        onUpdated: () => {}
      }));
      assert.ok(modalHtml.includes('Readiness'));

      const detailsLoadedEmptyHtml = renderToString(React.createElement(EditTabDetails, {
        form: { item_name: 'Test Item Cat 27286', status: 'Listed' },
        updateField: () => {},
        item: {
          id: 'item-cat-27286-loaded',
          attributes: JSON.stringify({
            category_id: '27286',
            ebay_aspects_required: []
          })
        }
      }));
      assert.ok(detailsLoadedEmptyHtml.includes('0 required (verified)'));
      assert.ok(detailsLoadedEmptyHtml.includes('text-emerald-300'));
      assert.equal(detailsLoadedEmptyHtml.includes('Required list not loaded'), false);
      assert.ok(detailsLoadedEmptyHtml.includes('Reload Required Specifics'));

      const detailsUnloadedHtml = renderToString(React.createElement(EditTabDetails, {
        form: { item_name: 'Test Item Cat 27286 Unloaded', status: 'Listed' },
        updateField: () => {},
        item: {
          id: 'item-cat-27286-unloaded',
          attributes: JSON.stringify({
            category_id: '27286'
          })
        }
      }));
      assert.ok(detailsUnloadedHtml.includes('Required list not loaded'));
      assert.ok(detailsUnloadedHtml.includes('text-amber-300'));
      assert.ok(detailsUnloadedHtml.includes('Load Required Specifics'));
    } finally {
      await vite.close();
    }
  });

  it('contains zero em dashes across created and modified files', () => {
    const files = [
      'functions/utils/authenticatorPolicy.js',
      'functions/utils/listingCompleteness.js',
      'functions/utils/attentionEngine.js',
      'src/utils/completenessFixMap.js',
      'src/utils/certLookup.js',
      'src/utils/listingReadiness.js',
      'src/utils/attentionHelpers.js',
      'src/components/dashboard/MarketAlertsPanel.jsx',
      'src/components/AttentionView.jsx',
      'src/components/InventoryHubView.jsx',
      'src/components/EditItemModal.jsx',
      'src/components/edit/EditTabNav.jsx',
      'src/components/edit/GuidedFixBanner.jsx',
      'src/components/edit/EditTabReadiness.jsx',
      'src/components/comps/CompletenessBreakdownCard.jsx',
      'src/components/edit/EditTabComps.jsx',
      'src/components/edit/EditTabDetails.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/forms/DynamicItemFields.jsx'
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `Em dash found in ${rel}`);
    }
  });
});
