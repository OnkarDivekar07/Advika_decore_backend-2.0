const prisma = require('@config/prisma');
const redis = require('@config/redis');
const logger = require('@config/logger');
const CustomError = require('@utils/customError');
const withTransactionRetry = require('@utils/withTransactionRetry');
const { calculateDiscount } = require('@constants/pricing');
const { calculateSpeedPostCharge } = require('@constants/speedPost');
const {
  makePendingPaymentOrderId,
  isPendingPaymentOrderId,
} = require('@constants/payment');
const shippingService = require('@modules/shipping/shipping.service');
const inventoryService = require('@modules/inventory/inventory.service');

// See src/constants/payment.js's own comment for the full story: every
// order is given a per-order-unique payment_order_id placeholder at
// creation time (never left null/absent) to route around a real Prisma+
// MongoDB bug. This strips that placeholder back to `null` before an order
// is ever handed to a controller/client — the placeholder is a purely
// internal representation; the public API contract (payment_order_id is
// `null` until a real payment attempt exists) is unchanged.
function sanitizeOrder(order) {
  if (!order) return order;
  if (!isPendingPaymentOrderId(order.payment_order_id)) return order;
  return { ...order, payment_order_id: null };
}

// createDraftOrderService's own $transaction gives atomicity within a
// single read-then-write, but MongoDB has no partial-unique-index support
// through Prisma to express "at most one draft order per user" as a real
// constraint the DB enforces. Without this, two concurrent requests for the
// same user (a double-tapped checkout button, two open tabs) can both pass
// the "no draft order exists yet" read before either has written one, and
// both create a draft order. This short-lived per-user lock — a plain
// redis.set(..., 'NX') mutual-exclusion lock, the one call site in this
// codebase that uses that primitive (rateLimiter.js's OTP/login throttles
// are a different scheme — redis.incr + expire, a counter, not a lock) —
// serializes the two: the loser gets a clear 409 instead of silently
// duplicating the draft order. 10s is generous for what's a single fast
// transaction, not an expected hold time.
const DRAFT_ORDER_LOCK_TTL_MS = 10000;

/**
 * Compares a set of already-priced order items (an OrderItem snapshot — see
 * createDraftOrderService below, which locks in `price` at draft-order time)
 * against live Product data, to catch a draft order that's gone stale
 * between when its price/stock was snapshotted and now. A draft order can
 * sit unpaid for a while (customer steps away mid-checkout, slow Razorpay
 * modal, etc.), and in that window a product's price can change or its
 * stock can be eaten by other orders — this is what surfaces that drift as
 * a clear, structured conflict instead of either silently charging an
 * outdated price or falling all the way through to the atomic stock
 * decrement's generic "insufficient stock" error with no mention of price.
 *
 * Callers are expected to run this — and refuse to proceed on any conflict —
 * at every point that's still safe to refuse: before placing a COD order,
 * and before creating the Razorpay order that will actually be charged (see
 * payment.service.js / payment.controller.js). It is deliberately NOT
 * called once money has actually moved (payment /verify or the webhook):
 * per the payment-service reconciliation invariant, a captured payment is
 * never un-confirmed over a price/stock drift discovered after the fact —
 * that's logged as an oversell instead and handled manually.
 *
 * @param {Array<{ productId: string, quantity: number, price: number }>} orderItems
 * @param {import('@prisma/client').PrismaClient | import('@prisma/client').Prisma.TransactionClient} [client] - defaults to the top-level prisma client; pass a transaction client to read consistently with other writes in the same transaction
 * @returns {Promise<Array<object>>} conflicts — empty array if the order still matches live product data
 */
exports.detectOrderConflicts = async (orderItems, client = prisma) => {
  const conflicts = [];

  for (const item of orderItems) {
    const product = await client.product.findUnique({
      where: { id: item.productId },
    });

    if (!product || product.isDeleted) {
      conflicts.push({
        productId: item.productId,
        type: 'unavailable',
        message: 'This item is no longer available.',
      });
      continue;
    }

    // Strict inequality on purpose — Product.price is the single live
    // source of truth (src/constants/pricing.js's whole premise), so any
    // drift at all from what was snapshotted onto the OrderItem is a
    // conflict, not just a "significant" one. A real coupon/promo system
    // changing prices frequently would still want the customer to see and
    // accept the new price before being charged it.
    if (product.price !== item.price) {
      conflicts.push({
        productId: item.productId,
        name: product.name,
        type: 'price_changed',
        orderedPrice: item.price,
        currentPrice: product.price,
        message:
          'The price of this item has changed since it was added to your order.',
      });
    }

    if (item.quantity > product.stock) {
      conflicts.push({
        productId: item.productId,
        name: product.name,
        type: 'insufficient_stock',
        requestedQuantity: item.quantity,
        availableStock: product.stock,
        message: 'The requested quantity is no longer available.',
      });
    }
  }

  return conflicts;
};

