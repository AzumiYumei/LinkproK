'use strict';
/** Named error classes so the CLI can exit with a clear message, not a stack. */

class ConfigError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'ConfigError';
  }
}

module.exports = { ConfigError };
