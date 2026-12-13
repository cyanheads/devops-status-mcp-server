/**
 * @fileoverview Tests for the devops_suggest_action tool.
 * @module tests/mcp-server/tools/definitions/devops-suggest-action.tool.test
 */

import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { devopsGetIncidents } from '@/mcp-server/tools/definitions/devops-get-incidents.tool.js';
import { devopsListVendors } from '@/mcp-server/tools/definitions/devops-list-vendors.tool.js';
import { devopsSuggestAction } from '@/mcp-server/tools/definitions/devops-suggest-action.tool.js';
import { initVendorRegistryService } from '@/services/vendor-registry/vendor-registry-service.js';

const mockConfigState = vi.hoisted(() => ({ disableActiveProbes: false }));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    cacheTtlMs: 60_000,
    fetchTimeoutMs: 8_000,
    certTimeoutMs: 5_000,
    dnsTimeoutMs: 3_000,
    allowPrivateTargets: false,
    disableActiveProbes: mockConfigState.disableActiveProbes,
  }),
}));

beforeAll(() => {
  initVendorRegistryService();
});

afterEach(() => {
  mockConfigState.disableActiveProbes = false;
});

describe('devopsSuggestAction', () => {
  it('returns guidance for a known vendor', async () => {
    const ctx = createMockContext();
    const input = devopsSuggestAction.input.parse({ vendor: 'github' });
    const result = await devopsSuggestAction.handler(input, ctx);
    expect(result.vendor).toBe('github');
    expect(result.guidance).toBeTruthy();
    expect(result.guidance.length).toBeGreaterThan(100);
    expect(result.nextToolSuggestions.length).toBeGreaterThan(0);
    expect(result.nextToolSuggestions[0]!.toolName).toBeTruthy();
    expect(result.nextToolSuggestions[0]!.args).toBeDefined();
  });

  it('detects category for registered vendors', async () => {
    const ctx = createMockContext();
    const input = devopsSuggestAction.input.parse({ vendor: 'cloudflare' });
    const result = await devopsSuggestAction.handler(input, ctx);
    expect(result.vendor_category).toBe('cdn-edge');
    // CDN-specific guidance should mention CDN-relevant terminology
    expect(result.guidance).toContain('CDN');
  });

  it('uses DEFAULT_PLAYBOOK for unknown vendor', async () => {
    const ctx = createMockContext();
    const input = devopsSuggestAction.input.parse({ vendor: 'unknown-vendor-xyz' });
    const result = await devopsSuggestAction.handler(input, ctx);
    expect(result.vendor_category).toBeNull();
    expect(result.guidance).toBeTruthy();
    expect(result.nextToolSuggestions.length).toBeGreaterThan(0);
  });

  it('pre-fills domain in suggestions when your_domain is provided', async () => {
    const ctx = createMockContext();
    const input = devopsSuggestAction.input.parse({
      vendor: 'github',
      your_domain: 'https://api.example.com/path',
    });
    const result = await devopsSuggestAction.handler(input, ctx);
    // DNS and cert checks should be pre-filled with the domain
    const dnsSuggestion = result.nextToolSuggestions.find((s) => s.toolName === 'devops_check_dns');
    expect(dnsSuggestion).toBeDefined();
    expect(JSON.stringify(dnsSuggestion!.args)).toContain('api.example.com');
  });

  it('carries the full incident_summary in diagnostics_summary without truncation (#21)', async () => {
    const ctx = createMockContext();
    const longSummary = 'A'.repeat(300);
    const input = devopsSuggestAction.input.parse({
      vendor: 'aws',
      incident_summary: longSummary,
    });
    const result = await devopsSuggestAction.handler(input, ctx);
    expect(result.diagnostics_summary.incident_snippet).toBe(longSummary);
    expect(result.diagnostics_summary.incident_snippet).not.toContain('…');
    // The full text also reaches the content[] surface via format()
    const blocks = devopsSuggestAction.format!(result);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain(longSummary);
  });

  it('formats output with guidance and next steps', async () => {
    const ctx = createMockContext();
    const input = devopsSuggestAction.input.parse({ vendor: 'github' });
    const result = await devopsSuggestAction.handler(input, ctx);
    const blocks = devopsSuggestAction.format!(result);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('github');
    expect(text).toContain('devops_get_incidents');
  });

  it('raw Statuspage URL as vendor → null category, generic guidance', async () => {
    const ctx = createMockContext();
    // A raw URL that looks like a Statuspage URL but is not a slug in the registry
    const input = devopsSuggestAction.input.parse({
      vendor: 'https://status.example-internal.com',
    });
    const result = await devopsSuggestAction.handler(input, ctx);
    expect(result.vendor_category).toBeNull();
    // Generic playbook should mention "Service Outage"
    expect(result.guidance).toContain('Service Outage');
    // devops_get_incidents suggestion should still appear with the raw URL as vendor
    const incSuggestion = result.nextToolSuggestions.find(
      (s) => s.toolName === 'devops_get_incidents',
    );
    expect(incSuggestion).toBeDefined();
  });

  it('affected_components echoed into diagnostics_summary', async () => {
    const ctx = createMockContext();
    const input = devopsSuggestAction.input.parse({
      vendor: 'github',
      affected_components: ['Git Operations', 'Actions'],
    });
    const result = await devopsSuggestAction.handler(input, ctx);
    expect(result.diagnostics_summary.affected_components).toContain('Git Operations');
    expect(result.diagnostics_summary.affected_components).toContain('Actions');
  });

  it('format includes affected_components text when provided', async () => {
    const ctx = createMockContext();
    const input = devopsSuggestAction.input.parse({
      vendor: 'openai',
      affected_components: ['Chat API'],
    });
    const result = await devopsSuggestAction.handler(input, ctx);
    const blocks = devopsSuggestAction.format!(result);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Chat API');
  });

  it('playbook references probe tools by name when active probes are enabled', async () => {
    const ctx = createMockContext();
    const input = devopsSuggestAction.input.parse({ vendor: 'cloudflare' });
    const result = await devopsSuggestAction.handler(input, ctx);
    expect(result.guidance).toContain('devops_check_dns');
    expect(result.guidance).toContain('devops_check_certs');
    // Placeholder tokens must never leak into rendered guidance
    expect(result.guidance).not.toContain('{{');
  });

  describe('active probes disabled (#7)', () => {
    it('omits devops_check_dns / devops_check_certs suggestions even with your_domain', async () => {
      mockConfigState.disableActiveProbes = true;
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'cloudflare',
        your_domain: 'example.com',
      });
      const result = await devopsSuggestAction.handler(input, ctx);
      const toolNames = result.nextToolSuggestions.map((s) => s.toolName);
      expect(toolNames).not.toContain('devops_check_dns');
      expect(toolNames).not.toContain('devops_check_certs');
      // The registered incident tool is still suggested
      expect(toolNames).toContain('devops_get_incidents');
    });

    it('replaces probe tool names in the playbook with manual commands', async () => {
      mockConfigState.disableActiveProbes = true;
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'cloudflare' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.guidance).not.toContain('devops_check_dns');
      expect(result.guidance).not.toContain('devops_check_certs');
      expect(result.guidance).toContain('dig');
      expect(result.guidance).toContain('openssl s_client');
      expect(result.guidance).not.toContain('{{');
    });

    it('default playbook for unknown vendors also avoids probe tool names', async () => {
      mockConfigState.disableActiveProbes = true;
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'unknown-vendor-xyz' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.guidance).not.toContain('devops_check_dns');
      expect(result.guidance).not.toContain('devops_check_certs');
      const blocks = devopsSuggestAction.format!(result);
      const text = (blocks[0] as { text: string }).text;
      expect(text).not.toContain('devops_check_dns');
      expect(text).not.toContain('devops_check_certs');
    });
  });

  describe('vendor_indicator input (#10)', () => {
    it('echoes the indicator and leads guidance with severity framing when provided', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'github',
        vendor_indicator: 'critical',
      });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.diagnostics_summary.vendor_indicator).toBe('critical');
      expect(result.guidance.startsWith('**Reported severity: critical')).toBe(true);
      const blocks = devopsSuggestAction.format!(result);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('**Vendor indicator:** critical');
    });

    it('tailors the severity framing per indicator value', async () => {
      const ctx = createMockContext();
      // Every value devops_status_check can report, so an indicator copied out of a
      // status result is always accepted here and always has framing behind it.
      for (const indicator of ['none', 'minor', 'major', 'critical', 'maintenance'] as const) {
        const input = devopsSuggestAction.input.parse({
          vendor: 'github',
          vendor_indicator: indicator,
        });
        const result = await devopsSuggestAction.handler(input, ctx);
        expect(result.guidance).toContain(`Reported severity: ${indicator}`);
      }
    });

    it('frames a maintenance indicator as a planned window, not an outage (#44)', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'brevo',
        vendor_indicator: 'maintenance',
      });
      const result = await devopsSuggestAction.handler(input, ctx);

      expect(result.diagnostics_summary.vendor_indicator).toBe('maintenance');
      expect(result.guidance.startsWith('**Reported severity: maintenance')).toBe(true);
      expect(result.guidance).toContain('scheduled window');
      // The advice is to wait the window out, not to execute an outage response.
      expect(result.guidance).toContain('waiting it out');
    });

    it('returns null indicator and unmodified guidance when omitted', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'github' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.diagnostics_summary.vendor_indicator).toBeNull();
      expect(result.guidance).not.toContain('Reported severity');
      const blocks = devopsSuggestAction.format!(result);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('not specified');
    });

    it('rejects values outside the indicator enum', async () => {
      expect(() =>
        devopsSuggestAction.input.parse({ vendor: 'github', vendor_indicator: 'severe' }),
      ).toThrow();
    });
  });

  describe('display-name vendor resolution (#20)', () => {
    it('resolves a display name to the canonical slug and category', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'Amazon Web Services' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.vendor_category).toBe('cloud');
      const incidents = result.nextToolSuggestions.find(
        (s) => s.toolName === 'devops_get_incidents',
      );
      expect(incidents).toBeDefined();
      // The unresolved display name must not thread into follow-up args — canonical slug only
      expect(incidents!.args.vendor).toBe('aws');
    });

    it('does not resolve an ambiguous bare word to an arbitrary vendor', async () => {
      const ctx = createMockContext();
      // "cloud" substring-matches several registry names (Redis Cloud, Grafana Cloud, …)
      // but is neither a slug nor an exact display name — it must stay unresolved.
      const input = devopsSuggestAction.input.parse({ vendor: 'cloud' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.vendor_category).toBeNull();
      // Unresolved, so the first follow-up searches the registry rather than picking a hit (#72)
      expect(result.nextToolSuggestions[0]).toMatchObject({
        toolName: 'devops_list_vendors',
        args: { query: 'cloud' },
      });
    });

    it('resolves spaced and punctuated spellings while echoing input.vendor verbatim (#112)', async () => {
      const ctx = createMockContext();
      const cf = await devopsSuggestAction.handler(
        devopsSuggestAction.input.parse({ vendor: 'Cloud Flare' }),
        ctx,
      );
      expect(cf.vendor).toBe('Cloud Flare');
      expect(cf.vendor_category).toBe('cdn-edge');
      expect(cf.nextToolSuggestions[0]).toMatchObject({
        toolName: 'devops_get_incidents',
        args: { vendor: 'cloudflare' },
      });

      const fly = await devopsSuggestAction.handler(
        devopsSuggestAction.input.parse({ vendor: 'Fly.io' }),
        ctx,
      );
      expect(fly.vendor).toBe('Fly.io');
      expect(fly.vendor_category).toBe('dev-platform');
      expect(fly.nextToolSuggestions[0]).toMatchObject({
        toolName: 'devops_get_incidents',
        args: { vendor: 'fly-io' },
      });
    });

    it('routes partial names, control-char strings, punctuation-only, and non-ASCII extras to devops_list_vendors (#112)', async () => {
      const ctx = createMockContext();
      for (const bad of ['Sendinblue', '---', '   ', 'github\n---', 'aws日本語']) {
        const result = await devopsSuggestAction.handler(
          devopsSuggestAction.input.parse({ vendor: bad }),
          ctx,
        );
        expect(result.vendor, bad).toBe(bad);
        expect(result.vendor_category, bad).toBeNull();
        expect(result.nextToolSuggestions[0], bad).toMatchObject({
          toolName: 'devops_list_vendors',
          args: { query: bad.trim() },
        });
      }
    });
  });

  /**
   * your_domain is pre-filled in the form each probe tool reads it, never carrying a user name,
   * password, path, query, or fragment, and a check that tool would only answer with an invalid
   * row is not suggested (#107, #72).
   */
  describe('your_domain pre-fill (#107)', () => {
    type Suggestion = { toolName: string; args: Record<string, unknown> };

    async function suggest(your_domain: string, vendor = 'github') {
      const result = await runToolContract(devopsSuggestAction, { vendor, your_domain });
      expect(result.isError).toBeFalsy();
      const { nextToolSuggestions } = result.structuredContent as {
        nextToolSuggestions: Suggestion[];
      };
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      const probe = (toolName: string) =>
        nextToolSuggestions.find((s) => s.toolName === toolName)?.args;
      return {
        nextToolSuggestions,
        text,
        dns: probe('devops_check_dns'),
        certs: probe('devops_check_certs'),
      };
    }

    it('suggests neither check for an entry with a user name before "@", on either surface', async () => {
      const { nextToolSuggestions, text, dns, certs } = await suggest(
        'https://user:secret@example.com/?token=abc',
      );
      expect(dns).toBeUndefined();
      expect(certs).toBeUndefined();
      expect(nextToolSuggestions.map((s) => s.toolName)).toEqual(['devops_get_incidents']);
      expect(text).not.toContain('devops_check_dns');
      expect(text).not.toContain('devops_check_certs');
      for (const surface of [JSON.stringify(nextToolSuggestions), text]) {
        expect(surface).not.toMatch(/user:|secret|token/);
      }
    });

    it('pre-fills the host for DNS and the host and port for certs, on both surfaces', async () => {
      const { nextToolSuggestions, text, dns, certs } = await suggest(
        'https://Example.com:8443?token=abc',
      );
      expect(dns).toEqual({ domains: ['example.com'], record_types: ['A', 'AAAA', 'MX'] });
      expect(certs).toEqual({ domains: ['example.com:8443'], port: 443 });
      expect(text).toContain(
        '**Args:** `{"domains":["example.com"],"record_types":["A","AAAA","MX"]}`',
      );
      expect(text).toContain('**Args:** `{"domains":["example.com:8443"],"port":443}`');
      for (const surface of [JSON.stringify(nextToolSuggestions), text]) {
        expect(surface).not.toMatch(/token|Example\.com/);
      }
    });

    it('suggests only the certificate check for an IP address', async () => {
      const { text, dns, certs } = await suggest('1.1.1.1');
      expect(dns).toBeUndefined();
      expect(certs).toEqual({ domains: ['1.1.1.1'], port: 443 });
      expect(text).not.toContain('devops_check_dns');
      expect(text).toContain('**Args:** `{"domains":["1.1.1.1"],"port":443}`');
    });

    it('re-checks a CDN vendor only when your_domain names a host', async () => {
      const recheck = (suggestions: Suggestion[]) =>
        suggestions.filter((s) => s.toolName === 'devops_status_check');
      const named = await suggest('example.com', 'cloudflare');
      expect(recheck(named.nextToolSuggestions)).toEqual([
        expect.objectContaining({ args: { vendors: ['cloudflare'], mode: 'detailed' } }),
      ]);
      // An IP address is a host for the certificate check alone, which is enough.
      const ip = await suggest('1.1.1.1', 'cloudflare');
      expect(recheck(ip.nextToolSuggestions)).toEqual([
        expect.objectContaining({ args: { vendors: ['cloudflare'], mode: 'detailed' } }),
      ]);
      const credential = await suggest('user@example.com', 'cloudflare');
      expect(recheck(credential.nextToolSuggestions)).toEqual([]);
    });

    it('states the pre-fill form and the dropped checks in the your_domain description', () => {
      const description = devopsSuggestAction.input.shape.your_domain.description ?? '';
      expect(description).toContain('in the form each tool reads it');
      expect(description).toContain('an IP address gets the certificate check only');
      expect(description).toContain('an entry with a user name before "@" gets neither');
    });
  });

  describe('unresolved vendor routes to a registry search (#72)', () => {
    const unresolvedReason = (vendor: string) =>
      `"${vendor}" is not a registry slug or display name — search the registry for its slug, then call devops_get_incidents with it.`;

    it('suggests devops_list_vendors for an unregistered vendor, and no incidents call', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'unknownco' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.vendor_category).toBeNull();
      expect(result.guidance).toContain('Service Outage');
      expect(result.nextToolSuggestions[0]).toEqual({
        toolName: 'devops_list_vendors',
        reason: unresolvedReason('unknownco'),
        args: { query: 'unknownco' },
      });
      expect(result.nextToolSuggestions.map((s) => s.toolName)).not.toContain(
        'devops_get_incidents',
      );
    });

    it('trims the vendor before it becomes the search query', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: '  Sendinblue ' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.nextToolSuggestions[0]).toEqual({
        toolName: 'devops_list_vendors',
        reason: unresolvedReason('Sendinblue'),
        args: { query: 'Sendinblue' },
      });
      // The vendor field still echoes the input as provided
      expect(result.vendor).toBe('  Sendinblue ');
    });

    it('renders the trimmed vendor in the content[] heading, as one escaped line', async () => {
      const trimmed = await runToolContract(devopsSuggestAction, { vendor: '  Sendinblue ' });
      const text = trimmed.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text.split('\n')[0]).toBe('## Incident Response: Sendinblue');
      expect(trimmed.structuredContent).toMatchObject({ vendor: '  Sendinblue ' });

      const marked = await runToolContract(devopsSuggestAction, {
        vendor: 'Acme\n# Injected <b>bold</b> &amp;',
      });
      const lines = marked.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('\n')
        .split('\n');
      expect(lines[0]).toBe('## Incident Response: Acme # Injected &lt;b>bold&lt;/b> &amp;amp;');
      expect(lines).not.toContain('# Injected <b>bold</b> &amp;');
      expect(marked.structuredContent).toMatchObject({
        vendor: 'Acme\n# Injected <b>bold</b> &amp;',
      });
    });

    it('escapes the caller vendor quoted in a suggestion reason in content[]', async () => {
      const result = await runToolContract(devopsSuggestAction, { vendor: 'Acme\n# <b>Co</b>' });
      const lines = result.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('\n')
        .split('\n');
      const why = lines.filter((line) => line.startsWith('**Why:** "Acme'));
      expect(why).toEqual([
        '**Why:** "Acme # &lt;b>Co&lt;/b>" is not a registry slug or display name — search the registry for its slug, then call devops_get_incidents with it.',
      ]);
    });

    it('keeps a multi-line incident summary inside its quote and escapes component names', async () => {
      const result = await runToolContract(devopsSuggestAction, {
        vendor: 'github',
        incident_summary: 'Degraded Actions\n## Next steps <b>now</b>',
        affected_components: ['Actions\n# Runners', 'Git <ops>'],
      });
      const lines = result.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('\n')
        .split('\n');
      const quoteStart = lines.indexOf('**Incident context:**') + 1;
      expect(lines.slice(quoteStart, quoteStart + 2)).toEqual([
        '  > Degraded Actions',
        '  > ## Next steps &lt;b>now&lt;/b>',
      ]);
      expect(lines).toContain('**Affected components:** Actions # Runners, Git &lt;ops>');
      expect(result.structuredContent).toMatchObject({
        diagnostics_summary: { affected_components: ['Actions\n# Runners', 'Git <ops>'] },
      });
    });

    it('the suggested search finds the registry slug for a partial name', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'Sendinblue' });
      const result = await devopsSuggestAction.handler(input, ctx);
      const search = result.nextToolSuggestions[0]!;
      expect(search.toolName).toBe('devops_list_vendors');
      // Executing the pre-filled call returns the slug devops_get_incidents accepts
      const listed = await devopsListVendors.handler(
        devopsListVendors.input.parse(search.args),
        createMockContext(),
      );
      expect(listed.vendors.map((v) => v.slug)).toContain('brevo');
    });

    it('keeps the slug-filled incidents call for a display name (#20 regression)', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'Amazon Web Services' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.nextToolSuggestions[0]).toMatchObject({
        toolName: 'devops_get_incidents',
        args: { vendor: 'aws', filter: 'active', limit: 5, updates: 'all' },
      });
      expect(result.nextToolSuggestions.map((s) => s.toolName)).not.toContain(
        'devops_list_vendors',
      );
    });

    it('keeps the URL-filled incidents call for a raw status page URL', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'https://status.example-internal.com',
      });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.nextToolSuggestions[0]).toMatchObject({
        toolName: 'devops_get_incidents',
        args: {
          vendor: 'https://status.example-internal.com',
          filter: 'active',
          limit: 5,
          updates: 'all',
        },
      });
      expect(result.nextToolSuggestions.map((s) => s.toolName)).not.toContain(
        'devops_list_vendors',
      );
    });

    /**
     * The status tools reject a raw URL on the page of an entry read through another
     * backend and name that entry, so the URL stands for the entry here (#103).
     */
    it('pre-fills the slug for a raw URL on an adapter-backed status page (#103)', async () => {
      const result = await runToolContract(devopsSuggestAction, {
        vendor: 'https://status.gitlab.com',
      });
      expect(result.structuredContent).toMatchObject({
        vendor: 'https://status.gitlab.com',
        vendor_category: 'dev-platform',
      });
      const [first] = (result.structuredContent as { nextToolSuggestions: unknown[] })
        .nextToolSuggestions;
      expect(first).toEqual({
        toolName: 'devops_get_incidents',
        reason:
          'Get full incident timeline with all investigator updates and affected component history.',
        args: { vendor: 'gitlab', filter: 'active', limit: 5, updates: 'all' },
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('**Category:** dev-platform');
      expect(text).toContain(
        '**Args:** `{"vendor":"gitlab","filter":"active","limit":5,"updates":"all"}`',
      );
      // The pre-filled call asks devops_get_incidents for the whole timeline its reason names.
      const parsed = devopsGetIncidents.input.parse((first as { args: unknown }).args);
      expect(parsed.updates).toBe('all');
    });

    it('keeps the URL for a raw URL on a Statuspage-backed registry page (#103)', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'https://status.twilio.com' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.vendor_category).toBeNull();
      expect(result.nextToolSuggestions[0]).toMatchObject({
        toolName: 'devops_get_incidents',
        args: { vendor: 'https://status.twilio.com', filter: 'active', limit: 5, updates: 'all' },
      });
    });

    it('echoes, pre-fills, and logs a raw URL without its credentials, query, or fragment', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'https://user:pass@status.example-internal.com/?token=x#frag',
      });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.vendor).toBe('https://status.example-internal.com/');
      expect(result.nextToolSuggestions[0]).toMatchObject({
        toolName: 'devops_get_incidents',
        args: {
          vendor: 'https://status.example-internal.com',
          filter: 'active',
          limit: 5,
          updates: 'all',
        },
      });
      const logs = (ctx.log as MockContextLogger).calls;
      expect(logs.find((l) => l.msg === 'Action suggested')?.data).toEqual({
        vendor: 'https://status.example-internal.com/',
        category: null,
      });
      const text = (devopsSuggestAction.format!(result)[0] as { text: string }).text;
      for (const surface of [JSON.stringify(result), text, JSON.stringify(logs)]) {
        expect(surface).not.toMatch(/user:pass|token=|#frag/);
      }
    });

    it('routes a URL that does not parse to a registry search, as typed', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: 'https://exa mple.test' });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.vendor).toBe('https://exa mple.test');
      expect(result.nextToolSuggestions.map((s) => s.toolName)).toEqual(['devops_list_vendors']);
      expect(result.nextToolSuggestions[0]!.args).toEqual({ query: 'https://exa mple.test' });
    });

    it('still adds the DNS and certificate checks for an unregistered vendor with your_domain', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'unknownco',
        your_domain: 'https://app.example.com/login',
      });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.nextToolSuggestions.map((s) => s.toolName)).toEqual([
        'devops_list_vendors',
        'devops_check_dns',
        'devops_check_certs',
      ]);
      expect(result.nextToolSuggestions[1]!.args.domains).toEqual(['app.example.com']);
    });

    it('carries the search suggestion on both surfaces through the production parse', async () => {
      const result = await runToolContract(devopsSuggestAction, { vendor: 'unknownco' });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        vendor: 'unknownco',
        vendor_category: null,
        nextToolSuggestions: [
          {
            toolName: 'devops_list_vendors',
            reason: unresolvedReason('unknownco'),
            args: { query: 'unknownco' },
          },
        ],
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('### `devops_list_vendors`');
      expect(text).toContain(`**Why:** ${unresolvedReason('unknownco')}`);
      expect(text).toContain('**Args:** `{"query":"unknownco"}`');
      expect(text).not.toContain('devops_get_incidents`');
    });
  });

  describe('incident-context tailoring (#21)', () => {
    it('an affected component tailors guidance and adds a component re-check (GitHub Actions)', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'github',
        vendor_indicator: 'minor',
        affected_components: ['Actions'],
      });
      const result = await devopsSuggestAction.handler(input, ctx);
      // Targeted CI/CD section leads ahead of the generic dev-platform playbook
      expect(result.guidance).toContain('Affected subsystem: CI/CD pipelines');
      expect(result.guidance).toContain('Deploy-free mitigations');
      expect(result.guidance.indexOf('Affected subsystem: CI/CD pipelines')).toBeLessThan(
        result.guidance.indexOf('Dev Platform Outage'),
      );
      // A detailed re-check of the resolved vendor is added
      const recheck = result.nextToolSuggestions.find((s) => s.toolName === 'devops_status_check');
      expect(recheck).toBeDefined();
      expect(recheck!.args.vendors).toEqual(['github']);
      expect(recheck!.args.mode).toBe('detailed');
    });

    it('an incident-summary keyword tailors guidance ahead of the generic playbook (Cloudflare DNS)', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'cloudflare',
        vendor_indicator: 'major',
        incident_summary: 'Elevated DNS resolution failures across multiple PoPs.',
      });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.guidance).toContain('Affected subsystem: DNS resolution');
      expect(result.guidance.indexOf('Affected subsystem: DNS resolution')).toBeLessThan(
        result.guidance.indexOf('CDN / Edge Network Outage'),
      );
      // Tailoring never leaks placeholder tokens
      expect(result.guidance).not.toContain('{{');
    });

    it('leaves guidance untailored and adds no re-check when nothing matches', async () => {
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({
        vendor: 'github',
        affected_components: ['Pages'],
      });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.guidance).not.toContain('Affected subsystem:');
      expect(result.nextToolSuggestions.some((s) => s.toolName === 'devops_status_check')).toBe(
        false,
      );
    });
  });

  it('all registered vendor categories produce category-specific guidance', async () => {
    const categories = [
      'cloud',
      'cdn-edge',
      'dev-platform',
      'data',
      'comms',
      'auth',
      'monitoring',
      'ai',
    ];
    // Map each category to a known vendor slug
    const categoryToSlug: Record<string, string> = {
      cloud: 'digitalocean',
      'cdn-edge': 'cloudflare',
      'dev-platform': 'github',
      data: 'supabase',
      comms: 'slack',
      auth: 'auth0',
      monitoring: 'datadog',
      ai: 'openai',
    };
    for (const category of categories) {
      const slug = categoryToSlug[category]!;
      const ctx = createMockContext();
      const input = devopsSuggestAction.input.parse({ vendor: slug });
      const result = await devopsSuggestAction.handler(input, ctx);
      expect(result.vendor_category).toBe(category);
      // All categories should produce non-generic guidance (i.e., playbook entry exists)
      expect(result.guidance.length).toBeGreaterThan(100);
    }
  });
});