/**
 * Companion check to detectOrderConflicts above, but for the address side
 * of a draft order rather than its line items. A draft order can sit
 * around for a while before it's paid for, and in that window the address
 * it points at can be deleted — from another tab, another device, this
 * same tab's own "Remove" action racing a payment attempt, etc. Prisma's
 * MongoDB provider doesn't enforce a cascade/restrict here (see
 * schema.prisma's Address/Order relation — it's a plain reference, not an
 * enforced FK), so nothing stops `Order.addressId` from quietly going
 * stale: the order row survives, it just no longer points at anything.
 *
 * Left unchecked, that isn't caught by detectOrderConflicts (which only
 * ever looks at products) and isn't caught by the stock decrement either —
 * both COD and Razorpay-order creation would sail straight through and
 * only fail once shipping.service.js's createShipmentForOrder tries to
 * read `order.address.name` off a null relation, by which point COD stock
 * has already been reserved or Razorpay money has already moved. Calling
 * this alongside detectOrderConflicts, before either of those happen, is
 * what makes an address deleted mid-checkout a clean, refusable 409
 * instead of a crash discovered downstream after the fact.
 *
 * As of the delivery-serviceability check below, this also covers an
 * address that still exists but sits in a pincode Delhivery doesn't (or no
 * longer) deliver to — e.g. a pincode that was covered when the address
 * was saved, or one that never was and just slipped past the *shape*-only
 * check the address form does (see user.validation.js — that only checks
 * "6 digits", never whether Delhivery actually recognizes or covers it). Same
 * checkpoints, same reasoning: refused before payment/stock, not after.
 *
 * @param {string} addressId
 * @param {string} userId
 * @param {import('@prisma/client').PrismaClient | import('@prisma/client').Prisma.TransactionClient} [client]
 * @param {'COD'|'PREPAID'} [paymentMode] - which payment path is calling this, so a COD order whose pincode only supports prepaid is caught here rather than surfacing later at shipment creation
 * @returns {Promise<Array<object>>} conflicts — empty array if the address is still valid and deliverable
 */
exports.detectAddressConflict = async (
  addressId,
  userId,
  client = prisma,
  paymentMode = 'PREPAID'
) => {
  const address = addressId
    ? await client.address.findUnique({ where: { id: addressId } })
    : null;

  if (!address || address.userId !== userId) {
    return [
      {
        type: 'address_unavailable',
        message:
          'The delivery address for this order is no longer available. Please choose a different address.',
      },
    ];
  }

  const eligibility = await shippingService.checkDeliveryEligibility({
    destinationPincode: address.pincode,
    paymentMode,
  });

  // checkDeliveryEligibility already fully encodes the block/pass decision
  // in `serviceable`/`codAvailable` themselves — including the fail-open
  // vs fail-closed choice for a carrier check that couldn't get an answer
  // at all (see SHIPPING_SERVICEABILITY_FALLBACK_POLICY / its own docs).
  // No separate `skippedCheck` guard is needed here: under the default
  // fail-open policy skippedCheck:true always comes paired with
  // serviceable:true/codAvailable:true (so these conditions naturally
  // don't fire), and under fail-closed it comes paired with
  // serviceable:false (so this correctly blocks). `skippedCheck` itself is
  // kept on the result purely for observability, not as a gating input.
  if (!eligibility.serviceable) {
    // All three mean "we can't confirm this order is deliverable" from the
    // customer's point of view, but read very differently and need
    // different next steps — see shipping.service.js's UNSERVICEABLE_REASON:
    //   INVALID_FORMAT / INVALID_PINCODE — not a real, recognized pincode
    //     at all; the address itself needs fixing.
    //   CHECK_UNAVAILABLE — the carrier check never got an answer (an
    //     outage/timeout) and the configured fallback policy is
    //     fail-closed; nothing wrong with the address, just try again.
    //   AREA_NOT_COVERED (the default/fallback case below) — a real,
    //     checked pincode Delhivery just doesn't cover.
    const invalidPincode =
      eligibility.reason === 'INVALID_FORMAT' ||
      eligibility.reason === 'INVALID_PINCODE';
    const checkUnavailable = eligibility.reason === 'CHECK_UNAVAILABLE';
    return [
      {
        type: invalidPincode
          ? 'invalid_pincode'
          : checkUnavailable
            ? 'delivery_check_unavailable'
            : 'delivery_unavailable',
        message: invalidPincode
          ? "The pincode on this address doesn't look valid. Please update your address."
          : checkUnavailable
            ? "We couldn't confirm delivery availability for this address right now. Please try again in a moment."
            : "We don't currently deliver to this address's pincode. Please choose a different address.",
      },
    ];
  }

  if (paymentMode === 'COD' && !eligibility.codAvailable) {
    return [
      {
        type: 'cod_unavailable',
        message:
          'Cash on Delivery is not available for this address. Please choose a different payment method or address.',
      },
    ];
  }

  // Mirror of the COD check above — Delhivery reports COD/prepaid
  // availability as independent flags per pincode, so a pincode can be
  // COD-only just as easily as prepaid-only. Without this, a Razorpay
  // payment could be captured for an address Delhivery can only actually
  // deliver COD to, only surfacing as a real problem later at manual
  // shipment creation, with money already moved.
  if (paymentMode === 'PREPAID' && !eligibility.prepaidAvailable) {
    return [
      {
        type: 'prepaid_unavailable',
        message:
          'Online payment is not available for this address. Please choose Cash on Delivery or a different address.',
      },
    ];
  }

  return [];
};

