// src/modules/pricing/pricing.calculator.js
//
// Pure pricing maths for the admin Pricing calculator — no DB, no network,
// no clock. Everything is a function of (inputs, settings[, liveRates]),
// so it is fully unit-tested (tests/unit/pricing/pricing.calculator.test.js).
//
// Notation (matches the spec): P = pack selling price (GST-inclusive),
// g = product GST, Q = units per pack, D = delivery charge collected when
// P < free-delivery threshold, c = effective unit cost.

const MAX_SEARCH_PRICE = 1000000;
const SLAB_WARNING_GRAMS = 30;
const LOW_MARGIN_PCT = 15;

const pct = (v) => (Number(v) || 0) / 100;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round2 = (v) => Math.round(v * 100) / 100;

// ---------------------------------------------------------------------------
// Weight & courier slab
// ---------------------------------------------------------------------------

/** Slab boundaries (grams) for a rate card, generated up to at least `uptoGrams`. */
function slabBoundaries(rateCard, uptoGrams) {
  const slabs = [...rateCard.slabs].sort((a, b) => a.maxGrams - b.maxGrams);
  const bounds = slabs.map((s) => s.maxGrams);
  const step = num(rateCard.extra?.stepGrams) || 500;
  let last = bounds[bounds.length - 1] || 0;
  while (last < uptoGrams + step) {
    last += step;
    bounds.push(last);
  }
  return bounds;
}

/**
 * Courier rate (before GST) for a chargeable weight, from the rate card.
 * @returns {{ prepaid:number, cod:number, slabMaxGrams:number }}
 */
function rateForWeight(grams, rateCard) {
  const slabs = [...rateCard.slabs].sort((a, b) => a.maxGrams - b.maxGrams);
  for (const s of slabs) {
    if (grams <= s.maxGrams) {
      return { prepaid: num(s.prepaid), cod: num(s.cod), slabMaxGrams: s.maxGrams };
    }
  }
  const last = slabs[slabs.length - 1];
  const step = num(rateCard.extra?.stepGrams) || 500;
  const steps = Math.ceil((grams - last.maxGrams) / step);
  return {
    prepaid: num(last.prepaid) + steps * num(rateCard.extra?.prepaid),
    cod: num(last.cod) + steps * num(rateCard.extra?.cod),
    slabMaxGrams: last.maxGrams + steps * step,
  };
}

function computeWeight(inputs, settings) {
  const Q = num(inputs.unitsPerPack);
  const actualGrams = Q * num(inputs.unitWeightGrams) + num(settings.delivery.boxAllowanceGrams);
  const box = inputs.box || {};
  const l = num(box.l);
  const b = num(box.b);
  const h = num(box.h);
  const divisor = num(settings.delivery.volumetricDivisor) || 5000;
  const volumetricGrams = l > 0 && b > 0 && h > 0 ? ((l * b * h) / divisor) * 1000 : 0;
  const chargeableGrams = Math.max(actualGrams, volumetricGrams);
  return { actualGrams, volumetricGrams, chargeableGrams };
}

/** Slab warnings + "max units that fit" hints for the pack's weight. */
function slabInsights(weight, inputs, settings) {
  const { chargeableGrams } = weight;
  const rateCard = settings.delivery.rateCard;
  const bounds = slabBoundaries(rateCard, chargeableGrams);
  const unitW = num(inputs.unitWeightGrams);
  const allowance = num(settings.delivery.boxAllowanceGrams);
  const currentMax = bounds.find((b) => chargeableGrams <= b);
  const prevMax = [...bounds].reverse().find((b) => b < chargeableGrams) ?? 0;
  const warnings = [];

  const toNext = currentMax - chargeableGrams;
  if (toNext >= 0 && toNext <= SLAB_WARNING_GRAMS) {
    warnings.push({
      type: 'near_slab_limit',
      limitGrams: currentMax,
      message: `Pack is ${round2(toNext)} g under the ${currentMax} g slab limit — a little extra weight moves it to the next, dearer slab.`,
    });
  }
  const over = chargeableGrams - prevMax;
  if (prevMax > 0 && over > 0 && over <= SLAB_WARNING_GRAMS) {
    const unitsToDrop = unitW > 0 ? Math.ceil(over / unitW) : null;
    warnings.push({
      type: 'just_over_slab',
      limitGrams: prevMax,
      unitsToDrop,
      message: `Pack is only ${round2(over)} g over the ${prevMax} g slab limit${
        unitsToDrop ? ` — removing ${unitsToDrop} unit${unitsToDrop > 1 ? 's' : ''} drops it to the ${prevMax} g slab` : ''
      }.`,
    });
  }

  const firstSlab = [...rateCard.slabs].sort((a, b) => a.maxGrams - b.maxGrams)[0];
  const maxUnitsFor = (limit) => (unitW > 0 ? Math.max(0, Math.floor((limit - allowance) / unitW)) : null);
  const hints = [];
  if (firstSlab && unitW > 0) {
    hints.push(`${maxUnitsFor(firstSlab.maxGrams)} units is the most that fits in the ${firstSlab.maxGrams} g slab.`);
  }
  if (unitW > 0 && currentMax && (!firstSlab || currentMax !== firstSlab.maxGrams)) {
    hints.push(`${maxUnitsFor(currentMax)} units is the most that fits in the ${currentMax} g slab.`);
  }

  return { slabMaxGrams: currentMax, warnings, hints };
}

