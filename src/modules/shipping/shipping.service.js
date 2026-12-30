const prisma = require('@config/prisma');
const logger = require('@config/logger');
const CustomError = require('@utils/customError');
const delhiveryClient = require('../../services/external/DelhiveryClient');
const inventoryService = require('@modules/inventory/inventory.service');
const { COD_FEE } = require('@constants/pricing');
const { isValidIndianPincodeFormat } = require('@constants/pincode');
const { shippingServiceabilityFallbackPolicy, codEnabled } = require('@config/env');

const DELHIVERY_PICKUP_LOCATION_NAME = process.env.DELHIVERY_PICKUP_LOCATION_NAME;
const DELHIVERY_SELLER_NAME = process.env.DELHIVERY_SELLER_NAME;

const DELHIVERY_PICKUP_PINCODE = process.env.DELHIVERY_PICKUP_PINCODE;

// Fallback per unit for products that don't have Product.weightKg set yet.
const DEFAULT_ITEM_WEIGHT_KG = 0.5;

// Total declared weight for an order, shared by shipment creation and the
// cost estimate so both always agree. Uses each product's own weightKg, and
// the 0.5 kg fallback only for products that have none; reports how many
// units fell back so the admin can see when the estimate is a guess.
function computeOrderWeight(orderItems) {
  let totalWeightKg = 0;
  let unitsUsingDefault = 0;
  for (const item of orderItems || []) {
    const unitWeight = item.product?.weightKg;
    if (typeof unitWeight === 'number' && unitWeight > 0) {
      totalWeightKg += unitWeight * item.quantity;
    } else {
      totalWeightKg += DEFAULT_ITEM_WEIGHT_KG * item.quantity;
      unitsUsingDefault += item.quantity;
    }
  }
  return { totalWeightKg, unitsUsingDefault };
}

// Maps Delhivery's raw shipment status strings (ShipmentData[0].Shipment.
// Status.Status from the tracking API) to our internal ShipmentStatus
// enum. This vocabulary reflects Delhivery's long-standing, publicly
// documented status terminology — high confidence on the general set, but
// exact spelling/casing should be smoke-tested against a real account
// before relying on it, same as the rest of this integration (see
// DelhiveryClient.js's header note).
const RAW_TO_SHIPMENT_STATUS = {
  Manifested: 'CREATED',
  'Not Picked': 'CREATED',
  'Pickup Scheduled': 'CREATED',
  'Picked Up': 'PICKED_UP',
  'In Transit': 'IN_TRANSIT',
  Pending: 'IN_TRANSIT',
  Dispatched: 'OUT_FOR_DELIVERY',
  'Out for Delivery': 'OUT_FOR_DELIVERY',
  Delivered: 'DELIVERED',
  Undelivered: 'DELIVERY_FAILED',
  Lost: 'DELIVERY_FAILED',
  RTO: 'RTO_INITIATED',
  'RTO Initiated': 'RTO_INITIATED',
  'RTO Delivered': 'RTO_DELIVERED',
  'Return Delivered': 'RTO_DELIVERED',
  Cancelled: 'CANCELLED',
  Canceled: 'CANCELLED',
};

function mapDelhiveryStatus(rawStatus) {
  return RAW_TO_SHIPMENT_STATUS[rawStatus] || 'CREATED';
}