/**
 * Companion check to detectOrderConflicts/detectAddressConflict above, but
 * for the delivery-charge/total side of a draft order rather than its line
 * items or address. A draft order's `deliveryCharge`/`total` are computed
 * once, at draft-creation time (see createDraftOrderService below), from
 * whatever FREE_DELIVERY_THRESHOLD/DELIVERY_CHARGE were in src/config/env.js
 * at that moment. Those are ops-configurable env vars, not immutable
 * constants — ops can edit and restart between when a draft order was
 * created and when the customer actually places/pays for it, and a draft
 * can sit around for a while in between (same "customer steps away
 * mid-checkout" window detectOrderConflicts's own docs describe).
 *
 * That drift isn't caught by detectOrderConflicts: item prices/stock can be
 * completely unchanged (no price_changed/insufficient_stock conflict) while
 * the delivery-charge rule itself has moved, silently leaving the stored
 * total wrong. Left unchecked, that stale total is exactly what
 * payment.controller.js's createOrderid charges via Razorpay and what
 * payment.service.js's handleCODOrder confirms the order for.
 *
 * Deliberately does NOT re-derive subtotal from live product prices here —
 * that's detectOrderConflicts's job; this only re-runs the flat
 * subtotal -> deliveryCharge -> total arithmetic (calculateDeliveryCharge,
 * src/constants/pricing.js — the same single source of truth
 * createDraftOrderService itself uses) against the order's own stored
 * subtotal/discount, so a live config change is caught even when nothing
 * about the items themselves has changed.
 *
 * @param {{ subtotal: number, discount: number, deliveryCharge: number, total: number }} order
 * @returns {Array<object>} conflicts — empty array if the stored delivery charge/total still match the current rule
 */
exports.detectPricingConflict = (order) => {
  // Delivery is now the Speed Post charge for the order's own weight and
  // address (see src/constants/speedPost.js), fixed when the draft order is
  // built — so this re-checks the stored total's arithmetic against that
  // stored charge rather than re-deriving a flat, subtotal-based rule.
  const deliveryCharge = order.deliveryCharge ?? 0;
  const total = Math.max(
    0,
    order.subtotal + deliveryCharge - (order.discount || 0)
  );

  if (deliveryCharge !== order.deliveryCharge || total !== order.total) {
    return [
      {
        type: 'pricing_changed',
        message:
          'The delivery charge or total for this order has changed. Please refresh your order before proceeding.',
        previousTotal: order.total,
        currentTotal: total,
      },
    ];
  }

  return [];
};

