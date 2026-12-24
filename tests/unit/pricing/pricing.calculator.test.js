// tests/unit/pricing/pricing.calculator.test.js
//
// Pure-function tests for the admin Pricing calculator
// (src/modules/pricing/pricing.calculator.js). No DB, no network.

const {
  calculatePricing,
  resolveCosts,
  profitAt,
  breakdownAt,
  rateForWeight,
  roundUpToEnding,
} = require('@modules/pricing/pricing.calculator');
const { DEFAULT_PRICING_SETTINGS, mergeWithDefaults } = require('@modules/pricing/pricing.defaults');

const defaults = () => mergeWithDefaults({});

// Case A "base model": GST-on-fees OFF but courier/gateway GST 0%, and all
// the extra loss/overhead lines switched off, RTO = flat ₹35.
const baseSettings = () => {
  const s = defaults();
  s.tax.claimFeeGstCredit = false;
  s.tax.courierGstPct = 0;
  s.tax.gatewayGstPct = 0;
  s.product.inboundFreightPerUnit = 0;
  s.returns.stockLossPct = 0;
  s.returns.rtoDamagedPct = 0;
  s.returns.customerReturnRatePct = 0;
  s.returns.transitLossPct = 0;
  s.returns.rtoMode = 'flat';
  s.returns.rtoFlatPerCodOrder = 35;
  s.delivery.courierExtrasPerOrder = 0;
  s.operations.packingLabourPerOrder = 0;
  s.operations.discountPerOrder = 0;
  s.operations.adCostPerOrder = 0;
  s.operations.smsCostPerOrder = 0;
  s.fixed.lines = [];
  return s;
};

const capsule = (units, packing, extra = {}) => ({
  productName: 'Capsule light',
  buyingPrice: 4.6,
  priceIncludesUnclaimableGst: true,
  unitWeightGrams: 5.9,
  unitsPerPack: units,
  packingMaterialPerOrder: packing,
  target: { type: 'profit', value: 50 },
  ...extra,
});

describe('A) base model — capsule light packs', () => {
  it.each([
    // units, packing, price, prepaid ≈, COD after RTO ≈
    [20, 8, 180, 39, 7],
    [60, 10, 540, 111, 85],
    [120, 14, 1080, 248, 228],
  ])('%i pcs at ₹%i: prepaid ≈ ₹%i, COD after RTO ≈ ₹%i', (units, packing, price, prepaid, cod) => {
    const k = resolveCosts(capsule(units, packing), baseSettings());
    const p = profitAt(price, k);
    expect(Math.abs(p.prepaidProfit - prepaid)).toBeLessThan(1);
    expect(Math.abs(p.codAfterRto - cod)).toBeLessThan(1);
  });

  it('20 pcs at ₹180 collects the ₹49 delivery charge; 60 pcs at ₹540 does not', () => {
    expect(profitAt(180, resolveCosts(capsule(20, 8), baseSettings())).D).toBe(49);
    expect(profitAt(540, resolveCosts(capsule(60, 10), baseSettings())).D).toBe(0);
  });

  it('120 pcs (738 g) is priced on the 1 kg slab', () => {
    const k = resolveCosts(capsule(120, 14), baseSettings());
    expect(k.weight.chargeableGrams).toBeCloseTo(738, 6);
    expect(k.rawPrepaid).toBe(80);
    expect(k.rawCod).toBe(120);
  });
});

describe('B) all defaults, 60 pcs at ₹540', () => {
  const inputs = capsule(60, 10);

  it('blended profit is lower than the base model', () => {
    const base = profitAt(540, resolveCosts(inputs, baseSettings())).blended;
    const full = profitAt(540, resolveCosts(inputs, defaults())).blended;
    expect(full).toBeLessThan(base);
  });

  it('cost breakdown lines plus profit add up exactly to the price', () => {
    const k = resolveCosts(inputs, defaults());
    const lines = breakdownAt(540, k);
    const total = lines.reduce((s, l) => s + l.amount, 0);
    expect(total).toBeCloseTo(540, 9);
    // and the profit line is the independently computed blended profit
    expect(lines.find((l) => l.key === 'profit').amount).toBeCloseTo(profitAt(540, k).blended, 9);
  });

  it('also adds up below the free-delivery threshold (delivery income line)', () => {
    const k = resolveCosts(capsule(20, 8), defaults());
    const total = breakdownAt(180, k).reduce((s, l) => s + l.amount, 0);
    expect(total).toBeCloseTo(180, 9);
  });

  it('the rounded breakdown in the API result also sums to the price (within rounding)', () => {
    const r = calculatePricing({ ...inputs, testPrice: 540 }, defaults());
    const total = r.atTestPrice.breakdown.reduce((s, l) => s + l.amount, 0);
    expect(Math.abs(total - 540)).toBeLessThan(0.1);
  });
});