// Delhivery's tracking response nests an explicit expected-delivery date
// under ShipmentData[0].Shipment (see trackShipment/webhook call sites,
// which pass that nested `.Shipment` object in here directly) as
// `ExpectedDeliveryDate` — Delhivery's serviceability lookup itself
// doesn't return an SLA day-count at all (unlike the earlier, unverified
// Ekart assumption), so there's no day-count fallback to derive a date
// from at shipment-creation time; `estimatedDeliveryDate` legitimately
// stays null until the first real tracking poll reports one.
function extractEstimatedDeliveryDate(delhiveryShipment) {
  const rawDate = delhiveryShipment?.ExpectedDeliveryDate ?? null;
  if (rawDate) {
    const parsed = new Date(rawDate);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

// A subset of shipment statuses that should also move the underlying Order
// forward/back. In-transit style statuses intentionally aren't listed —
// the order just stays 'shipped' until something conclusive happens.
const SHIPMENT_TO_ORDER_STATUS = {
  DELIVERED: 'delivered',
  RTO_DELIVERED: 'returned',
  CANCELLED: 'cancelled',
};

// Once a shipment reaches one of these, nothing should ever move it back
// out — confirmed live: Delhivery's own tracking API reports a
// cancelled-before-pickup shipment's Status.Status as "Not Picked" (mapped
// to CREATED, see RAW_TO_SHIPMENT_STATUS), not "Cancelled". Without this
// guard, a customer or admin simply reloading the tracking page after a
// cancellation would silently flip the record right back to CREATED on
// the next poll — trackOrderShipment/handleDelhiveryWebhookEvent both
// check this before applying anything Delhivery reports.
const TERMINAL_SHIPMENT_STATUSES = ['DELIVERED', 'RTO_DELIVERED', 'CANCELLED'];

async function syncOrderStatusFromShipment(orderId, shipmentStatus) {
  const orderStatus = SHIPMENT_TO_ORDER_STATUS[shipmentStatus];
  if (!orderStatus) return;

  try {
    await prisma.order.update({
      where: { id: orderId },
      data: { status: orderStatus },
    });

    // A delivered COD parcel means the courier has collected the cash, so
    // the order counts as paid from here on (admin revenue/analytics only
    // sum paymentStatus 'paid'). Conditional on 'cod_pending' so a prepaid
    // order is never touched, and a returned (RTO) COD order — never
    // delivered, never paid — stays 'cod_pending'. The order is still
    // recognisable as COD afterwards by its 'cod-' payment_order_id.
    if (orderStatus === 'delivered') {
      await prisma.order.updateMany({
        where: { id: orderId, paymentStatus: 'cod_pending' },
        data: { paymentStatus: 'paid' },
      });
    }
  } catch (error) {
    logger.warn(
      `[shipping] Failed to sync order ${orderId} status to '${orderStatus}': ${error.message}`
    );
  }
}

/**
 * Read-only mirror of the backend's flat delivery-charge rule (see
 * src/constants/pricing.js / src/config/env.js) for pages that need to show
 * a delivery estimate before a cart/draft order exists to ask instead — the
 * product page, and an anonymous/guest cart with nothing to fetch from
 * /api/cart yet. Deliberately just re-exports the same two numbers
 * order.service.js and cart.service.js already compute against, rather than
 * a second copy of them, so a config change (env var edit) is reflected
 * here automatically with nothing else to keep in sync.
 */
//
// Delivery is the India Post Speed Post charge for the order's weight and
// delivery pincode, GST included, calculated only when the draft order is
// built at checkout (src/constants/speedPost.js via order.service.js). There
// is no flat charge and no free-delivery threshold any more, so those are
// reported as null rather than a number that is never actually charged.
exports.getDeliveryConfig = () => ({
  deliveryMethod: 'speed_post',
  deliveryChargedAtCheckout: true,
  gstIncludedInDelivery: true,
  freeDeliveryThreshold: null,
  deliveryCharge: null,
  codEnabled,
  codFee: COD_FEE,
});

// Optionally folds the delivery-charge/free-delivery side of the
// normalized shipping contract onto a serviceability result — see
// checkServiceability's docs. `subtotal` is only ever provided by a
// caller that already has one to price against (the cart/checkout page);
// everything else (order.service.js's detectAddressConflict,
// checkDeliveryEligibility's fail-open branch, every existing caller
// today) omits it and gets back exactly `base`, untouched — this is
// additive enrichment, never a change to the base contract.
function withPricing(base, subtotal) {
  if (
    typeof subtotal !== 'number' ||
    !Number.isFinite(subtotal) ||
    subtotal < 0
  ) {
    return base;
  }
  // Delivery is priced only at checkout (Speed Post, by weight + pincode —
  // see getDeliveryConfig above), never from a subtotal, so a pincode check
  // just says so rather than quoting a flat charge that isn't applied.
  return {
    ...base,
    deliveryCharge: null,
    deliveryChargedAtCheckout: true,
  };
}

// Distinct reasons a pincode can come back not-serviceable, so callers can
// react to (and word) each case differently instead of one generic
// "we don't deliver here":
//   INVALID_FORMAT    — empty, or doesn't even look like a 6-digit Indian
//                        pincode (see src/constants/pincode.js). Caught
//                        entirely locally, before ever calling Delhivery —
//                        there's nothing for the carrier to answer about
//                        "abc123" or "". The route-level validator (see
//                        shipping.validation.js) already rejects this for
//                        the public /serviceability endpoint, but this
//                        check is repeated here as the real backend
//                        guarantee: checkServiceability is also called
//                        directly from order.service.js's
//                        detectAddressConflict at order-confirmation time,
//                        which never goes through that route middleware at
//                        all, so a malformed/blank pincode on a stored
//                        address must still be caught here rather than
//                        silently reaching Delhivery or slipping through.
//   INVALID_PINCODE   — well-formed (passes the shape check above), but
//                       Delhivery's pincode lookup returns no entry for it
//                       at all (isn't a real Indian PIN in their system —
//                       a typo, or a code that simply doesn't exist). This
//                       comes back as a normal empty `delivery_codes`
//                       array, not an error — see
//                       DelhiveryClient.checkServiceability.
//   AREA_NOT_COVERED  — currently unused for Delhivery: its pincode
//                       lookup doesn't distinguish "recognized but not
//                       delivered to" from "not recognized" the way the
//                       earlier (unverified) Ekart assumption implied —
//                       an unrecognized entry is the only "no" it returns.
//                       Kept in the enum since it's still part of the
//                       stable contract callers (frontend included) rely
//                       on, and may become reachable again if a future
//                       Delhivery lookup call distinguishes the two.
//   CHECK_UNAVAILABLE — never returned by checkServiceability itself (which
//                       always throws a 503 rather than guessing — see its
//                       own docs below). Only ever produced by
//                       checkDeliveryEligibility's fail-closed fallback
//                       (see SHIPPING_SERVICEABILITY_FALLBACK_POLICY in
//                       src/config/env.js) when the carrier check couldn't
//                       get an answer at all and policy says that should
//                       block rather than pass through. Kept distinct from
//                       AREA_NOT_COVERED so a caller — and the customer —
//                       is never told "we don't deliver here" about a
//                       pincode nobody actually checked.
const UNSERVICEABLE_REASON = {
  INVALID_FORMAT: 'INVALID_FORMAT',
  INVALID_PINCODE: 'INVALID_PINCODE',
  AREA_NOT_COVERED: 'AREA_NOT_COVERED',
  CHECK_UNAVAILABLE: 'CHECK_UNAVAILABLE',
};
exports.UNSERVICEABLE_REASON = UNSERVICEABLE_REASON;

/**
 * Check pincode serviceability. Called from the checkout/product page,
 * before an order even exists — and, via exports.checkDeliveryEligibility
 * below, as a server-side enforcement check right before an order is
 * actually placed.
 *
 * Never throws for a *business* answer about the pincode — an
 * unrecognized pincode comes back as a normal `{ serviceable: false,
 * reason }` result, not an error (Delhivery's pincode lookup itself never
 * errors for a well-formed-but-unknown pincode). It only throws (a 503)
 * when we genuinely couldn't get an answer at all — Delhivery timed out,
 * is down, or returned something unrecognized — so callers can tell "we
 * checked and the answer is no" apart from "we couldn't check".
 *
 * Returns the stable normalized shape every caller (frontend and backend
 * alike) can rely on:
 *   { serviceable, reason, estimatedDays, estimatedDeliveryDate, codAvailable }
 * — always exactly these keys, regardless of what Delhivery's raw response
 * happens to look like. Carrier-specific field names (cod, pre_paid, ...)
 * never escape this function.
 *
 * `estimatedDays`/`estimatedDeliveryDate` are always null here — unlike
 * the earlier, unverified Ekart assumption, Delhivery's pincode-lookup API
 * doesn't return an SLA day-count at all, so there's genuinely nothing to
 * estimate before a shipment exists. A real estimate only becomes
 * available once trackOrderShipment's first poll reports one (see
 * extractEstimatedDeliveryDate) — the frontend already renders a null
 * estimate as "not yet available" rather than a broken display.
 *
 * When `subtotal` is also passed, the response additionally carries the
 * delivery-charge / free-delivery side of the contract for that amount —
 * `deliveryCharge`, `freeDeliveryThreshold`, `freeDeliveryEligible` — so a
 * single call can answer serviceability *and* pricing together. Computed
 * via calculateDeliveryCharge from src/constants/pricing.js, the same
 * single source of truth order.service.js/cart.service.js use — never a
 * second copy of the rule. Omit `subtotal` and the response is exactly the
 * base shape above, unchanged.
 */
exports.checkServiceability = async ({ destinationPincode, subtotal }) => {
  // Cheapest, most common "not serviceable" case first — no Delhivery call
  // needed to know an empty string or "abc123" isn't a real pincode. See
  // UNSERVICEABLE_REASON.INVALID_FORMAT's docs above for why this can't
  // just rely on the route-level validator alone.
  if (!isValidIndianPincodeFormat(destinationPincode)) {
    return withPricing(
      {
        serviceable: false,
        reason: UNSERVICEABLE_REASON.INVALID_FORMAT,
        estimatedDays: null,
        estimatedDeliveryDate: null,
        codAvailable: false,
      },
      subtotal
    );
  }

  let response;
  try {
    response = await delhiveryClient.checkServiceability({
      destinationPincode,
    });
  } catch (error) {
    // A timeout, a network error, a Delhivery 5xx, or a 4xx — our (or
    // Delhivery's) infrastructure having a bad moment, not a real answer
    // about this pincode. Surfaced as a distinct 503 rather than a
    // generic 500, and deliberately not tagged with either
    // UNSERVICEABLE_REASON, so it's never confused with a definitive "no"
    // from Delhivery.
    throw new CustomError(
      'Could not check delivery availability right now. Please try again in a moment.',
      503
    );
  }

  return withPricing(
    {
      serviceable: response.serviceable,
      reason: response.serviceable
        ? null
        : UNSERVICEABLE_REASON.INVALID_PINCODE,
      estimatedDays: null,
      estimatedDeliveryDate: null,
      codAvailable: response.codAvailable,
      // Delhivery reports COD and prepaid availability as independent
      // flags for a pincode (a real, not just theoretical, combination —
      // some serviceable pincodes only support one payment mode). This was
      // computed by the Delhivery client but silently dropped here until
      // now, which meant checkDeliveryEligibility/detectAddressConflict
      // below had no way to block a PREPAID order for a pincode Delhivery
      // can only deliver COD to — see detectAddressConflict's
      // prepaid_unavailable branch, the mirror of its existing
      // cod_unavailable one.
      prepaidAvailable: response.prepaidAvailable,
    },
    subtotal
  );
};

/**
 * Non-throwing variant of checkServiceability, built for server-side
 * enforcement at order placement (see order.service.js's
 * detectAddressConflict — the actual gate that blocks COD confirmation /
 * Razorpay order creation for an unserviceable or invalid pincode).
 *
 * The distinction that matters here: a *definitive* negative answer
 * (not serviceable / invalid pincode) should always block the order. Our
 * own check failing to get an answer at all (Delhivery down, network blip,
 * a timeout) is different — that's our integration having a bad moment,
 * not evidence the address can't be delivered to — and what happens then
 * is governed by SHIPPING_SERVICEABILITY_FALLBACK_POLICY
 * (src/config/env.js), an explicit, ops-configurable policy rather than a
 * silent hardcoded choice:
 *
 *   'fail_open'   (default) — returns serviceable: true, so a carrier
 *                  hiccup never blocks checkout by itself. This is the
 *                  long-standing default behavior.
 *   'fail_closed' — returns serviceable: false with reason
 *                  CHECK_UNAVAILABLE, so an address whose deliverability
 *                  genuinely couldn't be confirmed is blocked from order
 *                  placement rather than let through on an assumption.
 *
 * Either way this never throws, never returns a bare "yes" that was
 * actually a guess, and always logs a warning so a carrier outage stays
 * visible in either mode.
 *
 * `paymentMode` is accepted (existing callers pass it) but no longer
 * forwarded to checkServiceability — Delhivery's pincode lookup doesn't
 * take a payment mode as input, unlike the earlier, unverified Ekart
 * assumption.
 */
exports.checkDeliveryEligibility = async ({
  destinationPincode,
  paymentMode,
}) => {
  void paymentMode;
  try {
    const result = await exports.checkServiceability({
      destinationPincode,
    });
    // `skippedCheck` is always present on the returned shape (even when we
    // got a definitive answer) — undefined here, `true` on the fallback
    // branches below — so callers can do a plain `if (eligibility.skippedCheck)`
    // check without also having to guard against the key being absent
    // entirely on the common (non-failure) path.
    return { ...result, skippedCheck: undefined };
  } catch (error) {
    const failClosed = shippingServiceabilityFallbackPolicy === 'fail_closed';
    logger.warn(
      `[shipping] Serviceability check failed during checkout enforcement for pincode ${destinationPincode} ` +
        `(policy: ${shippingServiceabilityFallbackPolicy}), ${failClosed ? 'blocking' : 'skipping'} enforcement: ${error.message}`
    );

    if (failClosed) {
      // Deliberately NOT tagged AREA_NOT_COVERED — that reason means "we
      // got a definitive answer and it was no". This means "we never got
      // an answer", which reads (and should be worded) very differently
      // to a customer than "we don't deliver here".
      return {
        serviceable: false,
        reason: UNSERVICEABLE_REASON.CHECK_UNAVAILABLE,
        estimatedDays: null,
        estimatedDeliveryDate: null,
        codAvailable: false,
        prepaidAvailable: false,
        skippedCheck: true,
      };
    }

    // Same normalized shape checkServiceability itself returns (see its
    // docs) — estimatedDays/estimatedDeliveryDate included as null rather
    // than omitted, so a caller destructuring this result never has to
    // special-case "the fallback branch has fewer keys than everything
    // else". There's genuinely nothing to estimate here — the check never
    // got an answer — so null is the honest value, not a missing key.
    return {
      serviceable: true,
      reason: null,
      estimatedDays: null,
      estimatedDeliveryDate: null,
      codAvailable: true,
      prepaidAvailable: true,
      skippedCheck: true,
    };
  }
};

/**
 * Create a shipment with Delhivery for a confirmed order, and persist the
 * resulting waybill (AWB) against it. Idempotent — calling this again for
 * an order that already has a shipment just returns the existing one, the
 * same pattern payment.service.js uses for alreadyProcessed.
 */
exports.createShipmentForOrder = async (orderId) => {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { orderItems: { include: { product: true } }, address: true },
  });

  if (!order) {
    throw new CustomError('Order not found', 404);
  }

  if (order.status !== 'confirmed') {
    throw new CustomError(
      `Cannot ship an order with status '${order.status}' — only confirmed orders can be shipped`,
      400
    );
  }

  const existingShipment = await prisma.shipment.findUnique({
    where: { orderId },
  });
  if (existingShipment) {
    return { shipment: existingShipment, alreadyProcessed: true };
  }

  const paymentMode = order.paymentStatus === 'cod_pending' ? 'COD' : 'PREPAID';
  const codAmount = paymentMode === 'COD' ? order.total : 0;

  const { totalWeightKg } = computeOrderWeight(order.orderItems);
  const totalQuantity = order.orderItems.reduce(
    (sum, item) => sum + item.quantity,
    0
  );
  // Delhivery's create-shipment payload takes one products_desc string for
  // the whole package (labeling/customs use, not itemized line items the
  // way the earlier, unverified Ekart assumption had) — a comma-joined
  // list of what's inside, capped so an unusually large cart doesn't
  // produce an unreasonably long label description.
  const productsDesc = order.orderItems
    .map((item) => item.product?.name)
    .filter(Boolean)
    .join(', ')
    .slice(0, 500);

  // `area` postdates some existing addresses (schema-optional — see
  // prisma/schema.prisma), so it's appended only when present rather than
  // assumed to always be there.
  const consigneeAddress = order.address.area
    ? `${order.address.houseArea}, ${order.address.area}`
    : order.address.houseArea;

  let delhiveryResponse;
  try {
    delhiveryResponse = await delhiveryClient.createShipment({
      order_id: order.id,
      payment_mode: paymentMode,
      cod_amount: codAmount,
      pickup_location_name: DELHIVERY_PICKUP_LOCATION_NAME,
      seller_name: DELHIVERY_SELLER_NAME,
      consignee: {
        name: order.address.name,
        phone: order.address.phone,
        address: consigneeAddress,
        city: order.address.city,
        state: order.address.state,
        pincode: order.address.pincode,
      },
      products_desc: productsDesc || 'General merchandise',
      quantity: totalQuantity,
      total_amount: order.total,
      weight_kg: totalWeightKg,
    });
  } catch (error) {
    // The order was confirmed (and, for COD, its stock reserved) already —
    // this can still fail here if the address's pincode has since drifted
    // out of Delhivery's coverage between confirmation and this manual
    // shipment-creation step (order.service.js's detectAddressConflict only
    // checks at confirmation time, not continuously). Surfaced as a clean
    // 422 naming the actual cause rather than a raw 500 with Delhivery's
    // internal error text, so an admin retrying this knows to fix the
    // address (or that Delhivery itself is unavailable) rather than
    // guessing.
    if (error.statusCode === 422) {
      throw new CustomError(
        `Could not create shipment — Delhivery no longer services this address's pincode (${order.address.pincode}).`,
        422
      );
    }
    throw new CustomError(
      'Could not create shipment with Delhivery right now. Please try again in a moment.',
      error.isTimeout ? 503 : error.statusCode >= 500 ? 503 : 502
    );
  }

  const createdPackage = delhiveryResponse?.packages?.[0];
  // Pattern 12 (carrier failure-mode audit): `success:true` +
  // `packages[0].status:'Success'` with no `waybill` was slipping through
  // this guard — Delhivery's own contract is that a genuine success always
  // includes the assigned waybill, so treat a missing one as just as
  // invalid as an unsuccessful status, rather than proceeding to persist a
  // Shipment with no tracking id and marking the order permanently
  // 'shipped' with nothing to ever track.
  if (
    !delhiveryResponse?.success ||
    createdPackage?.status !== 'Success' ||
    !createdPackage?.waybill
  ) {
    throw new CustomError(
      `Could not create shipment with Delhivery: ${createdPackage?.remarks?.join?.(', ') || 'unknown error'}`,
      422
    );
  }

  let shipment;
  try {
    shipment = await prisma.shipment.create({
      data: {
        orderId: order.id,
        trackingId: createdPackage.waybill,
        awbNumber: createdPackage.waybill,
        // Set explicitly rather than relying on the Prisma schema's
        // @default("Delhivery") — confirmed live that the schema default
        // alone silently doesn't take effect until `prisma generate` is
        // re-run (a plain `prisma db push --skip-generate`, as this app's
        // own e2e:db:push script uses, does NOT regenerate the client), so
        // a real shipment was created with courierPartner still reading
        // "Ekart" despite the schema already saying "Delhivery".
        courierPartner: 'Delhivery',
        status: 'CREATED',
        paymentMode,
        codAmount,
        pickupLocationCode: DELHIVERY_PICKUP_LOCATION_NAME,
        estimatedDeliveryDate: null,
        raw: delhiveryResponse,
      },
    });
  } catch (error) {
    // Pattern 11 (order/shipment lifecycle audit): the existingShipment
    // check above closes the ordinary case, but under a genuine race (an
    // admin double-clicking "Ship Order," or two tabs) both requests can
    // pass that check before either writes — Shipment.orderId's @unique
    // constraint then rejects the loser's insert with P2002 here rather
    // than earlier. Note this only prevents a second DB row, not a second
    // real shipment being created at Delhivery in that same narrow race
    // window (the API call above already happened by this point for both
    // requests) — closing that fully would need a lock around the whole
    // function, which is a concurrency-hardening change out of scope for
    // this pass; this fix's job is just to stop the loser's DB write from
    // surfacing as a raw, uncaught 500 instead of the same graceful
    // already-processed response the ordinary case already gives.
    if (error.code === 'P2002') {
      const raced = await prisma.shipment.findUnique({ where: { orderId } });
      if (raced) {
        return { shipment: raced, alreadyProcessed: true };
      }
    }
    throw error;
  }

  // Reflect progress on the order itself too, so existing order views that
  // don't know about the Shipment model still show something meaningful.
  await prisma.order.update({
    where: { id: order.id },
    data: { status: 'shipped' },
  });

  return { shipment, alreadyProcessed: false };
};

