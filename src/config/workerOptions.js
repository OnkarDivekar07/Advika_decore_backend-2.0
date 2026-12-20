// Shared BullMQ Worker options that cut idle Redis traffic.
//
// Production Redis is Upstash, which bills (and on the free tier, hard-caps)
// per command. With BullMQ's defaults, the six always-on workers in
// src/jobs/workers/ burned through Upstash's 500k free commands in ~16 hours
// with zero customers, because each idle worker re-polls every few seconds.
//
// - drainDelay: seconds an idle worker blocks waiting for a job before
//   looping again (BullMQ default 5). A newly added job still wakes the
//   worker immediately via BullMQ's marker key, so this does NOT delay job
//   pickup; it only makes the empty-queue loop run 12x less often.
// - stalledInterval: ms between checks for jobs whose worker died mid-job
//   (BullMQ default 30000). 5 minutes is plenty for this app's jobs (cart
//   clears, notifications, image processing, reconciliation sweeps that
//   themselves run every 2-5 minutes) and is 10x fewer checks.
module.exports = {
  drainDelay: 60,
  stalledInterval: 5 * 60 * 1000,
};
