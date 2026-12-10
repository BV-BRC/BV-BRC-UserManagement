/*
 * Wire the bv-brc-auth library to this service's configuration.
 *
 * The token implementation lives in bv-brc-auth, which reads no config of its
 * own. This module is the single seam where p3_user's nconf values become the
 * library's options. Keeping it in one place means the realm map, token
 * durations, issuer and signing key cannot drift between the code that mints
 * tokens and the code that validates them.
 */

var fs = require('fs')
var path = require('path')
var debug = require('debug')('app')
var config = require('./config')
var auth = require('bv-brc-auth')

/*
 * Resolve signing_PEM against this service's root. The old generateToken.js
 * did this against its own __dirname, which was the same directory; now that
 * the generator lives in node_modules, the path must be resolved here or
 * private.pem would be looked up inside the dependency.
 */
var pemPath = config.get('signing_PEM')
if (pemPath && pemPath.charAt(0) !== '/') {
  pemPath = path.join(__dirname, pemPath)
}

var signingKey
try {
  signingKey = fs.readFileSync(pemPath)
  debug('Found Signing Private Key File')
} catch (err) {
  // Fail at startup with the path in the message. The previous module left
  // SigningPEM undefined here and failed later at SigningPEM.toString() on
  // the first login, which surfaced as an unexplained 500.
  throw new Error('Cannot read signing_PEM at ' + pemPath + ': ' + err.message)
}

var signingSubjectURL = config.get('signingSubjectURL')
var realmMap = config.get('realm_map') || {}

var generateToken = auth.createTokenGenerator({
  signingKey: signingKey,
  signingSubjectURL: signingSubjectURL,
  realmMap: realmMap,
  durations: {
    user: config.get('userTokenDuration'),
    service: config.get('serviceTokenDuration')
  }
})

var tokenMiddleware = auth.createTokenMiddleware({
  signingSubjectURL: signingSubjectURL,
  realms: Object.keys(realmMap).map(function (k) { return realmMap[k] })
})

module.exports = {
  validateToken: auth.validateToken,
  generateToken: generateToken,
  tokenMiddleware: tokenMiddleware
}