/**
 * Fetch the latest status for an order's shipment, polling Delhivery and
 * refreshing our own record. Restricted to the order's owner or an admin.
 */
exports.trackOrderShipment = async (orderId, requestingUser) => {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) {
    throw new CustomError('Order not found', 404);
  }

  const isOwner = order.userId === requestingUser.userId;
  const isAdmin = requestingUser.role === 'admin';
  if (!isOwner && !isAdmin) {
    throw new CustomError('Not authorized to view this shipment', 403);
  }

  const shipment = await prisma.shipment.findUnique({ where: { orderId } });
  if (!shipment) {
    throw new CustomError('No shipment found for this order yet', 404);
  }

  if (!shipment.trackingId) {
    // Shipment record exists but Delhivery hasn't returned a waybill yet —
    // nothing to poll for.
    return shipment;
  }

  if (TERMINAL_SHIPMENT_STATUSES.includes(shipment.status)) {
    // Already final — see TERMINAL_SHIPMENT_STATUSES' own comment on why
    // this must never poll and overwrite a terminal record.
    return shipment;
  }

  const tracking = await delhiveryClient.trackShipment(shipment.trackingId);
  // Delhivery nests the actual shipment status under
  // ShipmentData[0].Shipment — see DelhiveryClient.trackShipment /
  // mapDelhiveryStatus's own header note on confidence level.
  const trackedShipment = tracking?.ShipmentData?.[0]?.Shipment;
  return applyTrackingUpdate(shipment, trackedShipment, tracking);
};

