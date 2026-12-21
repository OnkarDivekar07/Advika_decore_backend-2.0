const express = require('express');
const router = express.Router();

const {
  getDeliveryConfig,
  checkServiceability,
  createShipment,
  trackShipment,
  cancelShipment,
  delhiveryWebhook,
  schedulePickup,
  getShipmentLabel,
  estimateShipmentCharge,
} = require('./shipping.controller');

const authenticate = require('@middlewares/authenticate');
const authorizeAdminOnly = require('@middlewares/authorizeAdminOnly');
const validateRequest = require('@middlewares/validateRequest');
const {
  validateServiceabilityCheck,
  validateOrderIdParam,
  validateCancelShipment,
  validateSchedulePickup,
} = require('./shipping.validation');

/**
 * @route   POST /api/shipping/webhook
 * @desc    Delhivery shipment status webhook — source of truth for delivery status
 * @access  Public (Delhivery calls this directly; authenticated by HMAC
 *          signature inside the controller, not by a user JWT, so it must
 *          be registered before the `authenticate` middleware below)
 */
router.post('/webhook', delhiveryWebhook);

/**
 * @route   GET /api/shipping/delivery-config
 * @desc    Backend-configured delivery pricing rule (free-delivery
 *          threshold + flat delivery charge below it) — lets the frontend
 *          show an accurate estimate before a cart/draft order exists to
 *          ask, without hardcoding its own copy of these numbers.
 * @access  Public
 */
router.get('/delivery-config', getDeliveryConfig);

/**
 * @route   POST /api/shipping/serviceability
 * @desc    Check pincode serviceability + delivery estimate
 * @access  Public (shown on product/checkout pages before login)
 */
router.post(
  '/serviceability',
  validateServiceabilityCheck,
  validateRequest,
  checkServiceability
);

// Protect all remaining shipping routes
router.use(authenticate);

/**
 * @route   POST /api/shipping/:orderId/create
 * @desc    Manually trigger shipment creation for a confirmed order
 * @access  Admin
 */
router.post(
  '/:orderId/create',
  authorizeAdminOnly,
  validateOrderIdParam,
  validateRequest,
  createShipment
);

/**
 * @route   GET /api/shipping/:orderId/track
 * @desc    Get the latest tracking status for an order's shipment
 * @access  Authenticated User (owner) or Admin
 */
router.get(
  '/:orderId/track',
  validateOrderIdParam,
  validateRequest,
  trackShipment
);

/**
 * @route   POST /api/shipping/:orderId/cancel
 * @desc    Cancel a shipment before it's out for delivery
 * @access  Authenticated User (owner) or Admin
 */
router.post(
  '/:orderId/cancel',
  validateCancelShipment,
  validateRequest,
  cancelShipment
);

/**
 * @route   POST /api/shipping/pickup
 * @desc    Book a Delhivery courier pickup at the registered warehouse
 *          (one request per day covers every package ready there)
 * @access  Admin
 */
router.post(
  '/pickup',
  authorizeAdminOnly,
  validateSchedulePickup,
  validateRequest,
  schedulePickup
);

/**
 * @route   GET /api/shipping/:orderId/label
 * @desc    Fresh, short-lived Delhivery PDF link for the order's shipping label
 * @access  Admin
 */
router.get(
  '/:orderId/label',
  authorizeAdminOnly,
  validateOrderIdParam,
  validateRequest,
  getShipmentLabel
);

/**
 * @route   GET /api/shipping/:orderId/estimate
 * @desc    Read-only Delhivery rate quote for this order (freight + COD fee + GST),
 *          using the same weight shipment creation would declare
 * @access  Admin
 */
router.get(
  '/:orderId/estimate',
  authorizeAdminOnly,
  validateOrderIdParam,
  validateRequest,
  estimateShipmentCharge
);

module.exports = router;
