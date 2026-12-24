// src/modules/pricing/pricing.defaults.js
//
// Default settings for the admin Pricing calculator. These are the
// calculator's OWN numbers — a planning copy, stored in the separate
// `pricing_settings` collection. Changing them never changes what the
// storefront charges (that stays in src/config/env.js / src/constants/pricing.js).

const DEFAULT_PRICING_SETTINGS = Object.freeze({
  tax: {
    productGstPct: 18,
    courierGstPct: 18,
    gatewayGstPct: 18,
    // OFF = GST on courier/gateway fees is a real cost (added on top).
    claimFeeGstCredit: false,
    gatewayFeePct: 2,
  },
  delivery: {
    freeDeliveryThreshold: 499,
    deliveryCharge: 49,
    codFee: 40,
    prepaidSharePct: 40,
    // My cost to the courier, before GST. Slabs are "up to maxGrams";
    // above the last slab, each extra `extra.stepGrams` adds `extra.*`.
    rateCard: {
      slabs: [
        { maxGrams: 500, prepaid: 50, cod: 85.9 },
        { maxGrams: 1000, prepaid: 80, cod: 120 },
      ],
      extra: { stepGrams: 500, prepaid: 30, cod: 35 },
    },
    volumetricDivisor: 5000,
    boxAllowanceGrams: 30,
    courierExtrasPerOrder: 5,
  },
  returns: {
    rtoRatePct: 20,
    returnShipPerRto: 50,
    rtoMode: 'formula', // 'formula' | 'flat'
    rtoFlatPerCodOrder: 35,
    rtoDamagedPct: 10,
    customerReturnRatePct: 3,
    returnResellablePct: 50,
    transitLossPct: 1,
    stockLossPct: 2,
  },
  product: {
    inboundFreightPerUnit: 0.1,
  },
  operations: {
    packingLabourPerOrder: 5,
    discountPerOrder: 0,
    adCostPerOrder: 45,
    smsCostPerOrder: 2,
  },
  fixed: {
    lines: [
      { name: 'DigitalOcean', amount: 1200 },
      { name: 'MongoDB Atlas', amount: 700 },
      { name: 'Upstash', amount: 1000 },
      { name: 'Domain', amount: 75 },
      { name: 'Jio DLT', amount: 500 },
      { name: 'MSG91 plan', amount: 0 },
      { name: 'Phone/internet', amount: 0 },
      { name: 'Accounting/GST filing', amount: 0 },
      { name: 'Other', amount: 0 },
    ],
    expectedOrdersPerMonth: 150,
  },
  rounding: {
    ending: 9, // 9 | 0
  },
});

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Deep-merges saved settings over the defaults, so a setting added later
 * still has a value for documents saved before it existed. Arrays (slabs,
 * fixed lines) are taken whole from the saved copy when present.
 */
function mergeWithDefaults(saved, defaults = DEFAULT_PRICING_SETTINGS) {
  if (!isPlainObject(saved)) return JSON.parse(JSON.stringify(defaults));
  const out = {};
  for (const key of Object.keys(defaults)) {
    const d = defaults[key];
    const s = saved[key];
    if (isPlainObject(d)) out[key] = mergeWithDefaults(s, d);
    else if (Array.isArray(d)) out[key] = Array.isArray(s) ? JSON.parse(JSON.stringify(s)) : JSON.parse(JSON.stringify(d));
    else out[key] = s === undefined || s === null ? d : s;
  }
  return out;
}

module.exports = { DEFAULT_PRICING_SETTINGS, mergeWithDefaults };