/**
 * Writes one Delhivery tracking result onto its Shipment and moves the
 * Order along with it (delivered / returned / cancelled — and a delivered
 * COD order to paid, see syncOrderStatusFromShipment). Shared by the
 * on-demand GET /track (trackOrderShipment) and the background sweep
 * (syncActiveShipments) so both apply exactly the same rules.
 */
async function applyTrackingUpdate(shipment, trackedShipment, tracking) {
  const { orderId } = shipment;
  // Pattern 12 (carrier failure-mode audit): mapDelhiveryStatus's own
  // "unrecognized -> CREATED" fallback is fine for a genuinely unexpected
  // status string, but a poll that came back with NO status at all
  // (ShipmentData missing/empty — an incomplete/glitchy 200) was hitting
  // that same fallback and visibly regressing an already-progressed
  // shipment (e.g. IN_TRANSIT) back to CREATED. Same "only overwrite when
  // this poll actually told us something" reasoning already applied to
  // lastLocation/estimatedDeliveryDate just below — keep the previously
  // stored status when the raw status is genuinely absent.
  const rawStatus = trackedShipment?.Status?.Status;
  const status = rawStatus ? mapDelhiveryStatus(rawStatus) : shipment.status;
  // A later poll can carry a revised ETA (e.g. after a delay in transit) —
  // only overwrite the stored estimate when this poll actually gave us
  // something to update it with, so a tracking payload that's silent on
  // timing (most in-transit pings) doesn't wipe out the estimate that was
  // set at shipment-creation time.
  const updatedEstimate = extractEstimatedDeliveryDate(trackedShipment);

  const updated = await prisma.shipment.update({
    where: { orderId },
    data: {
      status,
      lastLocation:
        trackedShipment?.Status?.StatusLocation ?? shipment.lastLocation,
      estimatedDeliveryDate: updatedEstimate ?? shipment.estimatedDeliveryDate,
      lastSyncedAt: new Date(),
      raw: tracking,
    },
  });

  await syncOrderStatusFromShipment(orderId, status);

  return updated;
}

