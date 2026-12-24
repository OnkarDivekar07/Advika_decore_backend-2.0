// tests/unit/pricing/pricing.repository.test.js
//
// Proves the Pricing repository only ever addresses its two NEW
// collections (pricing_settings, pricing_calculations) — never an existing one.
jest.mock('@config/prisma', () => ({ $runCommandRaw: jest.fn() }));

const prisma = require('@config/prisma');
const repo = require('@modules/pricing/pricing.repository');

const ALLOWED = new Set(['pricing_settings', 'pricing_calculations']);
const COMMAND_KEYS = ['find', 'insert', 'update', 'delete', 'aggregate', 'findAndModify', 'drop', 'count'];

const collectionsTouched = () =>
  prisma.$runCommandRaw.mock.calls.map(([cmd]) => {
    const key = COMMAND_KEYS.find((k) => k in cmd);
    return cmd[key];
  });

beforeEach(() => {
  prisma.$runCommandRaw.mockReset();
  prisma.$runCommandRaw.mockResolvedValue({ cursor: { firstBatch: [] }, n: 1, ok: 1 });
});

it('every operation targets only pricing_settings / pricing_calculations', async () => {
  await repo.getSettingsDoc();
  await repo.saveSettingsDoc({ a: 1 }, 'admin_1');
  await repo.insertCalculation({ productName: 'x', inputs: {}, settings: {}, results: {}, adminId: 'a' });
  await repo.listCalculations();
  await repo.getCalculation('id');
  await repo.deleteCalculation('id');

  const touched = collectionsTouched();
  expect(touched).toHaveLength(6);
  touched.forEach((name) => expect(ALLOWED.has(name)).toBe(true));
});

it('round-trips settings stored as JSON text', async () => {
  prisma.$runCommandRaw.mockResolvedValueOnce({
    cursor: { firstBatch: [{ _id: 'default', settingsJson: '{"tax":{"productGstPct":12}}', updatedAt: 'x' }] },
  });
  const doc = await repo.getSettingsDoc();
  expect(doc.settings.tax.productGstPct).toBe(12);
});

it('reads Extended-JSON numbers in the saved list', async () => {
  prisma.$runCommandRaw.mockResolvedValueOnce({
    cursor: {
      firstBatch: [{ _id: 'u1', productName: 'p', recommendedPrice: { $numberInt: '539' }, unitsPerPack: 60, createdAt: 'x' }],
    },
  });
  const [row] = await repo.listCalculations();
  expect(row.recommendedPrice).toBe(539);
  expect(row.unitsPerPack).toBe(60);
});

it('settings upsert uses a fixed _id so there is only ever one settings document', async () => {
  await repo.saveSettingsDoc({}, null);
  const [cmd] = prisma.$runCommandRaw.mock.calls[0];
  expect(cmd.updates[0].q).toEqual({ _id: 'default' });
  expect(cmd.updates[0].upsert).toBe(true);
});
