// src/constants/speedPost.js
//
// Delivery charge = India Post Speed Post Parcel (Domestic) RETAIL tariff
// for the order's total packed weight and destination, plus GST — all
// folded into the single `deliveryCharge` number on the order.
//
// Source: indiapost.gov.in "Speed Post Parcel (Domestic)" retail table,
// effective 01.08.2026 (S.O. 4241 (E)). Update RATES below if India Post
// revises it.
//
// Zone rule (shipping from Pune, Maharashtra) — decided from the PINCODE
// only, never the free-text "state" the customer types (which could be
// mistyped, or set to Maharashtra to get a cheaper rate):
//   - LOCAL        pincode starts with 411 (Pune / PCMC city)
//   - WITHIN_STATE pincode starts with 40–44 (Maharashtra postal circle),
//                  except 403xxx, which is Goa
//   - OTHER_STATES everything else. India Post's separate "Zone / Metro"
//                  column is deliberately not used: its boundaries aren't
//                  published clearly, and the Other-States rate is the
//                  higher of the two, so we can never undercharge.
//
// Pure functions only — no DB, no env, no network.

const ORIGIN_LOCAL_PINCODE_PREFIX = '411';
const WITHIN_STATE_PREFIXES = ['40', '41', '42', '43', '44'];
const GOA_PREFIX = '403';
const GST_RATE = 0.18;
// Fallback for a product whose packed weight (Product.weightKg) hasn't been
// set yet: 50 g per unit. (Delhivery's own fallback in shipping.service.js
// is separate and unchanged.)
const DEFAULT_ITEM_WEIGHT_KG = 0.05;

const ZONES = Object.freeze({
  LOCAL: 'local',
  WITHIN_STATE: 'withinState',
  OTHER_STATES: 'otherStates',
});

// [upToGrams, local, withinState, otherStates] — retail, before GST.
const SLABS = [
  [500, 28, 76, 90],
  [1000, 48, 101, 143],
  [1500, 60, 130, 228],
  [2000, 87, 178, 319],
  [3000, 116, 243, 450],
  [4000, 145, 298, 560],
  [5000, 174, 361, 686],
];
// Each additional 1 kg (or part) above 5000 g.
const ADDITIONAL_PER_KG = { local: 35, withinState: 60, otherStates: 120 };
const ZONE_COLUMN = { local: 1, withinState: 2, otherStates: 3 };

/** Total packed weight in grams (product.weightKg × quantity, 50 g fallback). */
function computeWeightGrams(items = []) {
  let kg = 0;
  for (const item of items) {
    const unit = item?.product?.weightKg;
    const qty = Number(item?.quantity) || 0;
    kg += (typeof unit === 'number' && unit > 0 ? unit : DEFAULT_ITEM_WEIGHT_KG) * qty;
  }
  // Round the float sum to whole grams first so 0.1+0.2-style noise can't
  // push an exact slab boundary (e.g. 500 g) into the next slab.
  return Math.round(kg * 1000);
}

/** Which tariff column applies, from the pincode alone. Unknown/invalid → OTHER_STATES (safe). */
function resolveZone(address) {
  const pincode = String(address?.pincode ?? '').trim();
  if (!/^[1-9][0-9]{5}$/.test(pincode)) return ZONES.OTHER_STATES;
  if (pincode.startsWith(ORIGIN_LOCAL_PINCODE_PREFIX)) return ZONES.LOCAL;
  if (pincode.startsWith(GOA_PREFIX)) return ZONES.OTHER_STATES;
  if (WITHIN_STATE_PREFIXES.some((p) => pincode.startsWith(p))) return ZONES.WITHIN_STATE;
  return ZONES.OTHER_STATES;
}

/** Speed Post tariff before GST for a weight (grams) and zone. */
function tariffBeforeGst(grams, zone) {
  const col = ZONE_COLUMN[zone] ?? ZONE_COLUMN.otherStates;
  const g = Math.max(grams, 1);
  const slab = SLABS.find(([max]) => g <= max);
  if (slab) return slab[col];
  const last = SLABS[SLABS.length - 1];
  const extraKg = Math.ceil((g - last[0]) / 1000);
  return last[col] + extraKg * (ADDITIONAL_PER_KG[zone] ?? ADDITIONAL_PER_KG.otherStates);
}

/**
 * Delivery charge for an order, GST included, rounded UP to the rupee.
 * @param {{ items: Array<{quantity:number, product?:{weightKg?:number}}>, address?: {pincode?:string, state?:string} }} args
 * @returns {number}
 */
function calculateSpeedPostCharge({ items, address } = {}) {
  const grams = computeWeightGrams(items);
  if (grams <= 0) return 0;
  const zone = resolveZone(address);
  // Round to paise before ceil so float noise (e.g. 100 × 1.18 =
  // 118.00000000000001) can't add a spurious extra rupee.
  const withGst = Math.round(tariffBeforeGst(grams, zone) * (1 + GST_RATE) * 100) / 100;
  return Math.ceil(withGst);
}

module.exports = {
  ZONES,
  GST_RATE,
  computeWeightGrams,
  resolveZone,
  tariffBeforeGst,
  calculateSpeedPostCharge,
};