// Delhivery documents up to 50 waybills per tracking call.
const TRACKING_BATCH_SIZE = 50;

/**
 * Background tracking sweep (jobs/workers/shipmentTrackingWorker.js, run a
 * few times a day). Without it an order only moved to delivered — and a COD
 * order only to paid — when someone happened to open its tracking page,
 * since Delhivery's push webhook isn't enabled for this account. Checks
 * every shipment that has a waybill and isn't final yet, in batches, and
 * applies the same update GET /track does. One failing batch is logged and
 * skipped (it's retried next sweep) rather than stopping the rest.
 *
 * @returns {Promise<{ checked: number, updated: number, delivered: number, failedBatches: number }>}
 */
exports.syncActiveShipments = async () => {
  const active = await prisma.shipment.findMany({
    where: { status: { notIn: TERMINAL_SHIPMENT_STATUSES } },
  });
  const trackable = active.filter((s) => s.trackingId);
  const results = { checked: trackable.length, updated: 0, delivered: 0, failedBatches: 0 };

  for (let i = 0; i < trackable.length; i += TRACKING_BATCH_SIZE) {
    const batch = trackable.slice(i, i + TRACKING_BATCH_SIZE);
    try {
      // eslint-disable-next-line no-await-in-loop
      const tracking = await delhiveryClient.trackShipments(batch.map((s) => s.trackingId));
      const byAwb = new Map(
        (tracking?.ShipmentData || [])
          .map((entry) => entry?.Shipment)
          .filter((s) => s?.AWB)
          .map((s) => [String(s.AWB), s])
      );

      for (const shipment of batch) {
        const trackedShipment = byAwb.get(String(shipment.trackingId));
        // Nothing reported for this waybill: leave it untouched rather than
        // bumping lastSyncedAt as if we'd heard something.
        if (!trackedShipment) continue;
        // eslint-disable-next-line no-await-in-loop
        const updated = await applyTrackingUpdate(shipment, trackedShipment, {
          ShipmentData: [{ Shipment: trackedShipment }],
        });
        if (updated.status !== shipment.status) results.updated += 1;
        if (updated.status === 'DELIVERED' && shipment.status !== 'DELIVERED') {
          results.delivered += 1;
        }
      }
    } catch (error) {
      results.failedBatches += 1;
      logger.warn(`[shipping] Tracking sweep batch failed: ${error.message}`);
    }
  }

  return results;
};

