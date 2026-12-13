/**
 * @fileoverview Tests for the shared `domains` entry normalizer behind devops_check_dns and
 * devops_check_certs: one host reading per accepted form, an invalid entry for everything else,
 * the form each entry is echoed in (a host as it reads, an invalid entry masked), and a bounded
 * cost for caller-sized text.
 * @module tests/utils/domain-input.test
 */

import { describe, expect, it } from 'vitest';
import { type DomainEntry, normalizeDomainInput } from '@/utils/domain-input.js';

/** The host and port an entry reads as, or the invalid marker. */
function reading(entry: DomainEntry): { host: string; port: number | null } | 'invalid' {
  return entry.kind === 'host' ? { host: entry.host, port: entry.port } : 'invalid';
}

/** What a caller wrote and the reading it gets: [entry, host, port, echo]. */
type HostRow = [raw: string, host: string, port: number | null, echo: string];

/** Every name form the grammar reads as a host on certs, with the port written on it. */
const TLS_NAMES: HostRow[] = [
  ['github.com', 'github.com', null, 'github.com'],
  ['  github.com  ', 'github.com', null, 'github.com'],
  ['\tgithub.com\n', 'github.com', null, 'github.com'],
  ['GitHub.COM', 'github.com', null, 'github.com'],
  ['github.com.', 'github.com.', null, 'github.com.'],
  ['_dmarc.github.com', '_dmarc.github.com', null, '_dmarc.github.com'],
  ['github.com/login', 'github.com', null, 'github.com'],
  ['https://github.com/login', 'github.com', null, 'github.com'],
  ['https://github.com/?q=1#top', 'github.com', null, 'github.com'],
  ['https://Example.com/a?token=abc', 'example.com', null, 'example.com'],
  ['example.com?token=abc', 'example.com', null, 'example.com'],
  ['example.com#access_token=xyz', 'example.com', null, 'example.com'],
  ['https://example.com/?q=a&b=c#f', 'example.com', null, 'example.com'],
  ['https://example.com/?q=clean#frag', 'example.com', null, 'example.com'],
  ['https://example.com/?', 'example.com', null, 'example.com'],
  ['https://example.com/#', 'example.com', null, 'example.com'],
  ['https://example.com/?#', 'example.com', null, 'example.com'],
  // An "@" after the authority leaves the entry a host.
  ['example.com/a@b', 'example.com', null, 'example.com'],
  ['https://example.com/?e=a@b', 'example.com', null, 'example.com'],
  ['https://example.com/#x@y', 'example.com', null, 'example.com'],
  ['ftp://example.com/x', 'example.com', null, 'example.com'],
  ['ftp://example.com/?q=clean', 'example.com', null, 'example.com'],
  ['github.com:443', 'github.com', 443, 'github.com:443'],
  ['github.com:8443', 'github.com', 8443, 'github.com:8443'],
  ['HTTP://GitHub.com:443/', 'github.com', 443, 'github.com:443'],
  ['https://github.com:80/', 'github.com', 80, 'github.com:80'],
  ['http://github.com:80/', 'github.com', 80, 'github.com:80'],
  ['http://example.com:80/', 'example.com', 80, 'example.com:80'],
  ['https://github.com:443', 'github.com', 443, 'github.com:443'],
  ['https://Example.com:8443?token=abc', 'example.com', 8443, 'example.com:8443'],
  ['Example.COM:8443/path', 'example.com', 8443, 'example.com:8443'],
  ['ldaps://ldap.github.com:636', 'ldap.github.com', 636, 'ldap.github.com:636'],
  ['github.com.:443', 'github.com.', 443, 'github.com.:443'],
  ['münchen.de', 'xn--mnchen-3ya.de', null, 'xn--mnchen-3ya.de'],
  ['MÜNCHEN.de', 'xn--mnchen-3ya.de', null, 'xn--mnchen-3ya.de'],
  ['xn--mnchen-3ya.de', 'xn--mnchen-3ya.de', null, 'xn--mnchen-3ya.de'],
  ['https://münchen.de:8443/x', 'xn--mnchen-3ya.de', 8443, 'xn--mnchen-3ya.de:8443'],
];