// ---------------------------------------------------------------------------
// Cost model
// ---------------------------------------------------------------------------

/**
 * Everything that does NOT depend on the price P, resolved once.
 * `liveRates` ({ prepaid, cod }, before GST) overrides the rate card.
 */
function resolveCosts(inputs, settings, liveRates = null) {
  const g = pct(settings.tax.productGstPct);
  const Q = num(inputs.unitsPerPack);
  const buying = num(inputs.buyingPrice);
  // Ticked (default): the buying price is my final cost. Unticked: it
  // includes GST I claim back, so the real cost is the price without GST.
  const includesUnclaimableGst = inputs.priceIncludesUnclaimableGst !== false;
  const baseUnitCost = includesUnclaimableGst ? buying : buying / (1 + g);
  const c = (baseUnitCost + num(settings.product.inboundFreightPerUnit)) * (1 + pct(settings.returns.stockLossPct));

  const weight = computeWeight(inputs, settings);
  const card = rateForWeight(weight.chargeableGrams, settings.delivery.rateCard);
  const useLive = liveRates && Number.isFinite(Number(liveRates.prepaid)) && Number.isFinite(Number(liveRates.cod));
  const rawPrepaid = useLive ? num(liveRates.prepaid) : card.prepaid;
  const rawCod = useLive ? num(liveRates.cod) : card.cod;

  const claim = Boolean(settings.tax.claimFeeGstCredit);
  const feeMult = claim ? 1 : 1 + pct(settings.tax.courierGstPct);
  const pgMult = claim ? 1 : 1 + pct(settings.tax.gatewayGstPct);

  const shipPrepaid = rawPrepaid * feeMult;
  const shipCod = rawCod * feeMult;
  const returnShip = num(settings.returns.returnShipPerRto) * feeMult;
  const courierExtras = num(settings.delivery.courierExtrasPerOrder) * feeMult;
  const pgPct = pct(settings.tax.gatewayFeePct) * pgMult;

  const packing = num(inputs.packingMaterialPerOrder);
  const labour = num(settings.operations.packingLabourPerOrder);
  const discount = num(settings.operations.discountPerOrder);
  const H = packing + labour + courierExtras + discount;

  const fixedTotal = (settings.fixed.lines || []).reduce((s, l) => s + num(l.amount), 0);
  const expectedOrders = num(settings.fixed.expectedOrdersPerMonth);
  const fixedPerOrder = expectedOrders > 0 ? fixedTotal / expectedOrders : 0;

  const productCost = Q * c;
  const rto = Math.min(pct(settings.returns.rtoRatePct), 0.99);
  const rtoCost =
    settings.returns.rtoMode === 'flat'
      ? num(settings.returns.rtoFlatPerCodOrder)
      : rto > 0
        ? (rto / (1 - rto)) * (shipCod + returnShip + packing + labour + pct(settings.returns.rtoDamagedPct) * productCost)
        : 0;
  const customerReturnCost =
    pct(settings.returns.customerReturnRatePct) *
    (shipPrepaid + returnShip + H + (1 - pct(settings.returns.returnResellablePct)) * productCost);
  const transitLossCost = pct(settings.returns.transitLossPct) * (productCost + H + shipPrepaid);

  return {
    g,
    Q,
    baseUnitCost,
    c,
    productCost,
    cogsEntered: Q * buying,
    weight,
    rateSource: useLive ? 'live' : 'rate_card',
    rawPrepaid,
    rawCod,
    shipPrepaid,
    shipCod,
    returnShip,
    courierExtras,
    pgPct,
    packing,
    labour,
    discount,
    H,
    fixedTotal,
    fixedPerOrder,
    rtoCost,
    customerReturnCost,
    transitLossCost,
    adCost: num(settings.operations.adCostPerOrder),
    smsCost: num(settings.operations.smsCostPerOrder),
    s: Math.min(Math.max(pct(settings.delivery.prepaidSharePct), 0), 1),
    threshold: num(settings.delivery.freeDeliveryThreshold),
    deliveryCharge: num(settings.delivery.deliveryCharge),
    codFee: num(settings.delivery.codFee),
    expectedOrders,
  };
}