describe('C) slab edge', () => {
  it('80 pcs × 5.9 g + 30 g (502 g) warns it is right at the 500 g limit', () => {
    const r = calculatePricing(capsule(80, 10), defaults());
    expect(r.weight.chargeableGrams).toBeCloseTo(502, 6);
    const w = r.weight.warnings.find((x) => x.limitGrams === 500);
    expect(w).toBeDefined();
    expect(w.type).toBe('just_over_slab');
    expect(w.unitsToDrop).toBe(1);
    expect(w.message).toMatch(/500 g/);
  });

  it('warns when within 30 g under the limit (78 pcs = 490.2 g)', () => {
    const r = calculatePricing(capsule(78, 10), defaults());
    const w = r.weight.warnings.find((x) => x.type === 'near_slab_limit');
    expect(w).toBeDefined();
    expect(w.limitGrams).toBe(500);
  });

  it('no slab warning comfortably inside a slab (60 pcs = 384 g)', () => {
    expect(calculatePricing(capsule(60, 10), defaults()).weight.warnings).toEqual([]);
  });

  it('hints the most units that fit in the 500 g slab', () => {
    const r = calculatePricing(capsule(60, 10), defaults());
    expect(r.weight.hints[0]).toBe('79 units is the most that fits in the 500 g slab.');
  });

  it('uses volumetric weight when the box is bigger than the contents', () => {
    const r = calculatePricing(capsule(20, 8, { box: { l: 30, b: 20, h: 10 } }), defaults());
    expect(r.weight.volumetricGrams).toBeCloseTo(1200, 6); // 6000 cm³ / 5000 = 1.2 kg
    expect(r.weight.chargeableGrams).toBeCloseTo(1200, 6);
  });
});

describe('D) recommended price search', () => {
  const cases = [
    ['profit ₹50, 20 pcs', capsule(20, 8, { target: { type: 'profit', value: 50 } })],
    ['profit ₹20, 60 pcs', capsule(60, 10, { target: { type: 'profit', value: 20 } })],
    ['profit ₹150, 120 pcs', capsule(120, 14, { target: { type: 'profit', value: 150 } })],
    ['margin 25%, 60 pcs', capsule(60, 10, { target: { type: 'margin', value: 25 } })],
    ['margin 10%, 20 pcs', capsule(20, 8, { target: { type: 'margin', value: 10 } })],
  ];

  const meets = (inputs, k, P) =>
    inputs.target.type === 'margin'
      ? profitAt(P, k).blended >= (inputs.target.value / 100) * P - 1e-9
      : profitAt(P, k).blended >= inputs.target.value - 1e-9;

  it.each(cases)('%s: meets the target, one rounding step lower does not', (_label, inputs) => {
    for (const ending of [9, 0]) {
      const s = defaults();
      s.rounding.ending = ending;
      const r = calculatePricing(inputs, s);
      const k = resolveCosts(inputs, s);
      expect(r.recommendedPrice).not.toBeNull();
      expect(r.recommendedPrice % 10).toBe(ending);
      expect(meets(inputs, k, r.recommendedPrice)).toBe(true);
      expect(meets(inputs, k, r.recommendedPrice - 10)).toBe(false);
    }
  });

  it('handles the profit drop at the free-delivery threshold (does not land on ₹499 when it fails)', () => {
    // Pick a target that is met just below ₹499 (with ₹49 delivery income)
    // but not at ₹499 itself, so naive rounding up to 499 would be wrong.
    const inputs = capsule(60, 10);
    const s = defaults();
    const k = resolveCosts(inputs, s);
    const at489 = profitAt(489, k).blended;
    const at499 = profitAt(499, k).blended;
    expect(at499).toBeLessThan(at489); // the drop exists
    const target = (at489 + at499) / 2 + 0.01;
    const r = calculatePricing({ ...inputs, target: { type: 'profit', value: target } }, s);
    expect(meets({ target: { type: 'profit', value: target } }, k, r.recommendedPrice)).toBe(true);
    expect(meets({ target: { type: 'profit', value: target } }, k, r.recommendedPrice - 10)).toBe(false);
  });

  it('break-even and COD-safe prices are the lowest whole-rupee prices that qualify', () => {
    const inputs = capsule(60, 10);
    const s = defaults();
    const k = resolveCosts(inputs, s);
    const r = calculatePricing(inputs, s);
    expect(profitAt(r.breakEvenPrice, k).blended).toBeGreaterThanOrEqual(-1e-9);
    expect(profitAt(r.breakEvenPrice - 1, k).blended).toBeLessThan(0);
    expect(profitAt(r.codSafePrice, k).codAfterRto).toBeGreaterThanOrEqual(-1e-9);
    expect(profitAt(r.codSafePrice - 1, k).codAfterRto).toBeLessThan(0);
  });

  it('returns null (not reachable) for an impossible margin', () => {
    const r = calculatePricing(capsule(60, 10, { target: { type: 'margin', value: 95 } }), defaults());
    expect(r.recommendedPrice).toBeNull();
    expect(r.targetReachable).toBe(false);
  });
});

