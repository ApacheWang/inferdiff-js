const MASK = '[REDACTED]';

const CREDENTIAL_NAME = /^(?:authorization|proxy[-_]?authorization|(?:x[-_])?(?:goog[-_])?api[-_]?key|key|access[-_]?token|token)$/i;
const QUERY_CREDENTIAL = /[?&](?:amp;)?(?:key|(?:x[-_])?(?:goog[-_])?api[-_]?key|authorization|access[-_]?token|token)=[^&#\s"'<>]*/gi;
const HEADER_CREDENTIAL = /\b(?:proxy[-_]authorization|authorization|x[-_](?:goog[-_])?api[-_]key|api[-_ ]?key|access[-_]?token)["']?\s*(?::|=)\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:bearer\s+)?[^\s;,"'<>]+)/gi;
const BEARER = /\bbearer\s+[^\s;,"'<>]+/gi;
const PROVIDER_KEY = /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{25,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g;
const URL_USER_INFO = /(https?:\/\/)[^\s/?#@]+@/gi;
const ANSI_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const NONPRINTING = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufffe\uffff]/g;

export class InferdiffError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InferdiffError';
    this.code = code;
  }
}

export function isCredentialName(name) {
  return CREDENTIAL_NAME.test(name);
}

function redactPatterns(value) {
  return value
    .replace(URL_USER_INFO, '$1')
    .replace(QUERY_CREDENTIAL, (part, offset) => part.startsWith('?') && value[offset + part.length] === '&' ? '?' : '')
    .replace(/\?&(?:amp;)?/gi, '?')
    .replace(HEADER_CREDENTIAL, MASK)
    .replace(BEARER, MASK)
    .replace(PROVIDER_KEY, MASK);
}

function stripControls(value) {
  return value.replace(ANSI_SEQUENCE, '').replace(NONPRINTING, '').replace(/\p{Surrogate}/gu, '');
}

function decodeEscapes(value) {
  return value.replace(/(?:%[a-f\d]{2})+/gi, part => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part.replace(/%([a-f\d]{2})/gi, (_, byte) => String.fromCharCode(Number.parseInt(byte, 16)));
    }
  });
}

function encodedForms(secret) {
  const forms = [secret, stripControls(secret), JSON.stringify(secret).slice(1, -1)];
  try {
    const encoded = encodeURIComponent(secret);
    forms.push(encoded, encoded.replace(/%[A-F0-9]{2}/g, part => part.toLowerCase()));
    forms.push(new URLSearchParams({ value: secret }).toString().slice('value='.length));
  } catch {
    // A lone surrogate can be represented in JSON even when it cannot be URI encoded.
  }
  return forms;
}

export function createRedactor(secrets = []) {
  const forms = [...new Set(secrets.filter(value => typeof value === 'string' && value).flatMap(encodedForms).filter(Boolean))];
  const containsSecret = value => forms.some(secret => value.includes(secret));

  return value => {
    const plain = stripControls(value);
    if (containsSecret(value) || containsSecret(plain)) return MASK;
    // Match before and after stripping controls, which can split or separate credential markers.
    const scrubbed = redactPatterns(stripControls(redactPatterns(value)));
    // Decode only for inspection so ordinary percent-encoded identifiers stay intact.
    const decoded = stripControls(decodeEscapes(scrubbed)).replaceAll('&amp;', '&');
    if (redactPatterns(decoded) !== decoded || containsSecret(decoded)) return MASK;
    return scrubbed;
  };
}

export function redactReport(value, secrets = []) {
  const redact = createRedactor(secrets);
  const parents = new Set();

  function visit(item) {
    if (typeof item === 'string') return redact(item);
    if (item === null || typeof item === 'boolean' || typeof item === 'number') return item;
    if (typeof item !== 'object') return undefined;
    if (parents.has(item)) return MASK;
    parents.add(item);
    const clean = Array.isArray(item)
      ? item.map(visit)
      : Object.fromEntries(Object.entries(item)
        .filter(([name]) => !isCredentialName(name))
        .map(([name, entry]) => [redact(name), visit(entry)]));
    parents.delete(item);
    return clean;
  }

  return visit(value);
}