/** Profit figures for one pack price P. */
function profitAt(P, k) {
  const D = P < k.threshold ? k.deliveryCharge : 0;
  const prepaidProfit = (P + D) / (1 + k.g) - k.productCost - k.H - k.shipPrepaid - k.pgPct * (P + D);
  const codProfit = (P + D + k.codFee) / (1 + k.g) - k.productCost - k.H - k.shipCod;
  const codAfterRto = codProfit - k.rtoCost;
  const blended =
    k.s * prepaidProfit +
    (1 - k.s) * codAfterRto -
    k.customerReturnCost -
    k.transitLossCost -
    k.adCost -
    k.smsCost -
    k.fixedPerOrder;
  return { P, D, prepaidProfit, codProfit, codAfterRto, blended };
}

/**
 * Where the money goes for one order at price P. Lines (incl. the negative
 * "delivery + COD fee collected" income line) plus profit add up to P.
 */
function breakdownAt(P, k) {
  const { D, blended } = profitAt(P, k);
  const revenue = P + D + (1 - k.s) * k.codFee; // incl. GST, blended
  const lines = [
    { key: 'productCost', label: 'Product cost', amount: k.productCost },
    { key: 'gst', label: 'GST', amount: revenue - revenue / (1 + k.g) },
    { key: 'shipping', label: 'Shipping', amount: k.s * k.shipPrepaid + (1 - k.s) * k.shipCod },
    { key: 'codRto', label: 'COD returns (RTO)', amount: (1 - k.s) * k.rtoCost },
    { key: 'customerReturns', label: 'Customer returns', amount: k.customerReturnCost },
    { key: 'transitLoss', label: 'Transit loss', amount: k.transitLossCost },
    { key: 'gatewayFee', label: 'Payment gateway fee', amount: k.s * k.pgPct * (P + D) },
    { key: 'packingMaterial', label: 'Packing material', amount: k.packing },
    { key: 'labour', label: 'Packing labour', amount: k.labour },
    { key: 'courierExtras', label: 'Courier extras', amount: k.courierExtras },
    { key: 'ads', label: 'Ads', amount: k.adCost },
    { key: 'sms', label: 'SMS / WhatsApp', amount: k.smsCost },
    { key: 'fixedShare', label: 'Fixed cost share', amount: k.fixedPerOrder },
    { key: 'discount', label: 'Discount', amount: k.discount },
    { key: 'feesCollected', label: 'Delivery + COD fee collected', amount: -(D + (1 - k.s) * k.codFee) },
    { key: 'profit', label: 'Profit', amount: blended },
  ];
  return lines.map((l) => ({ ...l, pctOfPrice: P > 0 ? (l.amount / P) * 100 : 0 }));
}

// ---------------------------------------------------------------------------
// Price search
// ---------------------------------------------------------------------------

/** Smallest price ≥ x that ends in `ending` (9 or 0). */
function roundUpToEnding(x, ending) {
  const e = ending === 0 ? 0 : 9;
  let n = Math.ceil(x - 1e-9);
  const diff = (((e - n) % 10) + 10) % 10;
  n += diff;
  return n;
}

