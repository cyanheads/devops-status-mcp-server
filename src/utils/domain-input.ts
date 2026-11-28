/**
 * @fileoverview Normalizer for `domains` entries on devops_check_dns and devops_check_certs. Reads
 * each submitted string as exactly one host (plus the port written on it), or marks it invalid
 * with a reason that names the entry and the accepted shapes. Either way it gives the form the
 * tools echo the entry in, which never carries the entry's user name, password, query, or
 * fragment.
 * @module utils/domain-input
 */

import { isIP } from 'node:net';

/** Which check the entry feeds: DNS resolves names only; TLS connects to a host and port. */
export type DomainTarget = 'dns' | 'tls';

/** An entry read as one host. `port` is the port written on the entry (always null on dns). */
export interface DomainHost {
  /**
   * The entry as it is echoed (a deferred entry): the host, with `:port` (`[v6]:port` for IPv6)
   * when a port is set. Read again for the same target, it gives this host and port.
   */
  echo: string;
  host: string;
  kind: 'host';
  port: number | null;
}

/** An entry with no single host reading. It is reported in its own row and never checked. */
export interface InvalidDomain {
  /**
   * The entry as it is echoed (its row's `domain`, a deferred entry, the quote in `error`): the
   * submitted string with its user name and password, query, and fragment each replaced by
   * `***`. The error's reason is true of this echo, so it describes the string it quotes.
   */
  echo: string;
  error: string;
  kind: 'invalid';
}

export type DomainEntry = DomainHost | InvalidDomain;

const ACCEPTED_SHAPES: Record<DomainTarget, string> = {
  dns: 'Pass a domain name ("example.com"); a URL or a host:port is reduced to its host.',
  tls: 'Pass a hostname ("example.com"), a host with a port ("example.com:8443"), a URL ("https://example.com/path"), or an IP address.',
};

/**
 * Upper bound on the host part handed to the URL parser, checked before it runs. It is well
 * past any valid host in any spelling (percent-encoded, Unicode, bracketed IPv6 with a port).
 */
const MAX_AUTHORITY_LENGTH = 1024;

const MAX_NAME_LENGTH = 253;
const LABEL_CHARS = /^[a-z0-9_-]{1,63}$/;
const SCHEME = /^[a-z][a-z0-9+.-]*$/i;

/** True when the text holds whitespace or an ASCII control character anywhere. */
function hasWhitespaceOrControl(text: string): boolean {
  if (/\s/.test(text)) return true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Length of the `scheme://` prefix a trimmed entry starts with, or 0 when it has none. */
function schemePrefixLength(text: string): number {
  const schemeEnd = text.indexOf('://');
  return schemeEnd > 0 && SCHEME.test(text.slice(0, schemeEnd)) ? schemeEnd + 3 : 0;
}

/**
 * The authority of `rest` (an entry with its scheme removed): everything before the path,
 * query, or fragment, ended where the URL parser ends it for http and https.
 */
function authorityOf(rest: string): string {
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charAt(i);
    if (c === '/' || c === '\\' || c === '?' || c === '#') return rest.slice(0, i);
  }
  return rest;
}

const MASK = '***';

