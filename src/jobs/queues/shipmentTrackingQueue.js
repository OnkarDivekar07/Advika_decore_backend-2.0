// src/jobs/queues/shipmentTrackingQueue.js
const { Queue } = require('bullmq');
const connection = require('@config/redis');

const shipmentTrackingQueue = new Queue('shipment-tracking-queue', {
  connection,
});

module.exports = shipmentTrackingQueue;