/**
 * Cancel a shipment before it's out for delivery. Restricted to the
 * order's owner or an admin, same as tracking.
 */
exports.cancelOrderShipment = async (orderId, requestingUser, reason) => {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { orderItems: true },
  });
  if (!order) {
    throw new CustomError('Order not found', 404);
  }

  const isOwner = order.userId === requestingUser.userId;
  const isAdmin = requestingUser.role === 'admin';
  if (!isOwner && !isAdmin) {
    throw new CustomError('Not authorized to cancel this shipment', 403);
  }

  const shipment = await prisma.shipment.findUnique({ where: { orderId } });
  if (!shipment) {
    throw new CustomError('No shipment found for this order', 404);
  }

  if (TERMINAL_SHIPMENT_STATUSES.includes(shipment.status)) {
    throw new CustomError(
      `Cannot cancel a shipment that is already '${shipment.status}'`,
      400
    );
  }

  // reason isn't sent to Delhivery — its edit/cancel endpoint's payload
  // has no cancellation-reason field, unlike the earlier, unverified
  // Ekart assumption. Kept as a param (and still recorded nowhere yet —
  // same as before) since it's part of this function's existing public
  // contract, used only for the log line below.
  if (shipment.trackingId) {
    // { status: true/false, remark } — a false status (confirmed live:
    // e.g. cancelling an already-cancelled shipment, or one Delhivery
    // otherwise won't let go of) is Delhivery declining the cancellation,
    // not a network/API error — must not be treated as success, or our
    // own record would claim CANCELLED while the real shipment (and any
    // physical pickup) is still active.
    const result = await delhiveryClient.cancelShipment(shipment.trackingId);
    if (!result?.status) {
      throw new CustomError(
        `Delhivery declined to cancel this shipment: ${result?.remark || 'unknown reason'}`,
        422
      );
    }
    logger.info(
      `[shipping] Cancelled Delhivery shipment ${shipment.trackingId} for order ${orderId}: ${reason || 'Customer requested cancellation'}`
    );
  }

  const updated = await prisma.shipment.update({
    where: { orderId },
    data: { status: 'CANCELLED' },
  });
  await prisma.order.update({
    where: { id: order.id },
    data: { status: 'cancelled' },
  });
  // Pattern 11 (order/shipment lifecycle audit): every order this function
  // can reach was already 'confirmed' (and, for COD, 'shipped') by the
  // time it had a shipment created for it at all — same reasoning as
  // order.service.js's cancelOrderByCustomer, which restores stock
  // unconditionally for exactly this reason. Without this, cancelling a
  // shipment (the shipment never actually went out, confirmed by
  // Delhivery accepting the cancellation above) permanently lost that
  // unit from the stock count — it was decremented at confirmation and
  // never given back.
  await inventoryService.restoreStockForOrder(order.orderItems);

  return updated;
};

