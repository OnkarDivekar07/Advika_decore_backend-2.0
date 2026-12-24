// src/modules/pricing/pricing.controller.js
const pricingService = require('./pricing.service');

const handle = (fn, message) => async (req, res, next) => {
  try {
    const data = await fn(req);
    res.sendResponse({ message, data });
  } catch (err) {
    next(err);
  }
};

const adminId = (req) => req.user?.userId ?? null;

exports.getSettings = handle(() => pricingService.getSettings(), 'Pricing settings fetched');

exports.saveSettings = handle(
  (req) => pricingService.saveSettings(req.body.settings, adminId(req)),
  'Pricing settings saved'
);

exports.resetSettings = handle((req) => pricingService.resetSettings(adminId(req)), 'Pricing settings reset to defaults');

exports.calculate = handle(
  (req) =>
    pricingService.calculate({
      inputs: req.body.inputs,
      settings: req.body.settings,
      liveRates: req.body.liveRates,
    }),
  'Pricing calculated'
);

exports.getLiveRates = handle(
  (req) =>
    pricingService.getLiveRates({
      destinationPincode: req.body.destinationPincode,
      weightGrams: req.body.weightGrams,
      codAmount: req.body.codAmount ?? 0,
    }),
  'Live Delhivery rate fetched'
);

exports.saveCalculation = handle(
  (req) =>
    pricingService.saveCalculation(
      { inputs: req.body.inputs, settings: req.body.settings, liveRates: req.body.liveRates },
      adminId(req)
    ),
  'Calculation saved'
);

exports.listCalculations = handle(() => pricingService.listCalculations(), 'Calculations fetched');

exports.getCalculation = handle((req) => pricingService.getCalculation(req.params.id), 'Calculation fetched');

exports.deleteCalculation = handle((req) => pricingService.deleteCalculation(req.params.id), 'Calculation deleted');