/** IP literals, a host on certs and invalid on dns. */
const TLS_IPS: HostRow[] = [
  ['1.1.1.1', '1.1.1.1', null, '1.1.1.1'],
  ['1.1.1.1:853', '1.1.1.1', 853, '1.1.1.1:853'],
  ['https://10.0.0.1/', '10.0.0.1', null, '10.0.0.1'],
  ['https://169.254.169.254/latest/meta-data', '169.254.169.254', null, '169.254.169.254'],
  ['http://0x7f.1:8080/', '127.0.0.1', 8080, '127.0.0.1:8080'],
  ['2606:4700:4700::1111', '2606:4700:4700::1111', null, '2606:4700:4700::1111'],
  ['2606:4700:4700:0:0:0:0:ABCD', '2606:4700:4700::abcd', null, '2606:4700:4700::abcd'],
  ['[2606:4700:4700::1111]', '2606:4700:4700::1111', null, '2606:4700:4700::1111'],
  ['[2606:4700:4700::1111]:443', '2606:4700:4700::1111', 443, '[2606:4700:4700::1111]:443'],
  [
    'https://[2606:4700:4700::1111]:853/?k=v',
    '2606:4700:4700::1111',
    853,
    '[2606:4700:4700::1111]:853',
  ],
  ['[::1]:443', '::1', 443, '[::1]:443'],
];

/** The name forms on dns: the same host, no port, so the echo is the host alone. */
const DNS_NAMES: HostRow[] = TLS_NAMES.map(([raw, host, , echo]) => [
  raw,
  host,
  null,
  echo.replace(/:\d+$/, ''),
]);

