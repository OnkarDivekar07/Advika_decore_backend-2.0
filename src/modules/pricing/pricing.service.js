// src/modules/pricing/pricing.service.js
//
// Glue for the admin Pricing calculator: loads/saves settings, runs the
// pure calculator, and (optionally) asks Delhivery for a live, read-only
// rate quote. Imports existing code read-only only — nothing here writes
// to any existing collection or changes storefront behaviour.
const CustomError = require('@utils/customError');
const delhiveryClient = require('../../services/external/DelhiveryClient');
const repository = require('./pricing.repository');
const { calculatePricing } = require('./pricing.calculator');
const { DEFAULT_PRICING_SETTINGS, mergeWithDefaults } = require('./pricing.defaults');

exports.getSettings = async () => {
  const doc = await repository.getSettingsDoc();
  return {
    settings: mergeWithDefaults(doc?.settings),
    updatedAt: doc?.updatedAt ?? null,
    isDefault: !doc,
  };
};

exports.saveSettings = async (settings, adminId) => {
  const merged = mergeWithDefaults(settings);
  const { updatedAt } = await repository.saveSettingsDoc(merged, adminId);
  return { settings: merged, updatedAt, isDefault: false };
};

exports.resetSettings = async (adminId) => exports.saveSettings(DEFAULT_PRICING_SETTINGS, adminId);

/**
 * Runs the calculator. `settingsOverride` (e.g. unsaved edits on the
 * Settings tab) wins over the saved settings when given.
 */
exports.calculate = async ({ inputs, settings: settingsOverride, liveRates }) => {
  const settings = settingsOverride
    ? mergeWithDefaults(settingsOverride)
    : (await exports.getSettings()).settings;
  return { settings, results: calculatePricing(inputs, settings, liveRates || null) };
};

function quoteFreightBeforeGst(response) {
  const quote = Array.isArray(response) ? response[0] : response;
  if (typeof quote?.total_amount !== 'number') return null;
  const tax = Object.values(quote.tax_data || {}).reduce((sum, v) => sum + (Number(v) || 0), 0);
  return Math.round((quote.total_amount - tax) * 100) / 100;
}

/**
 * Live Delhivery quote (read-only, nothing is booked) for prepaid and COD,
 * returned BEFORE GST so it slots into the same model as the rate card.
 */
exports.getLiveRates = async ({ destinationPincode, weightGrams, codAmount }) => {
  const originPincode = process.env.DELHIVERY_PICKUP_PINCODE;
  if (!originPincode) {
    throw new CustomError('Warehouse pincode is not configured (DELHIVERY_PICKUP_PINCODE).', 500);
  }
  const ask = (paymentMode) =>
    delhiveryClient.getShippingCharges({
      originPincode,
      destinationPincode,
      weightGrams,
      paymentMode,
      codAmount,
    });

  let prepaidRes;
  let codRes;
  try {
    [prepaidRes, codRes] = await Promise.all([ask('PREPAID'), ask('COD')]);
  } catch (error) {
    throw new CustomError(
      'Could not get a live rate from Delhivery — the rate card is still used.',
      error?.statusCode >= 500 || error?.isTimeout ? 503 : 502
    );
  }
  const prepaid = quoteFreightBeforeGst(prepaidRes);
  const cod = quoteFreightBeforeGst(codRes);
  if (prepaid === null || cod === null) {
    throw new CustomError('Delhivery did not return a rate — the rate card is still used.', 502);
  }
  return { prepaid, cod, weightGrams, destinationPincode, source: 'delhivery' };
};

exports.saveCalculation = async ({ inputs, settings: settingsOverride, liveRates }, adminId) => {
  const { settings, results } = await exports.calculate({ inputs, settings: settingsOverride, liveRates });
  const saved = await repository.insertCalculation({
    productName: inputs.productName,
    inputs,
    settings,
    results,
    liveRates: liveRates || null,
    adminId,
  });
  return { ...saved, results };
};

exports.listCalculations = () => repository.listCalculations(50);

exports.getCalculation = async (id) => {
  const calc = await repository.getCalculation(id);
  if (!calc) throw new CustomError('Calculation not found', 404);
  return calc;
};

exports.deleteCalculation = async (id) => {
  const deleted = await repository.deleteCalculation(id);
  if (!deleted) throw new CustomError('Calculation not found', 404);
  return { id };
};