exports.createDraftOrderService = async (
  userId,
  selectedAddressId,
  couponCode = null,
  buyNowItem = null
) => {
  if (!userId) throw new CustomError('User ID is required', 404);

  let deliveryAddress = null;
  if (selectedAddressId) {
    const address = await prisma.address.findUnique({
      where: { id: selectedAddressId },
    });
    if (!address || address.userId !== userId) {
      throw new CustomError('Invalid or unauthorized address.', 404);
    }
    deliveryAddress = address;
  }

  const lockKey = `draft-order-lock:${userId}`;
  const acquired = await redis.set(
    lockKey,
    '1',
    'PX',
    DRAFT_ORDER_LOCK_TTL_MS,
    'NX'
  );
  if (!acquired) {
    throw new CustomError(
      'Your checkout is already being processed. Please wait a moment and try again.',
      409
    );
  }

  try {
    return await withTransactionRetry(async (tx) => {
      let cartItems;

      if (buyNowItem) {
        // Buy Now bypasses the cart table entirely, but it must go through
        // the exact same server-side price/stock re-validation the cart path
        // gets below — that's what stops Buy Now from being the one checkout
        // path that trusts client-supplied price/quantity instead of live
        // Product data (see checkout-architecture.md §4.4/§5). The draft
        // order this produces has exactly one line item and fully replaces
        // whatever was in a prior draft order for this user (same
        // upsert-by-replacing-orderItems behavior as the cart path).
        const product = await tx.product.findUnique({
          where: { id: buyNowItem.productId },
        });

        if (!product || product.isDeleted) {
          throw new CustomError('This item is no longer available.', 409);
        }

        if (buyNowItem.quantity > product.stock) {
          throw new CustomError(
            'The requested quantity exceeds the available stock.',
            409,
            {
              insufficientStock: [
                {
                  productId: product.id,
                  name: product.name,
                  requestedQuantity: buyNowItem.quantity,
                  availableStock: product.stock,
                },
              ],
            }
          );
        }

        cartItems = [
          { productId: product.id, quantity: buyNowItem.quantity, product },
        ];
      } else {
        const rawCartItems = await tx.cart.findMany({
          where: { userId },
          include: { product: true },
        });

        if (!rawCartItems || rawCartItems.length === 0) {
          throw new CustomError('No items found in cart', 404);
        }

        // This reads the cart table directly rather than going through
        // cart.service.getCart, so none of that module's guarantees apply here
        // for free — a row can still point at a product that's since been
        // soft-deleted (cart.service's own GET only sweeps these on read, and
        // draft-order creation can race that sweep) or whose stock has since
        // dropped below what's in the cart. Re-checking both here, right
        // before the order total is computed, is what actually makes "price
        // consistency" and "product availability" hold at checkout and not
        // just inside the cart CRUD endpoints — otherwise a stale/oversold
        // line item would silently ride along into the order total and only
        // surface (if at all) as an oversell warning after payment is captured
        // (see payment.service's decrementStockForOrder).
        const filteredCartItems = rawCartItems.filter(
          (item) => item.product && !item.product.isDeleted
        );

        if (filteredCartItems.length === 0) {
          throw new CustomError(
            'The items in your cart are no longer available. Please review your cart.',
            409
          );
        }

        const insufficientStock = filteredCartItems
          .filter((item) => item.quantity > item.product.stock)
          .map((item) => ({
            productId: item.productId,
            name: item.product.name,
            requestedQuantity: item.quantity,
            availableStock: item.product.stock,
          }));

        if (insufficientStock.length > 0) {
          throw new CustomError(
            'Some items in your cart exceed the available stock. Please update your cart.',
            409,
            { insufficientStock }
          );
        }

        cartItems = filteredCartItems;
      }

      const subtotal = cartItems.reduce(
        (sum, item) => sum + item.product.price * item.quantity,
        0
      );
      // Single source of truth for the flat delivery-charge rule — see
      // src/constants/pricing.js. `total` (subtotal + deliveryCharge -
      // discount) is what payment.controller.js actually sends to Razorpay
      // and what shipping.service.js collects for COD, so computing it here
      // is what makes the amount the customer is charged match what the cart
      // page previewed, not just what the cart's line items sum to.
      // Speed Post tariff for this order's packed weight and delivery
      // address, GST included — see src/constants/speedPost.js.
      const deliveryCharge = calculateSpeedPostCharge({
        items: cartItems,
        address: deliveryAddress,
      });
      // Discount/coupon placeholder — see calculateDiscount in
      // src/constants/pricing.js. Throws (rather than silently ignoring) if
      // couponCode is set but doesn't resolve to a real coupon, so a bad code
      // never gets to ride along into a draft order as if it had been
      // applied. No coupon system exists yet, so this is 0 on every order
      // today; the seam is here so that changes when one does.
      const discount = calculateDiscount(subtotal, couponCode);
      const total = Math.max(0, subtotal + deliveryCharge - discount);

      let draftOrder = await tx.order.findFirst({
        where: { userId, status: 'draft' },
        orderBy: { createdAt: 'desc' },
      });

      if (draftOrder) {
        await tx.orderItem.deleteMany({ where: { orderId: draftOrder.id } });

        await Promise.all(
          cartItems.map((item) =>
            tx.orderItem.create({
              data: {
                orderId: draftOrder.id,
                productId: item.productId,
                quantity: item.quantity,
                price: item.product.price,
              },
            })
          )
        );

        draftOrder = await tx.order.update({
          where: { id: draftOrder.id },
          data: {
            total,
            subtotal,
            deliveryCharge,
            discount,
            couponCode: couponCode || null,
            addressId: selectedAddressId,
            isBuyNow: !!buyNowItem,
          },
        });
      } else {
        draftOrder = await tx.order.create({
          data: {
            userId,
            total,
            subtotal,
            deliveryCharge,
            discount,
            couponCode: couponCode || null,
            status: 'draft',
            addressId: selectedAddressId,
            isBuyNow: !!buyNowItem,
          },
        });

        // Never leave payment_order_id null/absent — see
        // src/constants/payment.js's comment for why. A second write
        // (rather than passing it in the create() call above) because the
        // placeholder is derived from the order's own freshly-generated id.
        // Not reassigning `draftOrder` from this call's return value —
        // nothing below reads payment_order_id off it directly; the
        // `fullOrder` re-fetch further down picks up this write for free.
        await tx.order.update({
          where: { id: draftOrder.id },
          data: { payment_order_id: makePendingPaymentOrderId(draftOrder.id) },
        });

        await Promise.all(
          cartItems.map((item) =>
            tx.orderItem.create({
              data: {
                orderId: draftOrder.id,
                productId: item.productId,
                quantity: item.quantity,
                price: item.product.price,
              },
            })
          )
        );
      }

      // Cart clearing happens once the order is actually confirmed (COD placed,
      // or payment verified/webhook-captured) — see payment.service.js. Doing
      // it here, at draft creation, would wipe the customer's cart before any
      // payment has happened, so an abandoned or failed checkout loses it for nothing.

      const fullOrder = await tx.order.findUnique({
        where: { id: draftOrder.id },
        include: {
          orderItems: {
            include: {
              product: true,
            },
          },
        },
      });

      return sanitizeOrder(fullOrder);
    });
  } finally {
    await redis.del(lockKey).catch(() => {});
  }
};

