// src/modules/pricing/pricing.repository.js
//
// The ONLY place the Pricing calculator touches MongoDB, and it only ever
// reads/writes its own two NEW collections:
//   - pricing_settings      (one document, _id "default")
//   - pricing_calculations  (saved calculations)
//
// Uses prisma.$runCommandRaw (the shared Prisma client, imported read-only)
// so no change to prisma/schema.prisma is needed. Nested data is stored as
// a JSON string and dates as ISO strings, so nothing depends on how Prisma
// serialises Extended JSON values coming back from raw commands.
const crypto = require('crypto');
const prisma = require('@config/prisma');

const SETTINGS_COLLECTION = 'pricing_settings';
const CALCULATIONS_COLLECTION = 'pricing_calculations';
const SETTINGS_ID = 'default';

/** Undo Extended-JSON number wrappers ({ $numberInt: "5" } etc.), if any. */
function toNumber(v) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object') {
    const raw = v.$numberInt ?? v.$numberDouble ?? v.$numberLong ?? v.$numberDecimal;
    if (raw !== undefined) return Number(raw);
  }
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function parseJson(text, fallback = null) {
  if (typeof text !== 'string') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

exports.getSettingsDoc = async () => {
  const result = await prisma.$runCommandRaw({
    find: SETTINGS_COLLECTION,
    filter: { _id: SETTINGS_ID },
    limit: 1,
  });
  const doc = result?.cursor?.firstBatch?.[0];
  if (!doc) return null;
  return {
    settings: parseJson(doc.settingsJson),
    updatedAt: doc.updatedAt || null,
    updatedBy: doc.updatedBy || null,
  };
};

exports.saveSettingsDoc = async (settings, adminId) => {
  const updatedAt = new Date().toISOString();
  await prisma.$runCommandRaw({
    update: SETTINGS_COLLECTION,
    updates: [
      {
        q: { _id: SETTINGS_ID },
        u: {
          $set: {
            settingsJson: JSON.stringify(settings),
            updatedAt,
            updatedBy: adminId ? String(adminId) : null,
          },
        },
        upsert: true,
      },
    ],
  });
  return { updatedAt };
};

exports.insertCalculation = async ({ productName, inputs, settings, results, liveRates, adminId }) => {
  const doc = {
    _id: crypto.randomUUID(),
    productName: String(productName || '').slice(0, 200),
    recommendedPrice: results?.recommendedPrice ?? null,
    unitsPerPack: inputs?.unitsPerPack ?? null,
    createdAt: new Date().toISOString(),
    createdBy: adminId ? String(adminId) : null,
    inputsJson: JSON.stringify(inputs ?? {}),
    settingsJson: JSON.stringify(settings ?? {}),
    resultsJson: JSON.stringify(results ?? {}),
    liveRatesJson: JSON.stringify(liveRates ?? null),
  };
  await prisma.$runCommandRaw({ insert: CALCULATIONS_COLLECTION, documents: [doc] });
  return { id: doc._id, createdAt: doc.createdAt };
};

exports.listCalculations = async (limit = 50) => {
  const result = await prisma.$runCommandRaw({
    find: CALCULATIONS_COLLECTION,
    filter: {},
    sort: { createdAt: -1 },
    limit,
    projection: { productName: 1, recommendedPrice: 1, unitsPerPack: 1, createdAt: 1 },
  });
  return (result?.cursor?.firstBatch || []).map((d) => ({
    id: typeof d._id === 'string' ? d._id : String(d._id?.$oid ?? d._id),
    productName: d.productName || '',
    recommendedPrice: toNumber(d.recommendedPrice),
    unitsPerPack: toNumber(d.unitsPerPack),
    createdAt: d.createdAt || null,
  }));
};

exports.getCalculation = async (id) => {
  const result = await prisma.$runCommandRaw({
    find: CALCULATIONS_COLLECTION,
    filter: { _id: String(id) },
    limit: 1,
  });
  const d = result?.cursor?.firstBatch?.[0];
  if (!d) return null;
  return {
    id: d._id,
    productName: d.productName || '',
    createdAt: d.createdAt || null,
    inputs: parseJson(d.inputsJson, {}),
    settings: parseJson(d.settingsJson, {}),
    results: parseJson(d.resultsJson, {}),
    liveRates: parseJson(d.liveRatesJson, null),
  };
};

exports.deleteCalculation = async (id) => {
  const result = await prisma.$runCommandRaw({
    delete: CALCULATIONS_COLLECTION,
    deletes: [{ q: { _id: String(id) }, limit: 1 }],
  });
  return (toNumber(result?.n) ?? 0) > 0;
};

exports.COLLECTIONS = { SETTINGS_COLLECTION, CALCULATIONS_COLLECTION };