/**
 * Apply a verified Delhivery webhook event to our shipment + order
 * records. Same reconciliation role as payment.service.js's
 * handleRazorpayWebhookEvent: runs independently of whether/when the
 * client polls /track, and is safe to receive more than once for the
 * same event.
 *
 * Delhivery doesn't publish one universal webhook payload spec the way
 * Razorpay does (see DelhiveryClient.verifyWebhookSignature's note) — this
 * assumes the payload carries the same nested Shipment/Status shape as the
 * tracking API's response (a reasonable assumption for a status-push
 * webhook from the same provider), falling back to a bare top-level shape
 * if not. Confirm against the real payload once webhooks are configured
 * for this account; shipment status stays accurate via polling either way.
 */
exports.handleDelhiveryWebhookEvent = async (payload) => {
  const trackedShipment = payload?.Shipment ?? payload;
  const trackingId = trackedShipment?.AWB;
  if (!trackingId) {
    // Nothing to reconcile against — ack and ignore.
    return;
  }

  const shipment = await prisma.shipment.findUnique({ where: { trackingId } });
  if (!shipment) {
    logger.warn(
      `[shipping] Webhook received for unknown waybill: ${trackingId}`
    );
    return;
  }

  if (TERMINAL_SHIPMENT_STATUSES.includes(shipment.status)) {
    // Already final — see TERMINAL_SHIPMENT_STATUSES' own comment. A
    // late-arriving or out-of-order webhook must not revive a terminal
    // record either.
    return;
  }

  // Same "don't regress on an absent status" reasoning as trackOrderShipment
  // above — this module's own header comment already acknowledges Delhivery
  // webhook payload shape isn't fully verified/standardized, so a payload
  // that doesn't actually carry a status shouldn't be allowed to stomp a
  // real, already-progressed shipment status back to the CREATED default.
  const rawStatus = trackedShipment?.Status?.Status;
  const status = rawStatus ? mapDelhiveryStatus(rawStatus) : shipment.status;
  const updatedEstimate = extractEstimatedDeliveryDate(trackedShipment);

  await prisma.shipment.update({
    where: { trackingId },
    data: {
      status,
      lastLocation:
        trackedShipment?.Status?.StatusLocation ?? shipment.lastLocation,
      estimatedDeliveryDate: updatedEstimate ?? shipment.estimatedDeliveryDate,
      lastSyncedAt: new Date(),
      raw: payload,
    },
  });

  await syncOrderStatusFromShipment(shipment.orderId, status);
};

// Delhivery's error replies come in a few shapes (`rmk`, `error` as a string,
// `error` as an object with its own `message`, ...), and delhiveryRequest's
// generic extraction can't flatten the object case. Pull a readable reason
// out of the raw body so an admin sees Delhivery's actual words.
function delhiveryErrorReason(error) {
  const raw = error?.raw || {};
  const candidates = [
    raw.rmk,
    typeof raw.error === 'string' ? raw.error : raw.error?.message,
    raw.message,
    raw.prepaid,
    Array.isArray(raw.packages) ? raw.packages[0]?.remarks : undefined,
  ];
  const found = candidates.find(
    (value) => typeof value === 'string' && value.trim()
  );
  return found || error?.message || 'unknown error';
}

/**
 * Book a Delhivery courier pickup at the registered warehouse
 * (DELHIVERY_PICKUP_LOCATION_NAME). Admin-only, and deliberately separate
 * from createShipmentForOrder: Delhivery takes one pickup request per
 * warehouse per slot covering every package ready there, so booking one per
 * shipment would create duplicate requests on busy days.
 *
 * Nothing is persisted: Delhivery is the record of booked pickups, and its
 * pickup id is returned for the admin to note. Resolves to
 * `{ pickupId, pickupDate, pickupTime, expectedPackageCount, raw }`.
 */