exports.getUserDraftOrder = async (userId) => {
  const draftOrder = await prisma.order.findFirst({
    where: {
      userId,
      status: 'draft',
    },
    select: {
      id: true, // order ID
      userId: true,
      total: true,
      subtotal: true,
      deliveryCharge: true,
      discount: true,
      couponCode: true,
      status: true,
      createdAt: true,
      orderItems: {
        select: {
          id: true,
          quantity: true,
          product: {
            select: {
              id: true,
              name: true,
              price: true,
              images: true,
              // category/voltage/specs — the Review step's per-item meta
              // line needs voltage ("Qty N · 100W · 12V/24V") per the
              // README's "Domain rule: 12V vs 24V" table ("Checkout item
              // meta — the meta line reads '100W · 12V/24V' so voltage
              // survives all the way to the order review"), and category
              // backs the icon-tile fallback the same way it does on the
              // cart line item.
              category: true,
              voltage: true,
              specs: true,
            },
          },
        },
      },
    },
  });

  return draftOrder;
};

// Paginated order-placement history for the logged-in user — their own
// non-draft orders (pending/confirmed/shipped/delivered/cancelled/
// returned), newest first. Deliberately a *separate* function from
// getUserDraftOrder above rather than a repurposing of it: the draft
// order (GET /api/order) is a single, singular, in-progress cart-order the
// checkout flow reads/writes, while this is the "My Orders" list of
// orders the user has actually placed — mixing the two would make the
// draft order intermittently show up in (or vanish from) the "My Orders"
// list depending on whether one happens to exist, which is not what
// either caller wants.
//
// Only a light product projection (id/name/images) is selected per line
// item — enough for an order-history card to show a thumbnail + name per
// item without pulling the full product document (price/stock/etc. are
// irrelevant here; the order's own locked-in OrderItem.price is what's
// shown, same invariant as everywhere else — see OrderSummaryCard.jsx /
// fetchOrderById above).
const ORDER_HISTORY_DEFAULT_LIMIT = 10;
const ORDER_HISTORY_MAX_LIMIT = 50;

