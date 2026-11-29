// Vercel serverless entry point: the same SWIFT-POS API and web app as the local server.
module.exports = require('../src/server.js').handler;
