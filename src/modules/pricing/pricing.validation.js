// src/modules/pricing/pricing.validation.js
const { body, param } = require('express-validator');
const { DEFAULT_PRICING_SETTINGS } = require('./pricing.defaults');

const nonNeg = (field, msg) => body(field).isFloat({ min: 0 }).withMessage(msg).toFloat();
const optionalNonNeg = (field, msg) =>
  body(field).optional({ values: 'null' }).isFloat({ min: 0 }).withMessage(msg).toFloat();

// Fields that are not plain non-negative numbers.
const PERCENT_FIELDS = new Set([
  'tax.productGstPct',
  'tax.courierGstPct',
  'tax.gatewayGstPct',
  'tax.gatewayFeePct',
  'delivery.prepaidSharePct',
  'returns.rtoRatePct',
  'returns.rtoDamagedPct',
  'returns.customerReturnRatePct',
  'returns.returnResellablePct',
  'returns.transitLossPct',
  'returns.stockLossPct',
]);

/**
 * Checks a settings object against the defaults' shape: every number must
 * be a finite non-negative number (percentages ≤ 100, RTO rate < 100),
 * plus the few non-numeric fields. Unknown keys are ignored (dropped by
 * mergeWithDefaults). Partial objects are fine — defaults fill the gaps.
 */
function validateSettingsObject(settings) {
  if (settings === undefined || settings === null) return true;
  if (typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings must be an object');

  const walk = (obj, defaults, path) => {
    if (obj === undefined || obj === null) return;
    if (typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${path} must be an object`);
    for (const key of Object.keys(defaults)) {
      const value = obj[key];
      const p = path ? `${path}.${key}` : key;
      const d = defaults[key];
      if (value === undefined || value === null) continue;
      if (p === 'tax.claimFeeGstCredit') {
        if (typeof value !== 'boolean') throw new Error(`${p} must be true or false`);
      } else if (p === 'returns.rtoMode') {
        if (!['formula', 'flat'].includes(value)) throw new Error(`${p} must be "formula" or "flat"`);
      } else if (p === 'rounding.ending') {
        if (![0, 9].includes(Number(value))) throw new Error(`${p} must be 9 or 0`);
      } else if (p === 'delivery.rateCard') {
        validateRateCard(value);
      } else if (p === 'fixed.lines') {
        validateFixedLines(value);
      } else if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
        walk(value, d, p);
      } else {
        const n = Number(value);
        if (typeof value === 'boolean' || !Number.isFinite(n) || n < 0) throw new Error(`${p} must be a non-negative number`);
        if (PERCENT_FIELDS.has(p) && n > 100) throw new Error(`${p} must be 0–100`);
        if (p === 'returns.rtoRatePct' && n >= 100) throw new Error(`${p} must be below 100`);
        if (p === 'fixed.expectedOrdersPerMonth' && n <= 0) throw new Error(`${p} must be above 0`);
        if (p === 'delivery.volumetricDivisor' && n <= 0) throw new Error(`${p} must be above 0`);
      }
    }
  };
  walk(settings, DEFAULT_PRICING_SETTINGS, '');
  return true;
}

function validateRateCard(card) {
  if (typeof card !== 'object' || Array.isArray(card)) throw new Error('delivery.rateCard must be an object');
  const { slabs, extra } = card;
  if (!Array.isArray(slabs) || slabs.length === 0 || slabs.length > 20) {
    throw new Error('delivery.rateCard.slabs needs 1–20 rows');
  }
  const seen = new Set();
  slabs.forEach((s, i) => {
    for (const f of ['maxGrams', 'prepaid', 'cod']) {
      const n = Number(s?.[f]);
      if (!Number.isFinite(n) || n < 0) throw new Error(`rate card row ${i + 1}: ${f} must be a non-negative number`);
    }
    if (Number(s.maxGrams) <= 0) throw new Error(`rate card row ${i + 1}: weight must be above 0`);
    if (seen.has(Number(s.maxGrams))) throw new Error('rate card weights must be different');
    seen.add(Number(s.maxGrams));
  });
  if (extra) {
    for (const f of ['stepGrams', 'prepaid', 'cod']) {
      const n = Number(extra[f]);
      if (!Number.isFinite(n) || n < 0) throw new Error(`rate card extra: ${f} must be a non-negative number`);
    }
    if (Number(extra.stepGrams) <= 0) throw new Error('rate card extra step must be above 0 g');
  }
}

function validateFixedLines(lines) {
  if (!Array.isArray(lines) || lines.length > 50) throw new Error('fixed.lines must be a list of up to 50 items');
  lines.forEach((l, i) => {
    if (typeof l?.name !== 'string' || l.name.length > 80) throw new Error(`fixed cost line ${i + 1}: name is required (max 80 chars)`);
    const n = Number(l.amount);
    if (!Number.isFinite(n) || n < 0) throw new Error(`fixed cost line ${i + 1}: amount must be a non-negative number`);
  });
}

const inputRules = [
  body('inputs').isObject().withMessage('inputs is required'),
  body('inputs.productName').optional().isString().isLength({ max: 200 }).withMessage('productName max 200 chars'),
  nonNeg('inputs.buyingPrice', 'Buying price must be 0 or more'),
  body('inputs.priceIncludesUnclaimableGst').optional().isBoolean().withMessage('must be true or false').toBoolean(),
  body('inputs.unitWeightGrams').isFloat({ gt: 0 }).withMessage('Weight per unit must be above 0 g').toFloat(),
  body('inputs.unitsPerPack').isInt({ min: 1, max: 100000 }).withMessage('Units per pack must be a whole number, 1 or more').toInt(),
  nonNeg('inputs.packingMaterialPerOrder', 'Packing material cost must be 0 or more'),
  optionalNonNeg('inputs.box.l', 'Box length must be 0 or more'),
  optionalNonNeg('inputs.box.b', 'Box breadth must be 0 or more'),
  optionalNonNeg('inputs.box.h', 'Box height must be 0 or more'),
  body('inputs.target.type').isIn(['profit', 'margin']).withMessage('target.type must be "profit" or "margin"'),
  body('inputs.target.value').isFloat().withMessage('Target must be a number').toFloat(),
  body('inputs.target').custom((t) => {
    if (t?.type === 'margin' && (Number(t.value) < 0 || Number(t.value) >= 100)) {
      throw new Error('Margin target must be between 0 and 99.99%');
    }
    return true;
  }),
  optionalNonNeg('inputs.testPrice', 'Test price must be 0 or more'),
  body('settings').optional({ values: 'null' }).custom(validateSettingsObject),
  body('liveRates').optional({ values: 'null' }).custom((r) => {
    for (const f of ['prepaid', 'cod']) {
      const n = Number(r?.[f]);
      if (!Number.isFinite(n) || n < 0) throw new Error(`liveRates.${f} must be a non-negative number`);
    }
    return true;
  }),
];

exports.validateCalculate = inputRules;
exports.validateSaveCalculation = inputRules;

exports.validateSettings = [
  body('settings').exists().withMessage('settings is required').bail().custom(validateSettingsObject),
];

exports.validateLiveRate = [
  body('destinationPincode').matches(/^[1-9][0-9]{5}$/).withMessage('Enter a valid 6-digit pincode'),
  body('weightGrams').isFloat({ gt: 0, max: 100000 }).withMessage('Weight must be above 0 g').toFloat(),
  body('codAmount').optional().isFloat({ min: 0 }).withMessage('COD amount must be 0 or more').toFloat(),
];

exports.validateCalculationId = [param('id').isUUID().withMessage('Invalid calculation id')];

exports.validateSettingsObject = validateSettingsObject;
