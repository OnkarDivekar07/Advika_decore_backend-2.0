const {
  ZONES,
  computeWeightGrams,
  resolveZone,
  tariffBeforeGst,
  calculateSpeedPostCharge,
} = require('../../../src/constants/speedPost');

const item = (weightKg, quantity = 1) => ({ quantity, product: { weightKg } });
const VARVAND = { pincode: '412215', state: 'Maharashtra' };
const PUNE = { pincode: '411001', state: 'Maharashtra' };
const NAGPUR = { pincode: '440001', state: 'Maharashtra' };
const DELHI = { pincode: '110001', state: 'Delhi' };

describe('speedPost — weight', () => {
  it('sums weightKg × quantity in grams', () => {
    expect(computeWeightGrams([item(0.25, 2), item(1.2)])).toBe(1700);
  });
  it('uses 50 g per unit when a product has no weight set', () => {
    expect(computeWeightGrams([{ quantity: 3, product: {} }])).toBe(150);
  });
  it('does not let float noise cross a slab boundary', () => {
    expect(computeWeightGrams([item(0.1), item(0.2), item(0.2)])).toBe(500);
  });
});

describe('speedPost — zone (booked at Varvand 412215, Maharashtra)', () => {
  it('Varvand (412215) is Local', () => {
    expect(resolveZone(VARVAND)).toBe(ZONES.LOCAL);
  });
  it('Pune city (411xxx) and nearby 412xxx pincodes are Within State, not Local', () => {
    expect(resolveZone(PUNE)).toBe(ZONES.WITHIN_STATE);
    expect(resolveZone({ pincode: '412219' })).toBe(ZONES.WITHIN_STATE);
  });
  it('rest of Maharashtra (pincodes 40–44) is Within State', () => {
    expect(resolveZone(NAGPUR)).toBe(ZONES.WITHIN_STATE);
    expect(resolveZone({ pincode: '412105' })).toBe(ZONES.WITHIN_STATE); // Pune district, outside city
    expect(resolveZone({ pincode: '400001' })).toBe(ZONES.WITHIN_STATE); // Mumbai
    expect(resolveZone({ pincode: '431001' })).toBe(ZONES.WITHIN_STATE); // Aurangabad
  });
  it('Goa (403xxx) is Other States even though it sits in the 40 range', () => {
    expect(resolveZone({ pincode: '403001' })).toBe(ZONES.OTHER_STATES);
  });
  it('ignores the typed state — only the pincode decides', () => {
    expect(resolveZone({ pincode: '110001', state: 'Maharashtra' })).toBe(ZONES.OTHER_STATES);
    expect(resolveZone({ pincode: '440001', state: 'Maharastra' })).toBe(ZONES.WITHIN_STATE);
    expect(resolveZone({ pincode: '412215', state: 'Delhi' })).toBe(ZONES.LOCAL);
  });
  it('a malformed pincode uses the Other States rate', () => {
    expect(resolveZone({ pincode: '4110' })).toBe(ZONES.OTHER_STATES);
    expect(resolveZone({ pincode: 'abc411' })).toBe(ZONES.OTHER_STATES);
  });
  it('other states — and a missing address — use the Other States rate', () => {
    expect(resolveZone(DELHI)).toBe(ZONES.OTHER_STATES);
    expect(resolveZone(null)).toBe(ZONES.OTHER_STATES);
  });
});

describe('speedPost — official retail tariff (before GST)', () => {
  it.each([
    [500, 'local', 28],
    [501, 'local', 48],
    [1000, 'withinState', 101],
    [1001, 'withinState', 130],
    [5000, 'otherStates', 686],
    [5001, 'otherStates', 806], // 686 + 1 × 120
    [7000, 'withinState', 481], // 361 + 2 × 60
    [6500, 'local', 244], // 174 + 2 × 35
  ])('%i g, %s → ₹%i', (grams, zone, expected) => {
    expect(tariffBeforeGst(grams, zone)).toBe(expected);
  });
});

describe('calculateSpeedPostCharge — GST included, rounded up, 50 g packaging added', () => {
  it('4.9 kg (+50 g box) to another state = ceil(686 × 1.18) = ₹810', () => {
    expect(calculateSpeedPostCharge({ items: [item(4.9)], address: DELHI })).toBe(810);
  });
  it('4.9 kg (+50 g box) within Maharashtra = ceil(361 × 1.18) = ₹426', () => {
    expect(calculateSpeedPostCharge({ items: [item(4.9)], address: NAGPUR })).toBe(426);
  });
  it('26 × 5.9 g capsules (153 g + 50 g box) in Varvand = ceil(28 × 1.18) = ₹34', () => {
    expect(calculateSpeedPostCharge({ items: [item(0.0059, 26)], address: VARVAND })).toBe(34);
  });
  it('the same parcel to Pune city is Within State = ceil(76 × 1.18) = ₹90', () => {
    expect(calculateSpeedPostCharge({ items: [item(0.0059, 26)], address: PUNE })).toBe(90);
  });
  it('packaging can push a parcel into the next slab (480 g + 50 g → 1 kg slab)', () => {
    expect(calculateSpeedPostCharge({ items: [item(0.48)], address: NAGPUR })).toBe(120); // ceil(101 × 1.18)
  });
  it('an empty order has no delivery charge (no packaging on nothing)', () => {
    expect(calculateSpeedPostCharge({ items: [], address: VARVAND })).toBe(0);
  });
});
