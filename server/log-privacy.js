/**
 * Log privacy: no AI prompts or replies, no health data, no request bodies in the logs.
 *
 * - installLogPrivacy(): console.log/info/debug become no-ops (legacy free-form debug logs could contain
 *   prompts, replies, medication or health payloads). console.warn/error keep only a short label
 *   (the first string argument, emails redacted) plus non-sensitive metadata: for Error objects the
 *   name/code/status, for plain objects only allow-listed primitive fields (status, code, count...).
 *   Any other string argument is replaced by "[redacted]".
 * - requestLogger: one metadata line per request: method, route pattern, status, duration. No body,
 *   no query string, no headers.
 *
 * Local debugging: LOG_VERBOSE=1 restores the original console when NODE_ENV is not "production".
 */

const SAFE_KEYS = new Set(['status', 'statusCode', 'code', 'name', 'type', 'count', 'length', 'ms', 'route', 'method', 'tool_calls', 'items']);
const EMAIL = /[^\s@'"<>]+@[^\s@'"<>]+\.[a-z]{2,}/gi;
const MAX_LABEL = 200;

function safeLabel(value) {
  return String(value).replace(EMAIL, '[email]').slice(0, MAX_LABEL);
}

function safeArg(value) {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    const meta = { name: value.name };
    if (value.code !== undefined && typeof value.code !== 'object') meta.code = value.code;
    if (Number.isInteger(value.status)) meta.status = value.status;
    return meta;
  }
  if (typeof value === 'object') {
    const meta = {};
    for (const [key, field] of Object.entries(value)) {
      if (SAFE_KEYS.has(key) && ['number', 'boolean'].includes(typeof field)) meta[key] = field;
      else if (SAFE_KEYS.has(key) && typeof field === 'string' && field.length <= 40 && !EMAIL.test(field)) meta[key] = field;
      EMAIL.lastIndex = 0;
    }
    return meta;
  }
  return '[redacted]';
}

function sanitizeArgs(args) {
  if (!args.length) return args;
  const [first, ...rest] = args;
  const head = typeof first === 'string' ? safeLabel(first) : safeArg(first);
  return [head, ...rest.map(safeArg)];
}

let installed = false;
function installLogPrivacy({ env = process.env, target = console } = {}) {
  if (env.LOG_VERBOSE === '1' && env.NODE_ENV !== 'production') return false;
  if (installed && target === console) return true;
  const noop = () => {};
  const original = { warn: target.warn.bind(target), error: target.error.bind(target) };
  target.log = noop;
  target.info = noop;
  target.debug = noop;
  target.warn = (...args) => original.warn(...sanitizeArgs(args));
  target.error = (...args) => original.error(...sanitizeArgs(args));
  if (target === console) installed = true;
  return true;
}

/** Metadata-only line written straight to stdout (not affected by the console override). */
function metaLog(fields, out = process.stdout) {
  try { out.write(JSON.stringify({ t: new Date().toISOString(), ...fields }) + '\n'); } catch {}
}

function routeOf(req) {
  // Use the matched route pattern (e.g. /api/users/:userId) so ids and query strings never reach the log.
  if (req.route && req.route.path) {
    const pattern = Array.isArray(req.route.path) ? req.route.path.join('|') : String(req.route.path);
    return `${req.baseUrl || ''}${pattern}`;
  }
  // Not matched by a route (404, or rejected earlier by auth middleware): path only, id-like segments masked.
  const pathOnly = String(req.path || req.url || '').split('?')[0];
  return pathOnly.split('/').map(seg => (/\d/.test(seg) || seg.length > 24 || /@/.test(seg) ? ':id' : seg)).join('/').slice(0, 120) || '/';
}

function requestLogger(out) {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number((process.hrtime.bigint() - started) / 1000000n);
      metaLog({ method: req.method, route: routeOf(req), status: res.statusCode, ms }, out);
    });
    next();
  };
}

module.exports = { installLogPrivacy, requestLogger, metaLog, sanitizeArgs, routeOf };
