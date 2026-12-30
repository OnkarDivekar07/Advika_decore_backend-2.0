// COD switched OFF (the production default — COD_ENABLED unset/false):
// POST /api/payment/cod must refuse NEW COD orders before the COD service
// is ever called. tests/setup/env.js turns COD on for the rest of the suite,
// so this file turns it back off before anything loads src/config/env.js.
process.env.COD_ENABLED = 'false';

const express = require('express');
const request = require('supertest');

jest.mock('@middlewares/authenticate', () =>
  jest.fn((req, res, next) => {
    req.user = { userId: 'user_1', role: 'customer' };
    next();
  })
);

const mockRedis = { incr: jest.fn(), expire: jest.fn() };
jest.mock('@config/redis', () => mockRedis);

jest.mock('@modules/payment/payment.service', () => ({
  handleCODOrder: jest.fn(),
  getGatewayPublicConfig: jest.fn(() => ({ key_id: 'rzp_test' })),
}));

jest.mock('@modules/order/order.service', () => ({
  detectOrderConflicts: jest.fn(),
  detectAddressConflict: jest.fn(),
  detectPricingConflict: jest.fn(),
}));

jest.mock('@config/prisma', () => ({ order: { findFirst: jest.fn(), findUnique: jest.fn() } }));

const paymentService = require('@modules/payment/payment.service');
const paymentRoutes = require('@modules/payment/payment.routes');
const responseMiddleware = require('@middlewares/responseMiddleware');
const errorHandler = require('@middlewares/errorHandler');

const app = express();
app.use(express.json());
app.use(responseMiddleware);
app.use('/api/payment', paymentRoutes);
app.use(errorHandler);

beforeEach(() => {
  mockRedis.incr.mockReset().mockResolvedValue(1);
  mockRedis.expire.mockReset().mockResolvedValue(1);
  paymentService.handleCODOrder.mockReset();
});

describe('COD switched off (COD_ENABLED=false)', () => {
  it('refuses a new COD order with 403 and never reaches the COD service', async () => {
    const res = await request(app)
      .post('/api/payment/cod')
      .send({ orderId: 'order_1', method: 'cod' });

    expect(res.status).toBe(403);
    expect(res.body.message).toBe(
      'Cash on Delivery is not available right now. Please pay online.'
    );
    expect(paymentService.handleCODOrder).not.toHaveBeenCalled();
  });

  it('exposes the flag as off from config', () => {
    expect(require('@config/env').codEnabled).toBe(false);
  });
});