/** `text` with its query and fragment each replaced by `***` when not empty. */
function maskQueryAndFragment(text: string): string {
  const end = text.search(/[?#]/);
  if (end === -1) return text;
  const hash = text.indexOf('#', end);
  const parts = [text.slice(0, end)];
  if (text.charAt(end) === '?') {
    parts.push(end + 1 < (hash === -1 ? text.length : hash) ? `?${MASK}` : '?');
  }
  if (hash !== -1) parts.push(hash + 1 < text.length ? `#${MASK}` : '#');
  return parts.join('');
}

/**
 * `raw` with its user name and password, query, and fragment each replaced by `***` when not
 * empty; surrounding whitespace, scheme, host, port, and path are kept. The user name and
 * password run from the start of the authority (after any `scheme://` and leading `/` or `\`)
 * through the last `@` anywhere in the entry, wherever the URL grammar would place that `@`.
 * When a `?` or `#` comes before that `@`, what follows it is query or fragment and is masked
 * whole.
 */
function maskEntry(raw: string): string {
  const text = raw.trim();
  const lead = raw.slice(0, raw.length - raw.trimStart().length);
  const trail = raw.slice(lead.length + text.length);
  const at = text.lastIndexOf('@');
  if (at === -1) return `${lead}${maskQueryAndFragment(text)}${trail}`;

  let authorityStart = schemePrefixLength(text);
  while (text.charAt(authorityStart) === '/' || text.charAt(authorityStart) === '\\') {
    authorityStart++;
  }
  const userinfo = text.slice(authorityStart, at);
  const rest = text.slice(at + 1);
  const shownRest = /[?#]/.test(userinfo) && rest !== '' ? MASK : maskQueryAndFragment(rest);
  return `${lead}${text.slice(0, authorityStart)}${userinfo === '' ? '' : MASK}@${shownRest}${trail}`;
}

/** A host entry's echo: the host, with the port written on it (an IPv6 host bracketed). */
function hostEcho(host: string, port: number | null): string {
  if (port === null) return host;
  return `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** The reason a parsed hostname is not a usable DNS name, or null when it is one. */
function nameProblem(hostname: string): string | null {
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (name.length > MAX_NAME_LENGTH) return `is longer than ${MAX_NAME_LENGTH} characters`;
  const labelsOk = name
    .split('.')
    .every((label) => LABEL_CHARS.test(label) && !label.startsWith('-') && !label.endsWith('-'));
  return labelsOk
    ? null
    : 'is not a valid host name: each dot-separated label must be 1–63 letters, digits, hyphens, or underscores, and cannot start or end with a hyphen';
}

/** An entry's reading before it is echoed: a host, or the first reason it is not one. */
type Reading = DomainHost | { kind: 'invalid'; reason: string };

/**
 * Read one submitted `domains` entry as a single host.
 *
 * Surrounding whitespace and letter case are ignored; any `scheme://` prefix, path, query, and
 * fragment are dropped; a Unicode name becomes its IDNA ASCII form; a trailing dot and `_`
 * labels are kept. A written port (`host:port`, `[v6]:port`, a URL port — including the
 * scheme's default) is returned for TLS and ignored for DNS. An IP literal is a host for TLS
 * and invalid for DNS, which has no name to resolve. Userinfo, whitespace inside the entry, a
 * port outside 1–65535, and a malformed label make the entry invalid. Makes no network call.
 */
export function normalizeDomainInput(raw: string, target: DomainTarget): DomainEntry {
  const entry = read(raw, target);
  if (entry.kind === 'host') return entry;
  const echo = maskEntry(raw);
  /**
   * The error quotes the masked entry, so its reason is read from that quote whenever the quote
   * is itself invalid: a problem that sat only in a masked part is not claimed of the quote, and
   * the quote resent reads as this same entry. A quote that reads as a host (whitespace only in
   * the query) keeps the entry's own reason.
   */
  const quoted = echo === raw ? entry : read(echo, target);
  const reason = quoted.kind === 'invalid' ? quoted.reason : entry.reason;
  return {
    kind: 'invalid',
    echo,
    error: `${JSON.stringify(echo)} ${reason}. ${ACCEPTED_SHAPES[target]}`,
  };
}

function read(raw: string, target: DomainTarget): Reading {
  const invalid = (reason: string): Reading => ({ kind: 'invalid', reason });
  const asHost = (name: string, port: number | null): DomainHost => ({
    kind: 'host',
    echo: hostEcho(name, port),
    host: name,
    port,
  });
  const ipOnDns = () =>
    invalid('is an IP address — DNS records are looked up by domain name, not by address');

  const text = raw.trim();
  if (text === '') return invalid('is blank');
  if (hasWhitespaceOrControl(text)) return invalid('contains whitespace or a control character');

  const authority = authorityOf(text.slice(schemePrefixLength(text)));
  if (authority === '') return invalid('names no host');
  if (authority.length > MAX_AUTHORITY_LENGTH) {
    return invalid('has a host part longer than any valid host name');
  }
  if (authority.includes('@')) {
    return invalid(
      'has a user name before "@", so it reads as an email address or a credential rather than a host',
    );
  }

  // A bare IPv6 literal cannot carry a port, and the URL parser only takes it bracketed.
  if (isIP(authority) === 6) {
    if (target === 'dns') return ipOnDns();
    const canonical = parse(`https://[${authority}]/`);
    if (!canonical) return invalid('could not be read as a host name or IP address');
    return asHost(canonical.hostname.slice(1, -1), null);
  }

  /**
   * Each special scheme drops its own default port from `URL.port`, so a written `:443` survives
   * only the http parse and a written `:80` only the https one — together they recover it.
   */
  const https = parse(`https://${authority}/`);
  const http = parse(`http://${authority}/`);
  if (!https || !http) {
    const portText = authority.slice(authority.lastIndexOf(':') + 1);
    if (authority.includes(':') && /^\d+$/.test(portText) && Number(portText) > 65535) {
      return invalid(`has port ${portText}, outside the valid range 1–65535`);
    }
    return invalid('could not be read as a host name, IP address, or URL');
  }
  const writtenPort = http.port || https.port;
  const port = writtenPort === '' ? null : Number(writtenPort);
  if (port === 0) return invalid('has port 0, outside the valid range 1–65535');

  const hostname = https.hostname;
  const bare = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  if (isIP(bare) !== 0) {
    if (target === 'dns') return ipOnDns();
    return asHost(bare, port);
  }

  const problem = nameProblem(hostname);
  if (problem) return invalid(problem);
  return asHost(hostname, target === 'dns' ? null : port);
}
