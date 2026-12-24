// Barrel file for the admin Pricing calculator module.
module.exports = {
  routes: require('./pricing.routes'),
  service: require('./pricing.service'),
  calculator: require('./pricing.calculator'),
};