describe('normalizeDomainInput', () => {
  describe('forms with one host reading', () => {
    it.each(TLS_NAMES)(
      'reads %j as host %j, port %j, echoed %j on certs',
      (raw, host, port, echo) => {
        expect(normalizeDomainInput(raw, 'tls')).toEqual({ kind: 'host', host, port, echo });
      },
    );

    it.each(DNS_NAMES)(
      'reads %j as host %j, port %j, echoed %j on dns',
      (raw, host, port, echo) => {
        expect(normalizeDomainInput(raw, 'dns')).toEqual({ kind: 'host', host, port, echo });
      },
    );

    it('drops the port on dns, since a DNS query has no port', () => {
      expect(normalizeDomainInput('HTTP://GitHub.com:8443/login', 'dns')).toEqual({
        kind: 'host',
        host: 'github.com',
        port: null,
        echo: 'github.com',
      });
    });

    it.each(TLS_IPS)(
      'reads IP literal %j as %j, port %j, echoed %j on certs',
      (raw, host, port, echo) => {
        expect(normalizeDomainInput(raw, 'tls')).toEqual({ kind: 'host', host, port, echo });
      },
    );

    it.each([
      ['1.1.1.1', '1.1.1.1'],
      ['2606:4700:4700::1111', '2606:4700:4700::1111'],
      ['[::1]:443', '[::1]:443'],
      ['https://10.0.0.1/', 'https://10.0.0.1/'],
      ['https://1.1.1.1:8443/?q=a b', 'https://1.1.1.1:8443/?***'],
      ['https://[2606:4700:4700::1111]:853/?q=a b', 'https://[2606:4700:4700::1111]:853/?***'],
    ])('rejects IP literal %j on dns, echoed %j, naming why', (raw, echo) => {
      const entry = normalizeDomainInput(raw, 'dns');
      expect(entry).toMatchObject({ kind: 'invalid', echo });
      expect(entry.kind === 'invalid' && entry.error).toContain('is an IP address');
      expect(normalizeDomainInput(echo, 'dns')).toEqual(entry);
    });
  });

  /**
   * A deferred entry is resent as its echo, so the echo of an entry that reads as a host must
   * read as that same host and port again (#107).
   */
  describe('the echo of a host entry reads back as the same host and port', () => {
    it.each([...TLS_NAMES, ...TLS_IPS])('on certs: %j', (raw, host, port) => {
      const { echo } = normalizeDomainInput(raw, 'tls');
      expect(reading(normalizeDomainInput(echo, 'tls'))).toEqual({ host, port });
    });

    it.each(DNS_NAMES)('on dns: %j', (raw, host) => {
      const { echo } = normalizeDomainInput(raw, 'dns');
      expect(reading(normalizeDomainInput(echo, 'dns'))).toEqual({ host, port: null });
    });
  });

  describe('entries with no single host reading', () => {
    it.each([
      ['user@github.com', '***@github.com', 'user name'],
      ['https://user:pw@github.com/', 'https://***@github.com/', 'user name'],
      ['@github.com', '@github.com', 'user name'],
      [' ', ' ', 'blank'],
      ['exa mple.com', 'exa mple.com', 'whitespace'],
      ['git\nhub.com', 'git\nhub.com', 'whitespace'],
      ['*.github.com', '*.github.com', 'label'],
      ['github..com', 'github..com', 'label'],
      ['-bad.com', '-bad.com', 'label'],
      ['bad-.com', 'bad-.com', 'label'],
      ['ex!ample.com', 'ex!ample.com', 'label'],
      [`${'a'.repeat(64)}.com`, `${'a'.repeat(64)}.com`, 'label'],
      [`${'a.'.repeat(127)}com`, `${'a.'.repeat(127)}com`, 'longer than'],
      ['.', '.', 'label'],
      ['github.com:0', 'github.com:0', 'port'],
      ['github.com:99999', 'github.com:99999', 'port'],
      ['github.com:443:1', 'github.com:443:1', 'could not be read'],
      ['/login', '/login', 'names no host'],
      ['https://', 'https://', 'names no host'],
      ['[::1', '[::1', 'could not be read'],
    ])('makes %j an invalid entry echoed %j (%s)', (raw, echo, reason) => {
      for (const target of ['dns', 'tls'] as const) {
        const entry = normalizeDomainInput(raw, target);
        expect(entry.kind).toBe('invalid');
        if (entry.kind !== 'invalid') continue;
        expect(entry.echo).toBe(echo);
        expect(entry.error.startsWith(`${JSON.stringify(echo)} `)).toBe(true);
        expect(entry.error).toContain(reason);
      }
    });

    it('names the accepted shapes for each tool', () => {
      const tls = normalizeDomainInput('user@github.com', 'tls');
      const dns = normalizeDomainInput('user@github.com', 'dns');
      expect(tls.kind === 'invalid' && tls.error).toContain(
        'Pass a hostname ("example.com"), a host with a port ("example.com:8443"), a URL ("https://example.com/path"), or an IP address.',
      );
      expect(dns.kind === 'invalid' && dns.error).toContain(
        'Pass a domain name ("example.com"); a URL or a host:port is reduced to its host.',
      );
    });
  });

  /**
   * An invalid entry is echoed in its own shape with its user name and password, query, and
   * fragment each replaced by `***`, so nothing it carried as a secret is returned, and its
   * error states a reason true of that echo (#107).
   */
  describe('the echo of an invalid entry', () => {
    it.each([
      ['https://user:secret@example.com/?t=1', 'https://***@example.com/?***', 'user name'],
      ['HTTP://user:secret@example.com/?t=1', 'HTTP://***@example.com/?***', 'user name'],
      ['http://@example.com/', 'http://@example.com/', 'user name'],
      ['https://user pass@example.com/', 'https://***@example.com/', 'user name'],
      ['https://user:pass\t@example.com/', 'https://***@example.com/', 'user name'],
      [
        'https://user:pw@example.com/#access_token=xyz',
        'https://***@example.com/#***',
        'user name',
      ],
      ['https://u:p@example.com/x?a=1#b', 'https://***@example.com/x?***#***', 'user name'],
      ['https://:pw@example.com/', 'https://***@example.com/', 'user name'],
      ['a@b@example.com', '***@example.com', 'user name'],
      ['user:pw@8.8.8.8', '***@8.8.8.8', 'user name'],
      ['mailto:user@example.com', '***@example.com', 'user name'],
      ['https://u@example.com/?', 'https://***@example.com/?', 'user name'],
      ['https://u@example.com/#', 'https://***@example.com/#', 'user name'],
      // An empty query before a fragment stays empty; only the fragment is masked.
      ['https://u@example.com/?#x', 'https://***@example.com/?#***', 'user name'],
      ['https://bad_-.com-/?token=abc', 'https://bad_-.com-/?***', 'label'],
      ['-bad.com?token=abc#x', '-bad.com?***#***', 'label'],
      ['https://[::1]:99999/?k=v', 'https://[::1]:99999/?***', 'port'],
      ['https://u@exa mple.com/#a?b', 'https://***@exa mple.com/#***', 'whitespace'],
      [' https://user:secret@example.com/?t=1 ', ' https://***@example.com/?*** ', 'user name'],
      // A user name and password behind a scheme the normalizer does not read is masked too.
      ['//user:pw@example.com/?t=1', '//***@example.com/?***', 'names no host'],
      ['\\\\user:pw@example.com\\x', '\\\\***@example.com\\x', 'names no host'],
      ['ht tps://example.com/?t=1', 'ht tps://example.com/?***', 'whitespace'],
      // An unread scheme is part of the authority, masked with the user name before "@".
      ['ht tps://user:pw@example.com/', '***@example.com/', 'user name'],
      // A non-empty authority, then a user name and password in a later path segment.
      ['-bad.com/user:secret@x?t=1', '***@x?***', 'user name'],
      // A problem that sat only in a masked part gives way to one the echo still shows.
      ['-bad.com?q=a b', '-bad.com?***', 'label'],
      ['https://-bad.com/?q=a b', 'https://-bad.com/?***', 'label'],
      ['https://?q=a b', 'https://?***', 'names no host'],
    ])('echoes %j as %j (%s)', (raw, echo, reason) => {
      for (const target of ['dns', 'tls'] as const) {
        const entry = normalizeDomainInput(raw, target);
        expect(entry).toMatchObject({ kind: 'invalid', echo });
        if (entry.kind !== 'invalid') continue;
        expect(entry.error.startsWith(`${JSON.stringify(echo)} `)).toBe(true);
        expect(entry.error).toContain(reason);
        expect(entry.error).not.toMatch(/user:|secret|:pw|token|access_token|t=1|a=1/);
        // Resent, the echo is the same invalid entry, so its reason stays true (#68).
        expect(normalizeDomainInput(echo, target)).toEqual(entry);
      }
    });

    /**
     * When plain `***` masking would turn an invalid entry into a valid host — whitespace or a
     * control character sat only in the query or fragment — each affected part becomes `*** ***`
     * while clean or empty siblings stay unchanged, and `error` names the affected part(s) so
     * resending the echo produces the exact same invalid entry (#111).
     */
    it.each([
      [
        'https://example.com/?q=a b',
        'https://example.com/?*** ***',
        'contains whitespace or a control character in its query',
      ],
      [
        'https://example.com/?q=a\tb',
        'https://example.com/?*** ***',
        'contains whitespace or a control character in its query',
      ],
      [
        'https://example.com/?q=a\nb',
        'https://example.com/?*** ***',
        'contains whitespace or a control character in its query',
      ],
      [
        'https://example.com/?q=a\x00b',
        'https://example.com/?*** ***',
        'contains whitespace or a control character in its query',
      ],
      [
        'https://example.com/?q=a\x7fb',
        'https://example.com/?*** ***',
        'contains whitespace or a control character in its query',
      ],
      [
        'https://example.com/?\x00',
        'https://example.com/?*** ***',
        'contains whitespace or a control character in its query',
      ],
      [
        '  https://example.com/?q=a b  ',
        '  https://example.com/?*** ***  ',
        'contains whitespace or a control character in its query',
      ],
      [
        'example.com?q=a b',
        'example.com?*** ***',
        'contains whitespace or a control character in its query',
      ],
      [
        'ftp://example.com/?q=a b',
        'ftp://example.com/?*** ***',
        'contains whitespace or a control character in its query',
      ],
      [
        'https://example.com/#frag with space',
        'https://example.com/#*** ***',
        'contains whitespace or a control character in its fragment',
      ],
      [
        'https://example.com/#a\x07b',
        'https://example.com/#*** ***',
        'contains whitespace or a control character in its fragment',
      ],
      [
        'https://example.com/#a?b c',
        'https://example.com/#*** ***',
        'contains whitespace or a control character in its fragment',
      ],
      [
        'example.com#a b',
        'example.com#*** ***',
        'contains whitespace or a control character in its fragment',
      ],
      [
        'https://example.com/?q=a b#c d',
        'https://example.com/?*** ***#*** ***',
        'contains whitespace or a control character in its query and fragment',
      ],
      [
        'https://example.com/?a\tb#c\x00d',
        'https://example.com/?*** ***#*** ***',
        'contains whitespace or a control character in its query and fragment',
      ],
      [
        'https://example.com/?a b#clean',
        'https://example.com/?*** ***#***',
        'contains whitespace or a control character in its query',
      ],
      [
        'https://example.com/?clean#a b',
        'https://example.com/?***#*** ***',
        'contains whitespace or a control character in its fragment',
      ],
      [
        'https://example.com/?#a b',
        'https://example.com/?#*** ***',
        'contains whitespace or a control character in its fragment',
      ],
      [
        'https://example.com/?a b#',
        'https://example.com/?*** ***#',
        'contains whitespace or a control character in its query',
      ],
      [
        'https://example.com/? #clean',
        'https://example.com/?*** ***#***',
        'contains whitespace or a control character in its query',
      ],
    ])(
      'keeps masked-only whitespace/control fault visible for %j as %j (#111)',
      (raw, echo, reason) => {
        for (const target of ['dns', 'tls'] as const) {
          const entry = normalizeDomainInput(raw, target);
          expect(entry).toMatchObject({ kind: 'invalid', echo });
          if (entry.kind !== 'invalid') continue;
          expect(entry.error.startsWith(`${JSON.stringify(echo)} ${reason}.`)).toBe(true);
          expect(entry.error).not.toMatch(/q=a|with space|clean/);
          // Resent, the echo produces the exact same invalid entry and never becomes a host.
          expect(normalizeDomainInput(echo, target)).toEqual(entry);
        }
      },
    );

    it.each([
      ['https://1.1.1.1:8443/?q=a b', 'https://1.1.1.1:8443/?*** ***'],
      ['https://[2606:4700:4700::1111]:853/?q=a b', 'https://[2606:4700:4700::1111]:853/?*** ***'],
    ])(
      'keeps masked-only query fault visible on tls for IP literal %j as %j (#111)',
      (raw, echo) => {
        const entry = normalizeDomainInput(raw, 'tls');
        expect(entry).toMatchObject({ kind: 'invalid', echo });
        expect(entry.kind === 'invalid' && entry.error).toContain(
          'contains whitespace or a control character in its query.',
        );
        expect(normalizeDomainInput(echo, 'tls')).toEqual(entry);
      },
    );
  });

  /**
   * The user name and password of an invalid entry run from the start of its authority through
   * its last "@", wherever the URL grammar places that "@": in the authority, a path segment,
   * the query, or the fragment. When a "?" or "#" comes before that "@", what follows it is
   * query or fragment and is masked too. Each row's user name is "admin" and its password
   * holds "s3cr" and "3t", so the assertion below names exactly what must not come back (#107).
   */
  describe('the text before the last "@" of an invalid entry', () => {
    it.each([
      ['https://admin:s3cr/3t@example.com/', 'https://***@example.com/', 'user name'],
      ['https://admin:s3cr\\3t@example.com/', 'https://***@example.com/', 'user name'],
      ['https://admin:s3cr#3t@example.com/', 'https://***@***', 'user name'],
      ['https://admin:s3cr?3t@example.com/', 'https://***@***', 'user name'],
      ['https://admin:s3cr#3t@example.com/?q=1', 'https://***@***', 'user name'],
      [
        'https://admin:s3cr/3t@example.com/x?q=1#f',
        'https://***@example.com/x?***#***',
        'user name',
      ],
      [' https://admin:s3cr#3t@example.com/ ', ' https://***@*** ', 'user name'],
      ['https://admin:s3cr/3t@exa mple.com/', 'https://***@exa mple.com/', 'whitespace'],
      // Whitespace that sat only in the masked user name is not claimed of the echo.
      ['https://ad min:s3cr/3t@example.com/', 'https://***@example.com/', 'user name'],
      // Protocol-relative: the leading "//" is kept, so the echo still names no host.
      ['//admin:s3cr/3t@example.com/?q=1', '//***@example.com/?***', 'names no host'],
      ['//admin:s3cr#3t@example.com', '//***@***', 'names no host'],
      // Scheme-less.
      ['admin:s3cr/3t@example.com', '***@example.com', 'user name'],
      ['admin:s3cr?3t@example.com/x', '***@***', 'user name'],
      ['admin:s3cr#3t@example.com', '***@***', 'user name'],
      // An "@" only in the query or the fragment of an entry that is invalid anyway.
      ['https://bad_-.com-/?admin=s3cr@3t', 'https://***@***', 'user name'],
      ['-bad.com#admin=s3cr@3t', '***@***', 'user name'],
      // Non-HTTP `<name>://` before "@": only http:// and https:// stay outside the mask (#111).
      ['bob://s3cr@host.com', '***@host.com', 'user name'],
      ['bob://@host.com', '***@host.com', 'user name'],
      ['bob:///s3cr@host.com', '***@host.com', 'user name'],
      ['ftp://alice:s3cr@example.com/', '***@example.com/', 'user name'],
      ['ldaps://alice:s3cr@ldap.example.com:636', '***@ldap.example.com:636', 'user name'],
    ])('echoes %j as %j (%s)', (raw, echo, reason) => {
      for (const target of ['dns', 'tls'] as const) {
        const entry = normalizeDomainInput(raw, target);
        expect(entry).toMatchObject({ kind: 'invalid', echo });
        if (entry.kind !== 'invalid') continue;
        expect(entry.error.startsWith(`${JSON.stringify(echo)} `)).toBe(true);
        expect(entry.error).toContain(reason);
        expect(entry.error).not.toMatch(/admin|s3cr|3t|bob|alice|ftp:|ldaps:/);
        // Resent, the echo is the same invalid entry, so its reason stays true of it.
        expect(normalizeDomainInput(echo, target)).toEqual(entry);
      }
    });
  });

  /**
   * Entries are caller-sized text, and every entry is read, deferred ones included. Reading one
   * — masking it when invalid — is timed over entries doubling from 5k to 320k characters (64×)
   * in this thread's CPU time, on both targets, bounded at every size before the next runs.
   */
  describe('linear time', () => {
    const SIZES = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    /** Most thread-CPU microseconds one read on both targets may take at any size. */
    const BOUND_US = 250_000;
    /** Characters read per measurement below 80k, so a small read is timed over a batch. */
    const BATCH_CHARS = 80_000;
    const repeat = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length));

    /**
     * Least thread-CPU microseconds per call over five measurements, each a batch of reads on
     * both targets: a 5k read costs about as much as the timer resolves, and a
     * garbage-collection pause only ever adds time. A measurement already past the bound is
     * returned at once, so a super-linear read fails at that size without finishing the rounds.
     */
    function perCall(input: string): number {
      const calls = Math.max(1, Math.floor(BATCH_CHARS / input.length));
      const read = () => {
        normalizeDomainInput(input, 'tls');
        normalizeDomainInput(input, 'dns');
      };
      read();
      let best = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 5; round++) {
        const start = process.threadCpuUsage();
        for (let i = 0; i < calls; i++) read();
        const used = process.threadCpuUsage(start);
        const cost = (used.user + used.system) / calls;
        if (cost >= BOUND_US) return cost;
        best = Math.min(best, cost);
      }
      return best;
    }

    it.each<[string, (n: number) => string]>([
      ['one long run with no delimiter', (n) => repeat('a', n)],
      ['a digit run', (n) => repeat('1', n)],
      ['user names before "@", repeated', (n) => repeat('a@', n)],
      ['an "@" run', (n) => repeat('@', n)],
      ['one long password', (n) => `https://u:${repeat('p', n)}@example.com/?t=1`],
      ['path segments each with "@"', (n) => `//${repeat('u@/', n)}`],
      ['backslash segments each with "@"', (n) => repeat('\\@', n)],
      ['leading slashes before a user name', (n) => `https://${repeat('/', n)}u@x`],
      ['leading backslashes before a user name', (n) => `${repeat('\\', n)}u@x`],
      ['a query holding "@" runs', (n) => `-bad.com?${repeat('a@', n)}`],
      ['"#" and "@" alternating', (n) => repeat('#@', n)],
      ['a "?" in the user name before a long host', (n) => `https://u:p?w@${repeat('a', n)}`],
      ['a query of "?" runs', (n) => `https://u@example.com/?${repeat('?', n)}`],
      ['a fragment of "#" runs', (n) => `-bad.com#${repeat('#', n)}`],
      ['repeated scheme openers', (n) => repeat('a://', n)],
      ['one long scheme', (n) => `${repeat('a', n)}://x`],
      ['Unicode labels', (n) => repeat('ü.', n)],
      ['a Unicode host in a URL', (n) => `https://${repeat('ü', n)}/`],
      ['a colon run', (n) => repeat(':', n)],
      ['a bracket run', (n) => repeat('[', n)],
      ['a percent run', (n) => repeat('%', n)],
      ['leading whitespace', (n) => `${repeat(' ', n)}a`],
      ['one long line ending in a break', (n) => `${repeat('§1 x', n)}\ny`],
      ['line breaks throughout', (n) => repeat('  \r\n', n)],
      [
        'a long query holding trailing whitespace',
        (n) => `https://example.com/?${repeat('a', n)} b`,
      ],
      [
        'a long fragment holding trailing control char',
        (n) => `https://example.com/#${repeat('a', n)}\x07b`,
      ],
      [
        'a long query and fragment each holding whitespace',
        (n) => `https://example.com/?${repeat('a', n / 2)} b#${repeat('c', n / 2)} d`,
      ],
      ['a long non-HTTP scheme before "@"', (n) => `${repeat('a', n)}://s3cr@host.com`],
    ])(
      'reads %s in time linear in its length',
      (_label, build) => {
        const base = build(SIZES[0] ?? 0);
        const baselines: number[] = [];
        let largest = 0;
        for (const size of SIZES.slice(1)) {
          const cost = perCall(build(size));
          expect(cost, `${size} characters`).toBeLessThan(BOUND_US);
          // Timed again beside each size, so a core switch mid-run cannot skew the ratio.
          baselines.push(perCall(base));
          largest = cost;
        }
        expect(largest / Math.max(...baselines, 0.5)).toBeLessThan(256);
      },
      0,
    );
  });
});