exports.getUserOrderHistory = async (
  userId,
  { page = 1, limit = ORDER_HISTORY_DEFAULT_LIMIT } = {}
) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(
    ORDER_HISTORY_MAX_LIMIT,
    Math.max(1, parseInt(limit, 10) || ORDER_HISTORY_DEFAULT_LIMIT)
  );
  const skip = (safePage - 1) * safeLimit;

  const where = { userId, status: { not: 'draft' } };

  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: safeLimit,
      select: {
        id: true,
        total: true,
        subtotal: true,
        deliveryCharge: true,
        codFee: true,
        discount: true,
        status: true,
        paymentStatus: true,
        // Needed by the frontend's "My Orders" list (OrderCard) to tell a
        // COD order apart from an online one for the same paymentStatus
        // value — same payment_order_id-prefix convention OrderSuccessPage
        // already relies on for its own detail-page badge (see
        // features/orders/utils/paymentStatus.js). Already exposed as-is
        // via GET /api/order/:id (fetchOrderById below); adding it here
        // just extends the same non-sensitive field to the list endpoint.
        payment_order_id: true,
        createdAt: true,
        orderItems: {
          select: {
            id: true,
            quantity: true,
            price: true,
            product: {
              select: {
                id: true,
                name: true,
                images: true,
                category: true,
                voltage: true,
              },
            },
          },
        },
      },
    }),
  ]);

  return {
    // Defensive — status: { not: 'draft' } above means a pending-payment
    // placeholder should never actually appear here in practice (only a
    // draft order can hold one), but sanitizing costs nothing and keeps
    // every order-list response consistent with fetchOrderById/
    // createDraftOrderService.
    orders: orders.map(sanitizeOrder),
    meta: {
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: total === 0 ? 0 : Math.ceil(total / safeLimit),
    },
  };
};

// Admin order workbench — GET /api/orders/all. Paginated (never an
// unbounded dump — same reasoning as getUserOrderHistory above) and
// filterable by status/paymentStatus/date range/search. Query params are
// already shape/enum-validated by validateOrderListQuery; the safePage/
// safeLimit clamps below are a defensive second line, same convention as
// getUserOrderHistory.
const ORDER_LIST_DEFAULT_LIMIT = 20;
const ORDER_LIST_MAX_LIMIT = 100;

// Kept in sync with order.validation.js's ADMIN_ORDER_STATUSES /
// ADMIN_PAYMENT_STATUSES — duplicated here (rather than imported) only to
// keep this module's only dependency on order.validation.js at zero;
// both lists mirror the OrderStatus/PaymentStatus Prisma enums (minus
// `draft`, which is never a real order — see below) and validation has
// already rejected anything else before this function is ever called with
// caller-supplied input. re-checked here anyway so a direct/unit-test call
// with a bogus value can't leak into the `where` clause.
const ORDER_LIST_STATUSES = [
  'pending',
  'confirmed',
  'shipped',
  'delivered',
  'cancelled',
  'returned',
];
const ORDER_LIST_PAYMENT_STATUSES = [
  'pending',
  'attempted',
  'processing',
  'paid',
  'failed',
  'cancelled',
  'timeout',
  'unknown',
  'refunded',
  'cod_pending',
];

