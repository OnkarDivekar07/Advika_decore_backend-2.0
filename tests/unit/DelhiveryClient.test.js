// tests/unit/DelhiveryClient.test.js
//
// Regression coverage for the request shapes confirmed by actually
// creating, tracking, and cancelling a real test shipment against a real
// Delhivery account (see DelhiveryClient.js's file header). Two real bugs
// were caught this way and are guarded here specifically:
//   1. Every request needs an `Accept: application/json` header — without
//      it, /api/p/edit (cancel/update) replies with XML instead of JSON.
//   2. /api/p/edit takes PLAIN form fields directly — unlike
//      /api/cmu/create.json, it does NOT use the `data=<JSON>` wrapper.
const mockFetch = jest.fn();
global.fetch = mockFetch;

const jsonResponse = (body, ok = true, status = 200) => ({
  ok,
  status,
  json: async () => body,
});

beforeEach(() => {
  jest.resetModules();
  mockFetch.mockReset();
  process.env.DELHIVERY_BASE_URL = 'https://track.delhivery.com';
  process.env.DELHIVERY_API_TOKEN = 'test-token';
  process.env.DELHIVERY_WEBHOOK_SECRET = 'test-webhook-secret';
});

const loadClient = () => require('../../src/services/external/DelhiveryClient');

describe('every request', () => {
  it('sends Authorization: Token <token> and Accept: application/json', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ delivery_codes: [] }));
    const client = loadClient();

    await client.checkServiceability({ destinationPincode: '400001' });

    const [, options] = mockFetch.mock.calls[0];
    expect(options.headers.Authorization).toBe('Token test-token');
    expect(options.headers.Accept).toBe('application/json');
  });
});

describe('checkServiceability', () => {
  it('GETs the pin-codes lookup with the destination pincode', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ delivery_codes: [] }));
    const client = loadClient();

    await client.checkServiceability({ destinationPincode: '400001' });

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain('/c/api/pin-codes/json/');
    expect(url).toContain('filter_codes=400001');
    expect(options.method).toBe('GET');
  });

  it('normalizes a recognized entry as serviceable', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        delivery_codes: [{ postal_code: { pin: '400001', cod: 'Y', pre_paid: 'Y' } }],
      })
    );
    const client = loadClient();

    const result = await client.checkServiceability({ destinationPincode: '400001' });

    expect(result).toEqual({
      serviceable: true,
      recognized: true,
      codAvailable: true,
      prepaidAvailable: true,
    });
  });

  it('normalizes an empty delivery_codes array as unrecognized', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ delivery_codes: [] }));
    const client = loadClient();

    const result = await client.checkServiceability({ destinationPincode: '999999' });

    expect(result).toEqual({
      serviceable: false,
      recognized: false,
      codAvailable: false,
    });
  });
});

describe('createShipment', () => {
  it('POSTs form-encoded format=json&data=<JSON> to /api/cmu/create.json', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({ success: true, packages: [{ waybill: 'AWB1', status: 'Success' }] })
    );
    const client = loadClient();

    await client.createShipment({
      order_id: 'order_1',
      payment_mode: 'COD',
      cod_amount: 500,
      pickup_location_name: 'Main Warehouse',
      seller_name: 'Advika Auto',
      consignee: {
        name: 'Jane Doe',
        phone: '9999999999',
        address: '221B Baker Street',
        city: 'Mumbai',
        state: 'Maharashtra',
        pincode: '400001',
      },
      products_desc: 'Mug',
      quantity: 2,
      total_amount: 500,
      weight_kg: 0.6,
    });

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/cmu/create.json');
    expect(options.method).toBe('POST');
    expect(options.headers['Content-Type']).toBe('application/x-www-form-urlencoded');

    const parsedBody = new URLSearchParams(options.body);
    expect(parsedBody.get('format')).toBe('json');
    const data = JSON.parse(parsedBody.get('data'));
    expect(data.pickup_location).toEqual({ name: 'Main Warehouse' });
    expect(data.shipments[0]).toMatchObject({
      name: 'Jane Doe',
      pin: '400001',
      order: 'order_1',
      payment_mode: 'COD',
      cod_amount: 500,
      // Grams, not kilograms.
      weight: 600,
    });
  });

  // Regression: a "+91XXXXXXXXXX" phone was accepted but silently dropped by
  // Delhivery (empty Consignee.Telephone1, blank "Phone:" on the label).
  it.each([
    ['+919876543210', '9876543210'],
    ['+91 98765 43210', '9876543210'],
    ['919876543210', '9876543210'],
    ['09876543210', '9876543210'],
    ['9876543210', '9876543210'],
  ])('sends phone %p to Delhivery as the 10-digit %p', async (stored, sent) => {
    mockFetch.mockResolvedValue(
      jsonResponse({ success: true, packages: [{ waybill: 'AWB1', status: 'Success' }] })
    );
    const client = loadClient();

    await client.createShipment({
      order_id: 'order_1',
      payment_mode: 'PREPAID',
      pickup_location_name: 'Main Warehouse',
      consignee: {
        name: 'Jane Doe',
        phone: stored,
        address: '221B Baker Street',
        city: 'Mumbai',
        state: 'Maharashtra',
        pincode: '400001',
      },
      quantity: 1,
      total_amount: 100,
      weight_kg: 0.5,
    });

    const [, options] = mockFetch.mock.calls[0];
    const data = JSON.parse(new URLSearchParams(options.body).get('data'));
    expect(data.shipments[0].phone).toBe(sent);
  });
});

