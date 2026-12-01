const { isIP } = require('node:net');
const { createCustomerDevelopmentHandler } = require('../lib/customer-development');

function createOnlineCustomerDevelopmentHandler({ env = process.env, fetchImpl = fetch } = {}) {
  const trialAddresses = new Set((env.CUSTOMER_DEV_TRIAL_IPS || '').split(',').map(ip => ip.trim()).filter(isIP));
  return createCustomerDevelopmentHandler({
    env,
    fetchImpl,
    // Vercel provides the network address. The GitHub Pages origin alone is not access control.
    authorizeOnline: req => trialAddresses.has(req.headers['x-vercel-forwarded-for']),
    contactBatchLimit: 20
  });
}

module.exports = createOnlineCustomerDevelopmentHandler();
module.exports.createOnlineCustomerDevelopmentHandler = createOnlineCustomerDevelopmentHandler;
