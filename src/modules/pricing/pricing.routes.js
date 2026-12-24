// src/modules/pricing/pricing.routes.js
//
// Mounted at /api/admin/pricing (src/routes/apiRoutes.js). Every endpoint
// is admin-only, using the existing auth middleware (imported read-only).
const express = require('express');
const authenticate = require('@middlewares/authenticate');
const authorizeAdminOnly = require('@middlewares/authorizeAdminOnly');
const validateRequest = require('@middlewares/validateRequest');
const controller = require('./pricing.controller');
const {
  validateCalculate,
  validateSaveCalculation,
  validateSettings,
  validateLiveRate,
  validateCalculationId,
} = require('./pricing.validation');

const router = express.Router();

router.use(authenticate, authorizeAdminOnly);

router.get('/settings', controller.getSettings);
router.put('/settings', validateSettings, validateRequest, controller.saveSettings);
router.post('/settings/reset', controller.resetSettings);

router.post('/calculate', validateCalculate, validateRequest, controller.calculate);
router.post('/live-rate', validateLiveRate, validateRequest, controller.getLiveRates);

router.get('/calculations', controller.listCalculations);
router.post('/calculations', validateSaveCalculation, validateRequest, controller.saveCalculation);
router.get('/calculations/:id', validateCalculationId, validateRequest, controller.getCalculation);
router.delete('/calculations/:id', validateCalculationId, validateRequest, controller.deleteCalculation);

module.exports = router;