describe('trackShipment', () => {
  it('GETs the packages endpoint with the waybill', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ ShipmentData: [] }));
    const client = loadClient();

    await client.trackShipment('AWB123');

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/packages/json/');
    expect(url).toContain('waybill=AWB123');
    expect(options.method).toBe('GET');
  });
});

describe('trackShipments', () => {
  it('asks for several waybills in one comma-separated call', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ ShipmentData: [] }));
    const client = loadClient();

    await client.trackShipments(['AWB1', 'AWB2']);

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/packages/json/');
    expect(url).toContain('waybill=AWB1,AWB2');
    expect(options.method).toBe('GET');
  });
});

describe('cancelShipment', () => {
  it('POSTs PLAIN form fields (no data= wrapper) to /api/p/edit', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({ status: true, waybill: 'AWB123', remark: 'Shipment has been cancelled.' })
    );
    const client = loadClient();

    const result = await client.cancelShipment('AWB123');

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/p/edit');
    expect(options.method).toBe('POST');
    const parsedBody = new URLSearchParams(options.body);
    expect(parsedBody.get('waybill')).toBe('AWB123');
    expect(parsedBody.get('cancellation')).toBe('true');
    // Regression guard: this endpoint does NOT use create-shipment's
    // data=<JSON> wrapper.
    expect(parsedBody.get('data')).toBeNull();
    expect(result).toEqual({
      status: true,
      waybill: 'AWB123',
      remark: 'Shipment has been cancelled.',
    });
  });

  it('resolves with status:false (not a thrown error) when Delhivery declines', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ status: false, waybill: 'AWB123' }));
    const client = loadClient();

    const result = await client.cancelShipment('AWB123');

    expect(result.status).toBe(false);
  });
});

describe('updateShipment', () => {
  it('POSTs plain form fields merging the waybill with the given updates', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ status: true }));
    const client = loadClient();

    await client.updateShipment('AWB123', { phone: '8888888888' });

    const [, options] = mockFetch.mock.calls[0];
    const parsedBody = new URLSearchParams(options.body);
    expect(parsedBody.get('waybill')).toBe('AWB123');
    expect(parsedBody.get('phone')).toBe('8888888888');
    expect(parsedBody.get('data')).toBeNull();
  });
});

describe('verifyWebhookSignature', () => {
  it('rejects when DELHIVERY_WEBHOOK_SECRET is not set', () => {
    delete process.env.DELHIVERY_WEBHOOK_SECRET;
    const client = loadClient();

    expect(client.verifyWebhookSignature('raw-body', 'any-signature')).toBe(false);
  });

  it('accepts a correctly-signed payload and rejects a tampered one', () => {
    const client = loadClient();
    const crypto = require('crypto');
    const rawBody = 'raw-body-content';
    const goodSignature = crypto
      .createHmac('sha256', 'test-webhook-secret')
      .update(rawBody)
      .digest('hex');

    expect(client.verifyWebhookSignature(rawBody, goodSignature)).toBe(true);
    expect(client.verifyWebhookSignature(rawBody, 'wrong-signature')).toBe(false);
  });
});

describe('createPickupRequest', () => {
  it('POSTs a JSON body to /fm/request/new/', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ pickup_id: 1 }));
    const client = loadClient();

    await client.createPickupRequest({
      pickupLocationName: 'ADVIKA AUTO B2C',
      pickupDate: '2030-01-15',
      pickupTime: '11:00:00',
      expectedPackageCount: 2,
    });

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toBe('https://track.delhivery.com/fm/request/new/');
    expect(options.method).toBe('POST');
    expect(options.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(options.body)).toEqual({
      pickup_location: 'ADVIKA AUTO B2C',
      pickup_date: '2030-01-15',
      pickup_time: '11:00:00',
      expected_package_count: 2,
    });
  });
});

describe('getPackingSlip', () => {
  it('GETs the packing slip as a PDF for the waybill', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ packages: [] }));
    const client = loadClient();

    await client.getPackingSlip('AWB 1/2');

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toBe(
      'https://track.delhivery.com/api/p/packing_slip?wbns=AWB%201%2F2&pdf=true'
    );
    expect(options.method).toBe('GET');
  });
});

describe('getShippingCharges', () => {
  const parse = (url) => new URL(url).searchParams;

  it('GETs the invoice-charges quote for a COD parcel', async () => {
    mockFetch.mockResolvedValue(jsonResponse([{ total_amount: 85.09 }]));
    const client = loadClient();

    await client.getShippingCharges({
      originPincode: '412219',
      destinationPincode: '400001',
      weightGrams: 499.6,
      paymentMode: 'COD',
      codAmount: 189,
    });

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/kinko/v1/invoice/charges/.json?');
    expect(options.method).toBe('GET');
    const q = parse(url);
    expect(Object.fromEntries(q)).toEqual({
      md: 'S',
      ss: 'Delivered',
      o_pin: '412219',
      d_pin: '400001',
      cgm: '500',
      pt: 'COD',
      cod: '189',
    });
  });

  it('sends a prepaid parcel as Pre-paid with no COD amount', async () => {
    mockFetch.mockResolvedValue(jsonResponse([{ total_amount: 45 }]));
    const client = loadClient();

    await client.getShippingCharges({
      originPincode: '412219',
      destinationPincode: '400001',
      weightGrams: 250,
      paymentMode: 'PREPAID',
      codAmount: 189,
    });

    const q = parse(mockFetch.mock.calls[0][0]);
    expect(q.get('pt')).toBe('Pre-paid');
    expect(q.get('cod')).toBe('0');
  });
});