exports.schedulePickup = async ({
  pickupDate,
  pickupTime = '11:00',
  expectedPackageCount = 1,
}) => {
  if (!DELHIVERY_PICKUP_LOCATION_NAME) {
    throw new CustomError(
      'Pickup location is not configured (DELHIVERY_PICKUP_LOCATION_NAME).',
      500
    );
  }

  // Delhivery wants HH:MM:SS; the admin form sends HH:MM.
  const normalizedTime =
    pickupTime.length === 5 ? `${pickupTime}:00` : pickupTime;

  let response;
  try {
    response = await delhiveryClient.createPickupRequest({
      pickupLocationName: DELHIVERY_PICKUP_LOCATION_NAME,
      pickupDate,
      pickupTime: normalizedTime,
      expectedPackageCount,
    });
  } catch (error) {
    if (error.isTimeout || error.statusCode >= 500) {
      throw new CustomError(
        'Delhivery did not respond to the pickup request. Please try again in a moment.',
        503
      );
    }
    throw new CustomError(
      `Delhivery declined the pickup request: ${delhiveryErrorReason(error)}`,
      422
    );
  }

  const pickupId = response?.pickup_id ?? response?.pickupId ?? null;
  if (!pickupId) {
    // A 2xx without a pickup id is not a booking we can stand behind (same
    // reasoning as createShipmentForOrder's missing-waybill guard).
    throw new CustomError(
      `Delhivery did not confirm the pickup: ${delhiveryErrorReason({ raw: response })}`,
      422
    );
  }

  logger.info(
    `[shipping] Delhivery pickup booked: id=${pickupId} date=${pickupDate} time=${normalizedTime} packages=${expectedPackageCount}`
  );

  return {
    pickupId,
    pickupDate: response?.pickup_date || pickupDate,
    pickupTime: response?.pickup_time || normalizedTime,
    expectedPackageCount,
    raw: response,
  };
};

/**
 * Get a printable shipping-label PDF link for an order's shipment.
 * Admin-only. Delhivery hosts the generated PDF; the link it returns is
 * short-lived, so a fresh one is fetched on every call rather than stored.
 * Resolves to `{ labelUrl, trackingId }`.
 */
exports.getShipmentLabel = async (orderId) => {
  const shipment = await prisma.shipment.findUnique({ where: { orderId } });
  if (!shipment) {
    throw new CustomError('No shipment found for this order', 404);
  }
  if (shipment.status === 'CANCELLED') {
    throw new CustomError('This shipment was cancelled; there is no label to print.', 400);
  }
  if (!shipment.trackingId) {
    throw new CustomError('This shipment has no waybill yet.', 400);
  }

  let response;
  try {
    response = await delhiveryClient.getPackingSlip(shipment.trackingId);
  } catch (error) {
    if (error.isTimeout || error.statusCode >= 500) {
      throw new CustomError(
        'Delhivery did not respond while generating the label. Please try again in a moment.',
        503
      );
    }
    throw new CustomError(
      `Could not get the label from Delhivery: ${delhiveryErrorReason(error)}`,
      502
    );
  }

  const labelUrl = response?.packages?.[0]?.pdf_download_link;
  if (!labelUrl) {
    throw new CustomError(
      'Delhivery did not return a label for this waybill. You can still print it from the Delhivery dashboard.',
      502
    );
  }

  return { labelUrl, trackingId: shipment.trackingId };
};

/**
 * Estimate what Delhivery will charge to ship an order, before the shipment
 * is created (Delhivery deducts this from the wallet the moment a shipment
 * is manifested). Admin-only and read-only: nothing is booked.
 *
 * Uses exactly the weight createShipmentForOrder would declare. Delhivery
 * re-weighs at its hub and bills on what it measures, so this is a quote,
 * not the final bill. Resolves to
 * `{ totalAmount, freight, codCharge, tax, chargedWeightGrams,
 *    declaredWeightKg, unitsUsingDefaultWeight, paymentMode }`.
 */
exports.estimateShipmentCharge = async (orderId) => {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { orderItems: { include: { product: true } }, address: true },
  });
  if (!order) {
    throw new CustomError('Order not found', 404);
  }
  if (!order.address?.pincode) {
    throw new CustomError('This order has no delivery pincode to estimate for.', 400);
  }
  if (!DELHIVERY_PICKUP_PINCODE) {
    throw new CustomError(
      'Warehouse pincode is not configured (DELHIVERY_PICKUP_PINCODE).',
      500
    );
  }

  const paymentMode = order.paymentStatus === 'cod_pending' ? 'COD' : 'PREPAID';
  const { totalWeightKg, unitsUsingDefault } = computeOrderWeight(
    order.orderItems
  );

  let response;
  try {
    response = await delhiveryClient.getShippingCharges({
      originPincode: DELHIVERY_PICKUP_PINCODE,
      destinationPincode: order.address.pincode,
      weightGrams: totalWeightKg * 1000,
      paymentMode,
      codAmount: order.total,
    });
  } catch (error) {
    if (error.isTimeout || error.statusCode >= 500) {
      throw new CustomError(
        'Delhivery did not respond with a rate. Please try again in a moment.',
        503
      );
    }
    throw new CustomError(
      `Could not get a rate from Delhivery: ${delhiveryErrorReason(error)}`,
      502
    );
  }

  const quote = Array.isArray(response) ? response[0] : response;
  if (typeof quote?.total_amount !== 'number') {
    throw new CustomError('Delhivery did not return a rate for this order.', 502);
  }

  const tax = Object.values(quote.tax_data || {}).reduce(
    (sum, value) => sum + (Number(value) || 0),
    0
  );

  return {
    totalAmount: quote.total_amount,
    freight: quote.charge_DL ?? null,
    codCharge: quote.charge_COD ?? null,
    tax: Math.round(tax * 100) / 100,
    chargedWeightGrams: quote.charged_weight ?? null,
    declaredWeightKg: Math.round(totalWeightKg * 1000) / 1000,
    unitsUsingDefaultWeight: unitsUsingDefault,
    paymentMode,
  };
};