describe('outputs', () => {
  it('comparison table spans recommended per-piece −₹3..+₹3 in ₹1 steps', () => {
    const r = calculatePricing(capsule(60, 10), defaults());
    expect(r.comparison).toHaveLength(7);
    const mid = r.comparison.find((row) => row.isRecommended);
    expect(mid.packPrice).toBeCloseTo(r.recommendedPrice, 2);
    expect(r.comparison[1].perPiecePrice - r.comparison[0].perPiecePrice).toBeCloseTo(1, 6);
  });

  it('flags red warnings at a too-low test price', () => {
    const r = calculatePricing(capsule(20, 8, { testPrice: 100 }), defaults());
    const types = r.atTestPrice.warnings.map((w) => w.type);
    expect(types).toEqual(expect.arrayContaining(['below_break_even', 'cod_loses_money', 'low_margin']));
  });

  it('live courier rates override the rate card', () => {
    const k = resolveCosts(capsule(20, 8), defaults(), { prepaid: 40, cod: 70 });
    expect(k.rateSource).toBe('live');
    expect(k.rawPrepaid).toBe(40);
  });

  it('GST input credit ON removes the GST on courier and gateway fees', () => {
    const off = resolveCosts(capsule(20, 8), defaults());
    const s = defaults();
    s.tax.claimFeeGstCredit = true;
    const on = resolveCosts(capsule(20, 8), s);
    expect(off.shipPrepaid).toBeCloseTo(on.shipPrepaid * 1.18, 9);
    expect(off.pgPct).toBeCloseTo(on.pgPct * 1.18, 9);
  });

  it('unticking "price includes GST I can’t claim back" removes product GST from cost', () => {
    const s = defaults();
    s.product.inboundFreightPerUnit = 0;
    s.returns.stockLossPct = 0;
    const k = resolveCosts(capsule(1, 0, { buyingPrice: 118, priceIncludesUnclaimableGst: false }), s);
    expect(k.c).toBeCloseTo(100, 9);
  });
});

describe('helpers', () => {
  it('rate card slabs and extra 500 g steps', () => {
    const card = DEFAULT_PRICING_SETTINGS.delivery.rateCard;
    expect(rateForWeight(500, card)).toMatchObject({ prepaid: 50, cod: 85.9 });
    expect(rateForWeight(501, card)).toMatchObject({ prepaid: 80, cod: 120 });
    expect(rateForWeight(1200, card)).toMatchObject({ prepaid: 110, cod: 155, slabMaxGrams: 1500 });
    expect(rateForWeight(2001, card)).toMatchObject({ prepaid: 170, cod: 225, slabMaxGrams: 2500 });
  });

  it('rounds up to a price ending in 9 or 0', () => {
    expect(roundUpToEnding(531.2, 9)).toBe(539);
    expect(roundUpToEnding(539, 9)).toBe(539);
    expect(roundUpToEnding(539.01, 9)).toBe(549);
    expect(roundUpToEnding(531.2, 0)).toBe(540);
    expect(roundUpToEnding(540, 0)).toBe(540);
  });

  it('merges saved settings over defaults without losing new fields', () => {
    const merged = mergeWithDefaults({ tax: { productGstPct: 12 } });
    expect(merged.tax.productGstPct).toBe(12);
    expect(merged.tax.gatewayFeePct).toBe(2);
    expect(merged.fixed.lines).toHaveLength(9);
  });
});
