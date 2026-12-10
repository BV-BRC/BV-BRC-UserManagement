/*
 * The seam between p3_user's config and the bv-brc-auth library.
 *
 * The token implementation moved to bv-brc-auth, which reads no config. That
 * makes auth.js the place where a misconfiguration can now hide: a realm_map
 * that does not reach the generator mints `un=alice@undefined` tokens, and a
 * realm list that does not reach the middleware rejects valid users. These
 * tests drive the real wiring end-to-end -- mint with auth.generateToken,
 * validate through auth.tokenMiddleware against a loopback signer -- rather
 * than re-implementing either side's logic.
 */

var test = require('node:test')
var assert = require('node:assert')
var fs = require('fs')
var os = require('os')
var path = require('path')
var http = require('http')
var crypto = require('crypto')

var keydir = fs.mkdtempSync(path.join(os.tmpdir(), 'p3user-auth-keys-'))
var pair = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
})
var privPath = path.join(keydir, 'private.pem')
var pubPath = path.join(keydir, 'public.pem')
fs.writeFileSync(privPath, pair.privateKey)
fs.writeFileSync(pubPath, pair.publicKey)

var auth
var issuer
var server

function fieldOf (token, name) {
  var hit = token.split('|').filter(function (p) { return p.indexOf(name + '=') === 0 })[0]
  return hit ? hit.slice(name.length + 1) : undefined
}

/*
 * Run the middleware and capture every next() call. The invalid-realm path
 * used to call next(err) and then fall through to next(), so counting calls
 * is what distinguishes the fix from a double-next regression.
 */
function runMiddleware (token) {
  return new Promise(function (resolve) {
    var calls = []
    var req = { headers: {} }
    if (token) { req.headers.authorization = token }
    auth.tokenMiddleware(req, {}, function (err) {
      calls.push(err)
      setImmediate(function () { resolve({ req: req, calls: calls }) })
    })
  })
}

test.before(async function () {
  await new Promise(function (resolve) {
    server = http.createServer(function (req, res) {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ pubkey: pair.publicKey }))
    })
    server.listen(0, '127.0.0.1', resolve)
  })
  issuer = 'http://127.0.0.1:' + server.address().port + '/public_key'

  // Must precede require('../../config') and require('../../auth').
  require('../helpers/config')({
    signing_PEM: privPath,
    signing_public_PEM: pubPath,
    signingSubjectURL: issuer
  })

  auth = require('../../auth')
})

test.after(async function () {
  await new Promise(function (resolve) { server.close(resolve) })
  fs.rmSync(keydir, { recursive: true, force: true })
})

test('config realm_map reaches the token generator', function () {
  var good = auth.generateToken({ id: 'alice', source: 'bvbrc', roles: [] }, 'user')
  var bad = auth.generateToken({ id: 'alice', source: 'maage', roles: [] }, 'user')

  assert.strictEqual(fieldOf(good, 'un'), 'alice@bvbrc')
  assert.strictEqual(fieldOf(bad, 'un'), 'alice@undefined',
    'an unmapped source must still produce the garbage realm, not a default')
})

test('config signingSubjectURL reaches the token generator', function () {
  var token = auth.generateToken({ id: 'alice', source: 'bvbrc', roles: [] }, 'user')
  assert.strictEqual(fieldOf(token, 'SigningSubject'), issuer)
})

test('config token durations reach the token generator', function () {
  var before = Math.floor(Date.now() / 1000)
  var userToken = auth.generateToken({ id: 'alice', source: 'bvbrc', roles: [] }, 'user')
  var serviceToken = auth.generateToken({ id: 'alice', source: 'bvbrc', roles: [] }, 'service')
  var after = Math.floor(Date.now() / 1000)

  var userExp = Number(fieldOf(userToken, 'expiry'))
  var serviceExp = Number(fieldOf(serviceToken, 'expiry'))

  assert.ok(userExp >= before + 24 * 3600 && userExp <= after + 24 * 3600)
  assert.ok(serviceExp >= before + 744 * 3600 && serviceExp <= after + 744 * 3600)
})

test('middleware accepts a token whose realm is in config realm_map', async function () {
  var token = auth.generateToken({ id: 'alice', source: 'bvbrc', roles: ['admin'] }, 'user')
  var result = await runMiddleware(token)

  assert.strictEqual(result.calls.length, 1, 'next() must be called exactly once')
  assert.strictEqual(result.calls[0], undefined, 'no error for a valid token')
  assert.strictEqual(result.req.user.id, 'alice', 'realm suffix is stripped')
  /*
   * validateToken returns only {id} -- it does not parse the roles claim --
   * so the middleware's admin branch is not reachable today and every valid
   * token gets the 'user' facet. That is pre-existing behavior, unchanged by
   * the extraction; pinned here so a future roles-parsing change is a
   * deliberate one.
   */
  assert.strictEqual(result.req.apiPrivilegeFacet, 'user')
})

test('middleware rejects a token whose realm is not in realm_map, exactly once', async function () {
  var token = auth.generateToken({ id: 'alice', source: 'maage', roles: [] }, 'user')
  var result = await runMiddleware(token)

  assert.strictEqual(result.calls.length, 1,
    'next(err) must not be followed by a second next()')
  assert.match(result.calls[0].message, /Invalid Realm/)
  assert.strictEqual(result.req.apiPrivilegeFacet, undefined,
    'a rejected request must not be tagged with a privilege facet')
})

test('middleware treats a request with no Authorization header as public', async function () {
  var result = await runMiddleware(null)

  assert.strictEqual(result.calls.length, 1)
  assert.strictEqual(result.calls[0], undefined)
  assert.strictEqual(result.req.apiPrivilegeFacet, 'public')
})