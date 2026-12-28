/**
 * AWS's own error message as the [ErrorReference] log line may hold it (founder ruling,
 * PR-P2 review item 3): enough to diagnose, with every account ID cut to its last four
 * digits, every ARN reduced to its type, and no credential, token, email or ID. For that
 * line only: never an answer, a stored row or any other log line (those use awsErrorForLog).
 */
const MAX_INPUT = 4000;
const MAX_LENGTH = 500;

/** The resource types an ARN may be reduced to; any other segment could be a customer's own name. */
const RESOURCE_TYPES = new Set([
  'accesspoint', 'alarm', 'assumed-role', 'catalog', 'cluster', 'db', 'distribution', 'function', 'group', 'hub', 'instance', 'instance-profile', 'key',
  'loadbalancer', 'log-group', 'network-interface', 'policy', 'product', 'role', 'saml-provider', 'secret', 'security-group', 'service', 'snapshot',
  'standards', 'subnet', 'subscription', 'table', 'targetgroup', 'task', 'task-definition', 'user', 'volume', 'vpc',
]);

function arnType(arn: string): string {
  const [, , service, , , resource = ''] = arn.split(':');
  const type = resource.split('/')[0].toLowerCase();
  const name = /^[a-z0-9-]{1,40}$/i.test(service ?? '') && !/\d{4}/.test(service) ? service.toLowerCase() : null;
  return name === null ? '[arn]' : RESOURCE_TYPES.has(type) ? `[arn:${name}:${type}]` : `[arn:${name}]`;
}

const SECRET_NAME = '[\\w-]*(?:password|passwd|secret|token|signature|credential|authorization|api[_-]?key|access[_ -]?key(?:[_ -]?id)?|external[_ -]?id)[\\w-]*';

/** Applied in this order: an ARN before the IDs in it, named secrets before the bare-token rule. */
const RULES: ReadonlyArray<readonly [RegExp, string | ((match: string) => string)]> = [
  [/arn:aws[\w-]*:[^\s'"<>,;()[\]]*/gi, arnType],
  [/:\/\/[^\s/@]+@/g, '://[redacted]@'],
  [/\b(Bearer|Basic|AWS4-HMAC-SHA256)\s+[^\s,;]+/gi, '$1 [redacted]'],
  [new RegExp(`(${SECRET_NAME})(["']?\\s*[:=]\\s*["']?)(?!\\[)[^\\s"',;&]+`, 'gi'), '$1$2[redacted]'],
  [/<(\w*(?:Token|Secret|Signature|AccessKey|StringToSign|CanonicalRequest)\w*)>[^<]*/gi, '<$1>[redacted]'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[id]'],
  [/[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]'],
  [/\bA[A-Z]{3}[A-Z0-9]{12,}\b/g, (key) => (/\d/.test(key) ? '[key-id]' : key)],
  // An encoded authorization message, a secret key, a signature or a session token.
  [/[A-Za-z0-9+/_=-]{32,}/g, '[token]'],
  [/(?<!\d)(\d{4})[- ]?(\d{4})[- ]?(\d{4})(?!\d)/g, (id) => `…${id.slice(-4)}`],
  [/\d{13,}/g, '[number]'],
];

/** One line, redacted, then cut: cutting first could leave part of an ID that no rule recognises. */
export function redactAwsMessage(message: string): string {
  let text = message.length > MAX_INPUT ? message.slice(0, MAX_INPUT).replace(/\S*$/, '') : message;
  // Control characters and line separators: a message can't start a log line of its own.
  text = text.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  for (const [pattern, replacement] of RULES) text = typeof replacement === 'string' ? text.replace(pattern, replacement) : text.replace(pattern, replacement);
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text;
}