exports.getAllOrders = async ({
  page = 1,
  limit = ORDER_LIST_DEFAULT_LIMIT,
  status,
  paymentStatus,
  dateFrom,
  dateTo,
  search,
} = {}) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(
    ORDER_LIST_MAX_LIMIT,
    Math.max(1, parseInt(limit, 10) || ORDER_LIST_DEFAULT_LIMIT)
  );
  const skip = (safePage - 1) * safeLimit;

  // A `draft` order is an in-progress cart/checkout-in-flight row (see
  // createDraftOrderService/getUserDraftOrder above), never something a
  // customer actually placed — it has no meaningful payment/shipment
  // state yet, and showing it in an admin order workbench would just be
  // confusing noise. Same treatment getUserOrderHistory already gives the
  // customer-facing list. There's no filter combination that can bring
  // drafts back in: `status` below is only ever honored when it's one of
  // ORDER_LIST_STATUSES, which never includes 'draft'.
  const where = { status: { not: 'draft' } };

  if (status && ORDER_LIST_STATUSES.includes(status)) {
    where.status = status;
  }

  if (paymentStatus && ORDER_LIST_PAYMENT_STATUSES.includes(paymentStatus)) {
    where.paymentStatus = paymentStatus;
  }

  if (dateFrom || dateTo) {
    const createdAt = {};
    if (dateFrom) {
      const from = new Date(dateFrom);
      if (!Number.isNaN(from.getTime())) createdAt.gte = from;
    }
    if (dateTo) {
      // Inclusive of the whole calendar day the caller meant, not just
      // the literal midnight instant `new Date(dateTo)` would parse to.
      const to = new Date(dateTo);
      if (!Number.isNaN(to.getTime())) {
        to.setHours(23, 59, 59, 999);
        createdAt.lte = to;
      }
    }
    if (Object.keys(createdAt).length > 0) where.createdAt = createdAt;
  }

  const trimmedSearch = typeof search === 'string' ? search.trim() : '';
  if (trimmedSearch) {
    const searchConditions = [
      { user: { name: { contains: trimmedSearch, mode: 'insensitive' } } },
      { user: { email: { contains: trimmedSearch, mode: 'insensitive' } } },
    ];
    // Order ids are Mongo ObjectIds (24-char hex) — only attempt an exact
    // id match when the search term is actually shaped like one, so a
    // plain customer-name search doesn't also pointlessly filter on `id`.
    if (/^[a-f0-9]{24}$/i.test(trimmedSearch)) {
      searchConditions.push({ id: trimmedSearch });
    }
    where.AND = [...(where.AND || []), { OR: searchConditions }];
  }

  const [total, ordersRaw] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: safeLimit,
    }),
  ]);

  // Shipment isn't a declared Prisma relation on Order (schema.prisma's
  // Shipment.orderId is a plain unique string, not a `@relation` back to
  // Order), so it can't be `include`d in the query above — batch-fetched
  // separately by orderId and joined in memory instead of firing one
  // query per order (N+1).
  const orderIds = ordersRaw.map((order) => order.id);
  const shipments = orderIds.length
    ? await prisma.shipment.findMany({
        where: { orderId: { in: orderIds } },
        select: { orderId: true, status: true, trackingId: true },
      })
    : [];
  const shipmentByOrderId = new Map(shipments.map((s) => [s.orderId, s]));

  // Deliberately keeps `status` (order status) and `paymentStatus`
  // completely separate fields here, same as everywhere else this shape
  // is produced (getUserOrderHistory, fetchOrderById) — the admin UI must
  // never infer one from the other (e.g. an order sitting at
  // status:'pending' says nothing about whether it was paid for; that's
  // what paymentStatus is for). shipmentStatus is a third, independently
  // sourced field for the same reason.
  const orders = ordersRaw.map((order) => {
    const shipment = shipmentByOrderId.get(order.id);
    return {
      id: order.id,
      user: {
        id: order.userId,
        name: order.user?.name || 'N/A',
        email: order.user?.email || null,
      },
      createdAt: order.createdAt,
      total: order.total,
      subtotal: order.subtotal,
      deliveryCharge: order.deliveryCharge,
      codFee: order.codFee,
      discount: order.discount,
      couponCode: order.couponCode,
      status: order.status,
      paymentStatus: order.paymentStatus,
      shipmentStatus: shipment?.status || null,
      trackingId: shipment?.trackingId || null,
    };
  });

  return {
    orders,
    meta: {
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: total === 0 ? 0 : Math.ceil(total / safeLimit),
    },
  };
};

