/**
 * No backend test may contact, or depend on, real AWS. Stub the client (or use
 * the code's own test hook, e.g. connectTestHooks in routes/aws.routes.ts).
 *
 * Two walls:
 *  1. isolateAwsEnv(): every test file starts with placeholder credentials, no
 *     profile or config files, and AWS_ENDPOINT_URL at a closed loopback port.
 *     So a client nobody stubbed always gets as far as opening a connection,
 *     on a laptop with real keys and in CI with none, and that connection
 *     goes nowhere.
 *  2. installSocketGuard(): net.Socket.connect is where every TCP connection of
 *     the process starts (http, https, http2, fetch). One to that dead address,
 *     to an AWS hostname or to an instance-metadata address is refused before
 *     DNS or any packet, and recorded. Code under test often swallows the
 *     error, so the record is what fails the test: jest.setup-aws-guard.js
 *     throws after the test that made the call, and jest.environment.js fails
 *     the file for a call made after its last test.
 *
 * There is no opt-out, because no test uses a local AWS emulator. Other
 * loopback ports are not blocked: a test that ever needs an emulator passes
 * its client that `endpoint` explicitly.
 *
 * A child process gets neither wall unless its parent passes process.env on:
 * a test that spawns one must give it an environment without AWS access.
 */
const net = require('net');

const DEAD_HOST = '127.0.0.1';
const DEAD_PORT = 9;
const AWS_HOST = /(^|\.)(amazonaws\.com(\.cn)?|api\.aws|api\.amazonwebservices\.com\.cn)\.?$/i;
// EC2 instance metadata (IPv4, IPv6) and the ECS / EKS credential endpoints.
const METADATA_HOSTS = new Set(['169.254.169.254', 'fd00:ec2::254', '169.254.170.2', '169.254.170.23', 'fd00:ec2::23']);

function isolateAwsEnv(env) {
  for (const name of Object.keys(env)) {
    // A profile, web identity, container credentials or a per-service endpoint would bypass the placeholders.
    if (/^AWS_(PROFILE|DEFAULT_PROFILE|SESSION_TOKEN|CREDENTIAL_EXPIRATION|ROLE_ARN|WEB_IDENTITY_TOKEN_FILE|CONTAINER_.*|ENDPOINT_URL_.*|IGNORE_CONFIGURED_ENDPOINT_URLS)$/.test(name)) delete env[name];
  }
  env.AWS_ACCESS_KEY_ID = 'AKIAJESTPLACEHOLDER';
  env.AWS_SECRET_ACCESS_KEY = 'jest-placeholder-not-a-credential';
  env.AWS_CONFIG_FILE = '/dev/null';
  env.AWS_SHARED_CREDENTIALS_FILE = '/dev/null';
  env.AWS_EC2_METADATA_DISABLED = 'true';
  env.AWS_ENDPOINT_URL = `http://${DEAD_HOST}:${DEAD_PORT}`;
}

/** The options of a net.Socket.connect call: (options), (port, host) or Node's own normalized [options, callback]. */
function connectTarget(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === 'object') return first;
  return { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
}

/** What the connection was for, or null when it is not AWS. */
function awsTarget({ host, port, headers }) {
  const name = String(host ?? '').replace(/^\[|\]$/g, '');
  const dead = name === DEAD_HOST && Number(port) === DEAD_PORT;
  if (!dead && !AWS_HOST.test(name) && !METADATA_HOSTS.has(name.toLowerCase())) return null;
  if (!dead) return `${name}:${port}`;
  // An HTTP agent passes the request's headers on; the signature's scope names the region and service.
  const authorization = headers && typeof headers === 'object' ? String(headers.authorization ?? headers.Authorization ?? '') : '';
  const scope = /\/\d{8}\/([a-z0-9-]+)\/([a-z0-9-]+)\/aws4_request/.exec(authorization);
  return scope ? `AWS ${scope[2]} (${scope[1]})` : 'an AWS endpoint (AWS_ENDPOINT_URL)';
}

const INSTALLED = Symbol.for('devcontrol.jest.awsSocketGuard');

/**
 * Installed once per process and never removed: a call that outlives its test
 * file must not get through between two files. `net` is shared by every file a
 * worker runs, so `record` always belongs to the file running now.
 */
function installSocketGuard(record) {
  if (net.Socket.prototype[INSTALLED]) {
    net.Socket.prototype[INSTALLED].record = record;
    return;
  }
  const state = { record };
  Object.defineProperty(net.Socket.prototype, INSTALLED, { value: state });
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const target = awsTarget(connectTarget(args));
    if (target === null) return connect.apply(this, args);
    state.record(target);
    const error = Object.assign(new Error(`Blocked by jest.aws-guard.js: a test tried to reach ${target}`), { code: 'ECONNREFUSED' });
    process.nextTick(() => this.destroy(error));
    return this;
  };
}

function awsAttemptError(targets, when) {
  return new Error(
    `${when} tried to reach real AWS: ${[...new Set(targets)].join(', ')} (${targets.length} connection(s), all blocked). `
    + 'Stub that client: see backend/jest.aws-guard.js.',
  );
}

module.exports = { awsAttemptError, installSocketGuard, isolateAwsEnv };
