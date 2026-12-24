// tests/integration/pricing/pricing.routes.test.js
//
// Admin Pricing calculator routes. The repository (the only DB access) and
// the Delhivery client are mocked, so this proves: admin-only access,
// input validation, and that settings/calculations go to the NEW
// collections' repository only.
const express = require('express');
const request = require('supertest');

jest.mock('@middlewares/authenticate', () =>
  jest.fn((req, res, next) => {
    req.user = {
      userId: req.headers['x-user-id'] || 'admin_1',
      role: req.headers['x-role'] || 'customer',
    };
    next();
  })
);

jest.mock('@modules/pricing/pricing.repository', () => ({
  getSettingsDoc: jest.fn(),
  saveSettingsDoc: jest.fn(),
  insertCalculation: jest.fn(),
  listCalculations: jest.fn(),
  getCalculation: jest.fn(),
  deleteCalculation: jest.fn(),
}));

jest.mock('../../../src/services/external/DelhiveryClient', () => ({
  getShippingCharges: jest.fn(),
}));

const repository = require('@modules/pricing/pricing.repository');
const delhiveryClient = require('../../../src/services/external/DelhiveryClient');
const pricingRoutes = require('@modules/pricing').routes;
const responseMiddleware = require('@middlewares/responseMiddleware');
const errorHandler = require('@middlewares/errorHandler');

const app = express();
app.use(express.json());
app.use(responseMiddleware);
app.use('/api/admin/pricing', pricingRoutes);
app.use(errorHandler);

const ADMIN = { 'x-role': 'admin' };
const inputs = {
  productName: 'Capsule light 60',
  buyingPrice: 4.6,
  unitWeightGrams: 5.9,
  unitsPerPack: 60,
  packingMaterialPerOrder: 10,
  target: { type: 'profit', value: 50 },
};

beforeEach(() => {
  Object.values(repository).forEach((fn) => fn.mockReset());
  delhiveryClient.getShippingCharges.mockReset();
  repository.getSettingsDoc.mockResolvedValue(null);
});

describe('admin-only', () => {
  it.each([
    ['get', '/settings'],
    ['put', '/settings'],
    ['post', '/settings/reset'],
    ['post', '/calculate'],
    ['post', '/live-rate'],
    ['get', '/calculations'],
    ['post', '/calculations'],
    ['get', '/calculations/3f2b6a52-3c1e-4b8e-9a3d-1f2e3d4c5b6a'],
    ['delete', '/calculations/3f2b6a52-3c1e-4b8e-9a3d-1f2e3d4c5b6a'],
  ])('%s %s rejects a non-admin with 403 and touches nothing', async (method, path) => {
    const res = await request(app)[method](`/api/admin/pricing${path}`).set('x-role', 'customer').send({});
    expect(res.status).toBe(403);
    Object.values(repository).forEach((fn) => expect(fn).not.toHaveBeenCalled());
    expect(delhiveryClient.getShippingCharges).not.toHaveBeenCalled();
  });
});

describe('settings', () => {
  it('returns defaults when nothing is saved yet', async () => {
    const res = await request(app).get('/api/admin/pricing/settings').set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.data.isDefault).toBe(true);
    expect(res.body.data.settings.delivery.freeDeliveryThreshold).toBe(499);
    expect(res.body.data.settings.delivery.codFee).toBe(40);
  });

  it('saves merged settings to the pricing_settings repository', async () => {
    repository.saveSettingsDoc.mockResolvedValue({ updatedAt: '2026-12-24T00:00:00.000Z' });
    const res = await request(app)
      .put('/api/admin/pricing/settings')
      .set(ADMIN)
      .send({ settings: { tax: { productGstPct: 12 } } });
    expect(res.status).toBe(200);
    const [saved, adminId] = repository.saveSettingsDoc.mock.calls[0];
    expect(saved.tax.productGstPct).toBe(12);
    expect(saved.tax.gatewayFeePct).toBe(2);
    expect(adminId).toBe('admin_1');
  });

  it.each([
    [{ tax: { productGstPct: -1 } }],
    [{ tax: { productGstPct: 150 } }],
    [{ returns: { rtoRatePct: 100 } }],
    [{ returns: { rtoMode: 'weird' } }],
    [{ delivery: { rateCard: { slabs: [] } } }],
    [{ fixed: { lines: [{ name: 'X', amount: -5 }] } }],
    [{ fixed: { expectedOrdersPerMonth: 0 } }],
  ])('rejects invalid settings %j with 422', async (settings) => {
    const res = await request(app).put('/api/admin/pricing/settings').set(ADMIN).send({ settings });
    expect(res.status).toBe(422);
    expect(repository.saveSettingsDoc).not.toHaveBeenCalled();
  });
});