// GET /api/orders/:id — owner-or-admin order detail. Used both by the
// customer-facing order-confirmation/success page (checkout-architecture.md
// §4.2) and, with the same response shape, by the admin order detail view
// (PHASE 7 — admin needs enough identity/context to act safely on an order:
// see admin panel's orderviewpage.jsx). Both consumers get the same fields;
// nothing here is admin-only, so there is no separate admin variant of this
// query to keep in sync.
//
// user.email/phone were added alongside the pre-existing user.name (never
// replacing it) purely so an admin has real customer identity to work
// with — a name alone isn't enough to act on an order (contact the
// customer, cross-reference against a support ticket, etc.). Existing
// consumers that only ever read order.user.name are unaffected: this is an
// additive field, not a shape change.
//
// `shipment` is a new top-level field, deliberately populated from our own
// persisted Shipment row (a plain read) rather than by live-polling Delhivery
// the way GET /api/shipping/:orderId/track does — this endpoint is read
// many times (every order-detail page view, both customer and admin) and
// must stay cheap/side-effect-free; live tracking stays an explicit,
// on-demand action via the dedicated /track route. Selected explicitly
// (not `include: true`) so `raw` — Delhivery's last unprocessed
// webhook/API payload, kept only for internal debugging (see
// prisma/schema.prisma's comment on Shipment.raw) — never reaches either
// frontend, mirroring shipping.controller.js's toPublicShipment.
exports.fetchOrderById = async (id) => {
  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
        },
      },
      address: true,
      orderItems: {
        include: {
          product: {
            select: {
              name: true,
              category: true,
              voltage: true,
            },
          },
        },
      },
    },
  });

  if (!order) {
    return null;
  }

  const shipment = await prisma.shipment.findUnique({
    where: { orderId: id },
    select: {
      id: true,
      trackingId: true,
      awbNumber: true,
      courierPartner: true,
      status: true,
      paymentMode: true,
      codAmount: true,
      lastLocation: true,
      estimatedDeliveryDate: true,
      lastSyncedAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  return {
    ...sanitizeOrder(order),
    shipment: shipment || null,
  };
};

// Order statuses an order can still be cancelled from — before anything
// has physically shipped. 'shipped'/'delivered'/'returned' all require
// the admin's existing shipment-cancellation flow (POST
// /api/shipping/:orderId/cancel) instead, since a courier may already be
// involved. 'pending' is included for forward-compatibility (no code path
// actually sets it today — every real order moves draft -> confirmed
// directly, see updateOrderAfterPayment/handleCODOrder) but is a harmless
// inclusion if that ever changes. Shared with payment.service.js's
// refundOrderPayment (the admin cancel-and-refund flow for a paid order) —
// exported below rather than duplicated, since that's the same boundary
// for the same reason.
const CANCELLABLE_ORDER_STATUSES = ['pending', 'confirmed'];
exports.CANCELLABLE_ORDER_STATUSES = CANCELLABLE_ORDER_STATUSES;

/**
 * Lets a customer cancel their own order themselves — restricted to COD
 * orders that haven't shipped yet. A paid-online order is deliberately
 * NOT self-cancellable here: refunding one is a real, working capability
 * now (see payment.service.js's refundOrderPayment), but it's
 * admin-triggered, not something this endpoint exposes directly to a
 * customer — the customer is told to contact support, so a human decides
 * whether/when to actually issue the refund rather than any customer
 * being able to trigger one unilaterally. Admins already have a separate,
 * working cancellation path (shipping.service.js's cancelOrderShipment)
 * for orders that need it after a shipment exists.
 */
exports.cancelOrderByCustomer = async (orderId, userId, reason) => {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      userId: true,
      status: true,
      paymentStatus: true,
      orderItems: { select: { productId: true, quantity: true } },
    },
  });

  if (!order) {
    throw new CustomError('Order not found', 404);
  }
  if (order.userId !== userId) {
    throw new CustomError('Not authorized to cancel this order', 403);
  }
  if (order.status === 'cancelled') {
    throw new CustomError('This order is already cancelled', 400);
  }
  if (!CANCELLABLE_ORDER_STATUSES.includes(order.status)) {
    throw new CustomError(
      `This order can no longer be cancelled here (status: '${order.status}') — please contact support.`,
      400
    );
  }
  if (order.paymentStatus !== 'cod_pending') {
    throw new CustomError(
      'This order was already paid online — please contact support to cancel it and arrange a refund.',
      400
    );
  }

  // Best-effort: an order that reached 'confirmed' always had its stock
  // decremented at that same step (see updateOrderAfterPayment/
  // handleCODOrder), so restoring it here is always the correct action
  // for every status this function allows past the checks above.
  await inventoryService.restoreStockForOrder(order.orderItems);

  const updated = await prisma.order.update({
    where: { id: orderId },
    data: { status: 'cancelled' },
  });

  logger.info(
    `[order] Order ${orderId} cancelled by customer ${userId}${reason ? `: ${reason}` : ''}`
  );

  return updated;
};
