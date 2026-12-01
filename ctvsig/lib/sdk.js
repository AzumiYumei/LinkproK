'use strict';
/**
 * Single entry to the identity engine: everything ctvsig knows about
 * synthetic users comes from the standalone `geoidentity` SDK package.
 *
 * Resolution order:
 *   1. the installed package (package.json declares `file:../geoidentity-sdk`),
 *   2. the sibling source tree, so a fresh clone runs without npm install.
 */
let sdk;
try {
  sdk = require('geoidentity');
} catch {
  // eslint-disable-next-line global-require
  sdk = require('../../geoidentity-sdk');
}
module.exports = sdk;