describe('calculate', () => {
  it('returns a recommended price that meets the target', async () => {
    const res = await request(app).post('/api/admin/pricing/calculate').set(ADMIN).send({ inputs });
    expect(res.status).toBe(200);
    const r = res.body.data.results;
    expect(r.recommendedPrice % 10).toBe(9);
    expect(r.atRecommended.blendedProfit).toBeGreaterThanOrEqual(50);
    expect(repository.insertCalculation).not.toHaveBeenCalled(); // calculate never saves
  });

  it('uses unsaved settings from the request when given', async () => {
    const res = await request(app)
      .post('/api/admin/pricing/calculate')
      .set(ADMIN)
      .send({ inputs, settings: { rounding: { ending: 0 } } });
    expect(res.status).toBe(200);
    expect(res.body.data.results.recommendedPrice % 10).toBe(0);
  });

  it.each([
    [{ ...inputs, unitsPerPack: 0 }],
    [{ ...inputs, unitWeightGrams: 0 }],
    [{ ...inputs, buyingPrice: -1 }],
    [{ ...inputs, target: { type: 'margin', value: 100 } }],
    [{ ...inputs, target: { type: 'nope', value: 5 } }],
  ])('rejects invalid inputs with 422', async (bad) => {
    const res = await request(app).post('/api/admin/pricing/calculate').set(ADMIN).send({ inputs: bad });
    expect(res.status).toBe(422);
  });
});

describe('saved calculations', () => {
  it('saves inputs + settings snapshot + results', async () => {
    repository.insertCalculation.mockResolvedValue({ id: 'abc', createdAt: '2026-12-24T00:00:00.000Z' });
    const res = await request(app).post('/api/admin/pricing/calculations').set(ADMIN).send({ inputs });
    expect(res.status).toBe(200);
    const arg = repository.insertCalculation.mock.calls[0][0];
    expect(arg.productName).toBe('Capsule light 60');
    expect(arg.settings.delivery.freeDeliveryThreshold).toBe(499);
    expect(arg.results.recommendedPrice).toBe(res.body.data.results.recommendedPrice);
    expect(arg.adminId).toBe('admin_1');
  });

  it('lists and deletes', async () => {
    repository.listCalculations.mockResolvedValue([{ id: 'a', productName: 'x' }]);
    const list = await request(app).get('/api/admin/pricing/calculations').set(ADMIN);
    expect(list.body.data).toHaveLength(1);

    repository.deleteCalculation.mockResolvedValue(true);
    const del = await request(app)
      .delete('/api/admin/pricing/calculations/3f2b6a52-3c1e-4b8e-9a3d-1f2e3d4c5b6a')
      .set(ADMIN);
    expect(del.status).toBe(200);
  });

  it('404s an unknown calculation', async () => {
    repository.getCalculation.mockResolvedValue(null);
    const res = await request(app)
      .get('/api/admin/pricing/calculations/3f2b6a52-3c1e-4b8e-9a3d-1f2e3d4c5b6a')
      .set(ADMIN);
    expect(res.status).toBe(404);
  });
});

describe('live Delhivery rate (read-only)', () => {
  const OLD = process.env.DELHIVERY_PICKUP_PINCODE;
  afterAll(() => {
    process.env.DELHIVERY_PICKUP_PINCODE = OLD;
  });

  it('returns prepaid and COD rates before GST', async () => {
    process.env.DELHIVERY_PICKUP_PINCODE = '411001';
    delhiveryClient.getShippingCharges.mockImplementation(async ({ paymentMode }) => [
      paymentMode === 'COD'
        ? { total_amount: 100.3, tax_data: { IGST: 15.3 } }
        : { total_amount: 59, tax_data: { IGST: 9 } },
    ]);
    const res = await request(app)
      .post('/api/admin/pricing/live-rate')
      .set(ADMIN)
      .send({ destinationPincode: '400001', weightGrams: 384, codAmount: 539 });
    expect(res.status).toBe(200);
    expect(res.body.data.prepaid).toBe(50);
    expect(res.body.data.cod).toBe(85);
  });

  it('reports a Delhivery failure without crashing (rate card stays in use)', async () => {
    process.env.DELHIVERY_PICKUP_PINCODE = '411001';
    delhiveryClient.getShippingCharges.mockRejectedValue(Object.assign(new Error('down'), { statusCode: 500 }));
    const res = await request(app)
      .post('/api/admin/pricing/live-rate')
      .set(ADMIN)
      .send({ destinationPincode: '400001', weightGrams: 384 });
    expect(res.status).toBe(503);
  });

  it('rejects a bad pincode', async () => {
    const res = await request(app)
      .post('/api/admin/pricing/live-rate')
      .set(ADMIN)
      .send({ destinationPincode: '12', weightGrams: 384 });
    expect(res.status).toBe(422);
  });
});
