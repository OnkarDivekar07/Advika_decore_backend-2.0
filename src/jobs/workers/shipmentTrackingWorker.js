// src/jobs/workers/shipmentTrackingWorker.js
//
// Processes the repeating 'sweep' job (see jobs/index.js) that calls
// shipping.service.js's syncActiveShipments: asks Delhivery for the latest
// status of every shipment that isn't delivered/returned/cancelled yet and
// updates the order — including marking a delivered COD order paid.
// Delhivery's push webhook isn't enabled for this account, so without this
// an order only updated when someone opened its tracking page.
const { Worker } = require('bullmq');
const connection = require('@config/redis');
const workerOptions = require('@config/workerOptions');
const logger = require('@config/logger');
const shippingService = require('@modules/shipping/shipping.service');

const shipmentTrackingWorker = new Worker(
  'shipment-tracking-queue',
  async () => {
    const results = await shippingService.syncActiveShipments();
    if (results.checked > 0) {
      logger.info('Shipment tracking sweep checked active shipments', results);
    }
    return results;
  },
  { connection, ...workerOptions }
);

shipmentTrackingWorker.on('failed', (job, err) => {
  logger.error(`Shipment tracking sweep failed [${job.id}]: ${err.message}`, {
    stack: err.stack,
  });
});

shipmentTrackingWorker.on('error', (err) => {
  logger.error(`Worker-level error: ${err.message}`, { stack: err.stack });
});

module.exports = shipmentTrackingWorker;