/** Binary search for the lowest P in [lo, hi] with ok(P), assuming ok is monotonic there. */
function bisect(ok, lo, hi) {
  if (!ok(hi)) return null;
  if (ok(lo)) return lo;
  for (let i = 0; i < 100 && hi - lo > 1e-6; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * Lowest price meeting `ok`, then rounded up with `roundFn`/`stepFn`.
 * Profit drops at the free-delivery threshold (the ₹D income stops), so
 * the search runs separately below and above it — each side is monotonic.
 */
function findLowestPrice(ok, k, roundFn, step) {
  const below = k.threshold > 0 ? bisect(ok, 0, Math.max(0, k.threshold - 1e-6)) : null;
  const raw = below ?? bisect(ok, Math.max(0, k.threshold), MAX_SEARCH_PRICE);
  if (raw === null) return null;
  let price = roundFn(raw);
  // Rounding can push a price across the threshold (e.g. 495 -> 499) where
  // it no longer qualifies; walk up in rounding steps until it does.
  for (let i = 0; i < 100000 && !ok(price); i++) price += step;
  return ok(price) ? price : null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function metricsAt(P, k) {
  const p = profitAt(P, k);
  return {
    packPrice: round2(P),
    perPiecePrice: k.Q > 0 ? round2(P / k.Q) : null,
    deliveryChargeCollected: p.D,
    prepaidProfit: round2(p.prepaidProfit),
    codProfit: round2(p.codProfit),
    codProfitAfterRto: round2(p.codAfterRto),
    blendedProfit: round2(p.blended),
    marginPct: P > 0 ? round2((p.blended / P) * 100) : null,
    cogsMultiple: k.cogsEntered > 0 ? round2(P / k.cogsEntered) : null,
    cogsMultipleExGst: k.cogsEntered > 0 ? round2(P / (1 + k.g) / k.cogsEntered) : null,
    maxAdSpendPerOrder: round2(k.adCost + p.blended),
    monthlyProfit: round2(p.blended * k.expectedOrders),
  };
}

function warningsAt(P, k, breakEvenPrice) {
  const p = profitAt(P, k);
  const out = [];
  if (p.blended < 0 || (breakEvenPrice !== null && P < breakEvenPrice)) {
    out.push({ type: 'below_break_even', message: 'Price is below break-even — every order loses money on average.' });
  }
  if (p.codAfterRto < 0) {
    out.push({ type: 'cod_loses_money', message: 'COD orders lose money at this price (after RTO).' });
  }
  if (P > 0 && (p.blended / P) * 100 < LOW_MARGIN_PCT) {
    out.push({ type: 'low_margin', message: `Margin is under ${LOW_MARGIN_PCT}%.` });
  }
  return out;
}

/**
 * Main entry point.
 * @param {object} inputs   product inputs (see pricing.validation.js)
 * @param {object} settings full settings (defaults merged)
 * @param {{prepaid:number,cod:number}|null} liveRates optional live courier rates (before GST)
 */
function calculatePricing(inputs, settings, liveRates = null) {
  const k = resolveCosts(inputs, settings, liveRates);
  const ending = Number(settings.rounding?.ending) === 0 ? 0 : 9;
  const roundEnding = (x) => roundUpToEnding(x, ending);
  const roundRupee = (x) => Math.ceil(x - 1e-9);

  const target = inputs.target || { type: 'profit', value: 0 };
  const targetValue = num(target.value);
  const meetsTarget =
    target.type === 'margin'
      ? (P) => P > 0 && profitAt(P, k).blended >= pct(targetValue) * P - 1e-9
      : (P) => profitAt(P, k).blended >= targetValue - 1e-9;

  const recommended = findLowestPrice(meetsTarget, k, roundEnding, 10);
  const breakEven = findLowestPrice((P) => profitAt(P, k).blended >= -1e-9, k, roundRupee, 1);
  const codSafe = findLowestPrice((P) => profitAt(P, k).codAfterRto >= -1e-9, k, roundRupee, 1);

  const slab = slabInsights(k.weight, inputs, settings);
  const atPrice = (P) => ({
    ...metricsAt(P, k),
    breakdown: breakdownAt(P, k).map((l) => ({ ...l, amount: round2(l.amount), pctOfPrice: round2(l.pctOfPrice) })),
    warnings: warningsAt(P, k, breakEven),
  });

  let comparison = [];
  if (recommended !== null && k.Q > 0) {
    const perPiece = recommended / k.Q;
    for (let d = -3; d <= 3; d++) {
      const piece = perPiece + d;
      if (piece <= 0) continue;
      const pack = round2(piece * k.Q);
      const m = metricsAt(pack, k);
      comparison.push({
        perPiecePrice: round2(piece),
        packPrice: pack,
        prepaidProfit: m.prepaidProfit,
        codProfitAfterRto: m.codProfitAfterRto,
        blendedProfit: m.blendedProfit,
        monthlyProfit: m.monthlyProfit,
        isRecommended: d === 0,
      });
    }
  }

  const testPrice = num(inputs.testPrice);
  return {
    recommendedPrice: recommended,
    recommendedPerPiece: recommended !== null && k.Q > 0 ? round2(recommended / k.Q) : null,
    breakEvenPrice: breakEven,
    codSafePrice: codSafe,
    targetReachable: recommended !== null,
    atRecommended: recommended !== null ? atPrice(recommended) : null,
    atTestPrice: testPrice > 0 ? atPrice(testPrice) : null,
    weight: {
      actualGrams: round2(k.weight.actualGrams),
      volumetricGrams: round2(k.weight.volumetricGrams),
      chargeableGrams: round2(k.weight.chargeableGrams),
      slabMaxGrams: slab.slabMaxGrams,
      warnings: slab.warnings,
      hints: slab.hints,
    },
    costs: {
      effectiveUnitCost: round2(k.c),
      rateSource: k.rateSource,
      shippingPrepaid: round2(k.shipPrepaid),
      shippingCod: round2(k.shipCod),
      rtoCostPerCodOrder: round2(k.rtoCost),
      fixedMonthlyTotal: round2(k.fixedTotal),
      fixedPerOrder: round2(k.fixedPerOrder),
    },
    comparison,
  };
}

module.exports = {
  calculatePricing,
  // exported for unit tests
  resolveCosts,
  profitAt,
  breakdownAt,
  rateForWeight,
  roundUpToEnding,
  slabInsights,
  computeWeight,
};
