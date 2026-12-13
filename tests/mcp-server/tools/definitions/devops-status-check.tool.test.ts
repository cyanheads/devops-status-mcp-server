/**
 * @fileoverview Tests for the devops_status_check tool.
 * @module tests/mcp-server/tools/definitions/devops-status-check.tool.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { devopsStatusCheck } from '@/mcp-server/tools/definitions/devops-status-check.tool.js';
import { devopsSuggestAction } from '@/mcp-server/tools/definitions/devops-suggest-action.tool.js';
import {
  buildSuggestActionSuggestions,
  type PreparedVendor,
  summarizeVendorResults,
  type VendorResult,
  vendorRating,
} from '@/mcp-server/tools/definitions/devops-vendor-result.js';
import type { StatuspageSummaryResponse } from '@/services/statuspage/types.js';
import {
  getVendorRegistryService,
  initVendorRegistryService,
} from '@/services/vendor-registry/vendor-registry-service.js';

// Mock the statuspage service module so no HTTP calls go out
vi.mock('@/services/statuspage/statuspage-service.js', async (importOriginal) => {
  // The dispatch layer classifies a raw URL's failures with the real predicate.
  const { lacksStatuspageFields } =
    await importOriginal<typeof import('@/services/statuspage/statuspage-service.js')>();
  const mockFetchSummary = vi.fn();
  return {
    getStatuspageService: () => ({ fetchSummary: mockFetchSummary }),
    initStatuspageService: vi.fn(),
    lacksStatuspageFields,
    _mockFetchSummary: mockFetchSummary,
  };
});

/**
 * Adapter-backed vendors fetch through the shared response cache, keyed by a fixed
 * feed URL; expiring entries at once lets each case serve its own feed body.
 */
vi.mock('@/config/server-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/server-config.js')>();
  return { getServerConfig: () => ({ ...actual.getServerConfig(), cacheTtlMs: -1 }) };
});

// Mock the SSRF guard so tests that pass raw URLs don't make real DNS calls.
// Default: passes (public URL). Individual tests override for block scenarios.
// Sentinel stripping stays real, since the blocked-vendor error text depends on it.
vi.mock('@/utils/ssrf-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/ssrf-guard.js')>()),
  assertSafeUrl: vi.fn().mockResolvedValue(undefined),
  assertSafeDomain: vi.fn().mockResolvedValue(undefined),
  assertSafeResolverIp: vi.fn(),
}));

const ALL_OPERATIONAL: StatuspageSummaryResponse = {
  page: {
    id: 'p1',
    name: 'GitHub',
    time_zone: 'UTC',
    updated_at: '2025-01-01T00:00:00Z',
    url: 'https://www.githubstatus.com',
  },
  status: { indicator: 'none', description: 'All Systems Operational' },
  components: [
    {
      id: 'c1',
      name: 'Git Operations',
      status: 'operational',
      group: false,
      group_id: null,
      description: null,
      position: 1,
      showcase: true,
      only_show_if_degraded: false,
      created_at: '',
      updated_at: '',
    },
  ],
  incidents: [],
  scheduled_maintenances: [],
};

const DEGRADED: StatuspageSummaryResponse = {
  page: {
    id: 'p2',
    name: 'Cloudflare',
    time_zone: 'UTC',
    updated_at: '2025-01-01T00:00:00Z',
    url: 'https://www.cloudflarestatus.com',
  },
  status: { indicator: 'minor', description: 'Minor Service Disruption' },
  components: [
    {
      id: 'c2',
      name: 'CDN',
      status: 'degraded_performance',
      group: false,
      group_id: null,
      description: null,
      position: 1,
      showcase: true,
      only_show_if_degraded: false,
      created_at: '',
      updated_at: '',
    },
  ],
  incidents: [
    {
      id: 'inc1',
      name: 'CDN Slowness',
      impact: 'minor',
      status: 'investigating',
      created_at: '2025-01-01T10:00:00Z',
      started_at: '2025-01-01T10:00:00Z',
      resolved_at: null,
      monitoring_at: null,
      page_id: 'p2',
      shortlink: 'https://stspg.io/inc1',
      components: [],
      incident_updates: [
        {
          id: 'u1',
          body: 'Investigating CDN latency spike.',
          status: 'investigating',
          created_at: '2025-01-01T10:05:00Z',
          display_at: '',
          affected_components: null,
        },
      ],
    },
  ],
  scheduled_maintenances: [],
};

/**
 * A page shaped the way live Statuspage pages actually serve components: a group
 * container carrying `group: true` and no `group_id`, children pointing back at it,
 * `description` omitted entirely on most entries rather than sent as null, and one
 * entry carrying a real description string.
 */
function pageWithComponents(count: number, extraNames: string[] = []): StatuspageSummaryResponse {
  const names = [
    ...Array.from({ length: count }, (_, i) => `Component ${String(i + 1).padStart(3, '0')}`),
    ...extraNames,
  ];
  return {
    ...ALL_OPERATIONAL,
    components: [
      {
        id: 'grp-core',
        name: 'Core Services',
        status: 'operational',
        group: true,
        position: 0,
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      },
      ...names.map((name, i) => ({
        id: `cmp-${i}`,
        name,
        status: 'operational' as const,
        group: false,
        group_id: 'grp-core',
        position: i + 1,
        showcase: true,
        only_show_if_degraded: false,
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
        ...(i === 0 ? { description: 'Primary request path.' } : {}),
      })),
    ],
  };
}

/**
 * A page publishing the non-operational fleet an edge network routinely has open:
 * dozens of components across several statuses, with in-progress maintenance windows
 * sitting in the same list as genuine outages.
 */
function pageWithDegradedFleet(): StatuspageSummaryResponse {
  const entries: Array<readonly [string, 'major_outage' | 'partial_outage' | 'under_maintenance']> =
    [
      ...Array.from({ length: 2 }, (_, i) => [`Edge Major ${i + 1}`, 'major_outage'] as const),
      ...Array.from(
        { length: 26 },
        (_, i) => [`Edge Partial ${String(i + 1).padStart(2, '0')}`, 'partial_outage'] as const,
      ),
      ...Array.from(
        { length: 20 },
        (_, i) => [`Edge Maint ${String(i + 1).padStart(2, '0')}`, 'under_maintenance'] as const,
      ),
    ];
  return {
    ...ALL_OPERATIONAL,
    status: { indicator: 'major', description: 'Partial System Outage' },
    components: [
      {
        id: 'grp-edge',
        name: 'Edge Network',
        status: 'major_outage',
        group: true,
        position: 0,
        created_at: '',
        updated_at: '',
      },
      ...entries.map(([name, status], i) => ({
        id: `cmp-${i}`,
        name,
        status,
        group: false,
        group_id: 'grp-edge',
        description: null,
        position: i + 1,
        showcase: true,
        only_show_if_degraded: false,
        created_at: '',
        updated_at: '',
      })),
    ],
  };
}

/**
 * content[] as a reader sees it: parsed as CommonMark, with escapes resolved and code
 * spans and block quotes reduced to their text, one line per paragraph or heading.
 */
function readable(markdown: string): string {
  return new MarkdownIt()
    .parse(markdown, {})
    .filter((token) => token.type === 'inline')
    .map((token) => (token.children ?? []).map((child) => child.content).join(''))
    .join('\n');
}

/** The sentence a notice ends with wherever a tool serves the `atlassian` umbrella entry (#74). */
const ATLASSIAN_POINTER =
  "atlassian reads an umbrella status page that publishes no components and only cross-product incidents; product outages are posted on each product's own page — check those by slug: jira, confluence, bitbucket, jira-service-management, atlassian-compass, atlassian-developer, trello, opsgenie, atlassian-statuspage, atlassian-guard.";

beforeAll(() => {
  initVendorRegistryService();
});

/** Every vendor here is served by the mocked Statuspage service; a stray real fetch fails loudly. */
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown) => Promise.reject(new Error(`Unmocked fetch: ${String(input)}`))),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Component = StatuspageSummaryResponse['components'][number];
type Incident = NonNullable<StatuspageSummaryResponse['incidents']>[number];

function component(name: string, status: Component['status'], group = false): Component {
  return { id: `c-${name}`, name, status, group, position: 1, created_at: '', updated_at: '' };
}

function incident(
  name: string,
  impact: Incident['impact'],
  startedAt?: string,
  status = 'investigating',
): Incident {
  return {
    id: `i-${name}`,
    name,
    impact,
    status,
    created_at: '2025-03-01T00:00:00Z',
    ...(startedAt ? { started_at: startedAt } : {}),
    resolved_at: null,
    monitoring_at: null,
    page_id: 'p',
    components: [],
    incident_updates: [
      {
        id: `u-${name}`,
        body: `${name} — update`,
        status,
        created_at: '2025-03-01T00:00:00Z',
        display_at: '',
        affected_components: null,
      },
    ],
  };
}

function page(
  name: string,
  indicator: StatuspageSummaryResponse['status']['indicator'],
  components: Component[] = [],
  incidents: Incident[] = [],
): StatuspageSummaryResponse {
  return {
    page: { id: name, name, time_zone: 'UTC', updated_at: '', url: '' },
    status: { indicator, description: `${name} is ${indicator}` },
    components,
    incidents,
    scheduled_maintenances: [],
  };
}

/**
 * A mixed batch keyed by the registry slug whose status page serves it. Qualifying:
 * github (major, mixed incident offsets and undated), npm (indicator none, open minor
 * incidents only, all undated), anthropic (critical, two incidents at the same instant in
 * different offsets, degraded only by a maintenance window), elastic (minor, no
 * incidents). Not qualifying: cloudflare (none; a maintenance window and an
 * impact-none incident), courier (maintenance), twilio (fetch fails).
 */
const MIXED_PAGES: Record<string, StatuspageSummaryResponse> = {
  github: page(
    'GitHub',
    'major',
    [
      component('Git Operations', 'partial_outage'),
      component('Packages', 'under_maintenance'),
      component('Actions', 'major_outage'),
      component('Core', 'major_outage', true),
    ],
    [
      incident('Actions delays', 'minor', '2025-03-01T10:00:00Z'),
      // 11:30Z — the latest instant, though it sorts first as a string.
      incident('Git push failures', 'major', '2025-03-01T03:30:00-08:00'),
      incident('Webhook backlog', 'major'),
      incident('Informational notice', 'none', '2025-03-02T00:00:00Z'),
      incident('Database maintenance', 'maintenance', '2025-03-03T00:00:00Z'),
      incident('Old outage', 'critical', '2025-03-04T00:00:00Z', 'resolved'),
    ],
  ),
  cloudflare: page(
    'Cloudflare',
    'none',
    [component('Lisbon, Portugal - (LIS)', 'under_maintenance')],
    [incident('Scheduled network upgrade notice', 'none', '2025-03-01T00:00:00Z')],
  ),
  npm: page(
    'npm',
    'none',
    [],
    [incident('Slow package installs', 'minor'), incident('Search indexing lag', 'minor')],
  ),
  courier: page(
    'Courier',
    'maintenance',
    [component('Transactional Email', 'under_maintenance')],
    [incident('Planned database upgrade', 'maintenance', '2025-03-01T00:00:00Z')],
  ),
  anthropic: page(
    'Anthropic',
    'critical',
    [component('Fine-tuning', 'under_maintenance')],
    [
      incident('API errors', 'critical', '2025-03-01T12:00:00Z'),
      incident('ChatGPT errors', 'major', '2025-03-01T13:00:00+01:00'),
    ],
  ),
  elastic: page('Elastic', 'minor', [component('Cloud Console', 'degraded_performance')]),
};

/** Route the mocked Statuspage service by URL: MIXED_PAGES, a 503 for twilio, else all-clear. */
async function serveMixedPages() {
  const { _mockFetchSummary } = (await import(
    '@/services/statuspage/statuspage-service.js'
  )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
  const registry = getVendorRegistryService();
  const bySlugUrl = new Map(
    Object.entries(MIXED_PAGES).map(([slug, data]) => [
      registry.getBySlug(slug)!.statuspage_url,
      data,
    ]),
  );
  const twilioUrl = registry.getBySlug('twilio')!.statuspage_url;
  _mockFetchSummary.mockImplementation((url: string) => {
    if (url === twilioUrl) {
      return Promise.reject(
        serviceUnavailable(`HTTP 503 from ${url}/api/v2/summary.json`, {
          reason: 'statuspage_unavailable',
          url,
          status: 503,
        }),
      );
    }
    return Promise.resolve({ data: bySlugUrl.get(url) ?? ALL_OPERATIONAL, cached: false });
  });
}

const MIXED_VENDORS = [
  'GitHub',
  'cloudflare',
  'npm',
  'courier',
  'twilio',
  'nope-vendor',
  'anthropic',
  'elastic',
  'github',
];

describe('devopsStatusCheck', () => {
  it('returns operational result for all-clear vendor', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.vendor).toBe('github');
    expect(result.results[0]!.indicator).toBe('none');
    expect(result.results[0]!.active_incidents).toHaveLength(0);
    expect(result.summary.total).toBe(1);
    expect(result.summary.operational).toBe(1);
    expect(result.summary.degraded).toBe(0);
    expect(result.summary.down).toBe(0);
  });

  it('returns degraded result with incident detail', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: DEGRADED, cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['cloudflare'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results[0]!.indicator).toBe('minor');
    expect(result.results[0]!.degraded_components.length).toBeGreaterThan(0);
    expect(result.results[0]!.active_incidents.length).toBeGreaterThan(0);
    expect(result.results[0]!.active_incidents[0]!.id).toBe('inc1');
    expect(result.summary.degraded).toBe(1);
  });

  it('latest_update is the newest dated update when one update carries no timestamp', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    const [incident] = DEGRADED.incidents!;
    const [update] = incident!.incident_updates;
    _mockFetchSummary.mockResolvedValue({
      data: {
        ...DEGRADED,
        incidents: [
          {
            ...incident!,
            incident_updates: [
              {
                ...update!,
                id: 'u-old',
                body: 'Investigating.',
                created_at: '2025-01-01T10:05:00Z',
              },
              { ...update!, id: 'u-undated', body: 'Undated note.', created_at: '' },
              {
                ...update!,
                id: 'u-new',
                body: 'Fix deployed.',
                created_at: '2025-01-01T11:30:00Z',
              },
            ],
          },
        ],
      },
      cached: false,
    });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['cloudflare'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results[0]!.active_incidents[0]!.latest_update).toBe('Fix deployed.');
  });

  it('throws vendor_not_found when the only vendor is unknown — nothing to return', async () => {
    const result = await runToolContract(devopsStatusCheck, {
      vendors: ['totally-unknown-slug-xyz'],
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'vendor_not_found',
          recovery: { hint: expect.stringContaining('devops_list_vendors') },
        },
      },
    });
  });

  it('names every unresolvable entry when no vendor in the batch resolves (#33)', async () => {
    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['nope-one', 'nope-two'] });
    const err = await Promise.resolve(devopsStatusCheck.handler(input, ctx)).catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    // One round trip must be enough to correct every bad entry, not just the first.
    expect((err as Error).message).toContain('nope-one');
    expect((err as Error).message).toContain('nope-two');
  });

  it('keeps the resolvable vendors when one slug is unresolvable and one URL is blocked (#33)', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });
    const { assertSafeUrl } = await import('@/utils/ssrf-guard.js');
    vi.mocked(assertSafeUrl).mockRejectedValueOnce(
      new Error(
        'SSRF_BLOCKED: URL "http://169.254.169.254" resolves to 169.254.169.254 (link-local / cloud-metadata).',
      ),
    );

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({
      vendors: ['github', 'totally-unknown-slug-xyz', 'http://169.254.169.254', 'cloudflare'],
    });
    const result = await devopsStatusCheck.handler(input, ctx);

    // Every input keeps its slot, in order.
    expect(result.results.map((r) => r.vendor)).toEqual([
      'github',
      'totally-unknown-slug-xyz',
      'http://169.254.169.254',
      'cloudflare',
    ]);
    expect(result.results[0]!.error).toBeUndefined();
    expect(result.results[1]!.error).toContain('is not a known vendor slug');
    // The blocked row carries the guard's sentence whole, internal sentinel stripped.
    expect(result.results[2]!.error).toBe(
      'URL "http://169.254.169.254" resolves to 169.254.169.254 (link-local / cloud-metadata).',
    );
    expect(result.results[3]!.error).toBeUndefined();

    expect(result.summary.total).toBe(4);
    expect(result.summary.operational).toBe(2);
    expect(result.summary.unavailable).toBe(2);
    const { total, operational, degraded, down, maintenance, unavailable } = result.summary;
    expect(operational + degraded + down + maintenance + unavailable).toBe(total);

    // The headline discloses the unavailable count instead of dropping it (#23).
    const text = (devopsStatusCheck.format!(result)[0] as { text: string }).text;
    expect(text).toContain('2 unavailable');
  });

  it('counts a failed status fetch in the unavailable bucket (#23)', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockRejectedValue(
      serviceUnavailable('HTTP 404 from https://www.githubstatus.com/api/v2/summary.json', {
        reason: 'statuspage_unavailable',
        url: 'https://www.githubstatus.com/api/v2/summary.json',
        status: 404,
      }),
    );

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.summary.unavailable).toBe(1);
    const { total, operational, degraded, down, maintenance, unavailable } = result.summary;
    expect(operational + degraded + down + maintenance + unavailable).toBe(total);
    expect((devopsStatusCheck.format!(result)[0] as { text: string }).text).toContain(
      '1 unavailable',
    );
  });

  describe('degraded component rendering (#39)', () => {
    async function renderDegradedFleet() {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchSummary: ReturnType<typeof vi.fn>;
      };
      _mockFetchSummary.mockResolvedValue({ data: pageWithDegradedFleet(), cached: false });

      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const input = devopsStatusCheck.input.parse({ vendors: ['cloudflare'] });
      const result = await devopsStatusCheck.handler(input, ctx);
      return { result, text: (devopsStatusCheck.format!(result)[0] as { text: string }).text };
    }

    it('leads with the count and the per-status breakdown', async () => {
      const { result, text } = await renderDegradedFleet();
      expect(result.results[0]!.degraded_components).toHaveLength(48);
      expect(text).toContain(
        '**Degraded (48):** 2 major_outage, 26 partial_outage, 20 under_maintenance',
      );
    });

    it('renders every component on its own line, uncapped, not one comma-joined paragraph', async () => {
      const { text } = await renderDegradedFleet();
      // The old renderer put every entry on the `**Degraded:**` line as `name (status)`.
      expect(text).not.toContain('Edge Partial 01 (partial_outage),');
      const componentLines = text
        .split('\n')
        .filter((l) => l.startsWith('- ') && l.includes('Edge'));
      // One line each, none dropped — degraded components are never capped.
      expect(componentLines).toHaveLength(48);
      expect(text).toContain('Edge Partial 01');
      expect(text).toContain('Edge Partial 26');
      expect(text).toContain('Edge Maint 20');
      expect(text).toContain('Edge Major 2');
    });

    it('marks a scheduled maintenance window apart from a genuine outage', async () => {
      const { text } = await renderDegradedFleet();
      expect(text).toContain('**under_maintenance (20) — scheduled window, not an outage:**');
      // Every fleet component sits in the "Edge Network" group, which leads each line (#62).
      expect(text).toContain('- 🛠️ Edge Network / Edge Maint 01');
      expect(text).toContain('- 🔴 Edge Network / Edge Major 1');
      expect(text).toContain('- ⚠️ Edge Network / Edge Partial 01');
      expect(text).toContain('**major_outage (2):**');
      expect(text).toContain('**partial_outage (26):**');
      // Worst first, scheduled last.
      expect(text.indexOf('**major_outage (2)')).toBeLessThan(
        text.indexOf('**partial_outage (26)'),
      );
      expect(text.indexOf('**partial_outage (26)')).toBeLessThan(
        text.indexOf('**under_maintenance (20)'),
      );
    });
  });

  it('caps detailed components per vendor and discloses the omission (#36)', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: pageWithComponents(120), cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'], mode: 'detailed' });
    const result = await devopsStatusCheck.handler(input, ctx);

    // The group container is not a component and never counts toward the total.
    expect(result.results[0]!.all_components).toHaveLength(50);
    expect(result.results[0]!.all_components_total).toBe(120);
    expect(getEnrichment(ctx)).toMatchObject({
      truncated: true,
      shown: 50,
      cap: 50,
      totalCount: 120,
    });

    const text = (devopsStatusCheck.format!(result)[0] as { text: string }).text;
    expect(text).toContain('Components (50 of 120)');
  });

  it('the capped-component guidance survives the effective-output parse (#24)', async () => {
    // fetchVendorResults always composed guidance for the cap, but the enrichment
    // block declared no `notice`, so output.extend(enrichment) — the schema behind
    // structuredContent and the content[] trailer — stripped it before either surface.
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: pageWithComponents(120), cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'], mode: 'detailed' });
    const result = await devopsStatusCheck.handler(input, ctx);

    const effectiveOutput = devopsStatusCheck.output.extend(devopsStatusCheck.enrichment!);
    const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

    expect(structured.notice).toContain('70 of 120 components are not shown');
    // Names both ways past the cap, so the guidance is actionable on its own.
    expect(structured.notice).toContain('component_filter');
    expect(structured.notice).toContain('component_limit');
  });

  it('component_filter reaches a component the cap would have dropped (#36)', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    // The named component sits past the default cap, so only the filter can reach it.
    _mockFetchSummary.mockResolvedValue({
      data: pageWithComponents(120, ['Webhook Delivery']),
      cached: false,
    });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({
      vendors: ['github'],
      mode: 'detailed',
      component_filter: 'webhook',
    });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results[0]!.all_components?.map((c) => c.name)).toEqual(['Webhook Delivery']);
    expect(result.results[0]!.all_components_total).toBe(1);
    // Nothing was dropped, so nothing is disclosed.
    expect(getEnrichment(ctx)).toEqual({});
  });

  it('component_limit raises the cap and clears the truncation signal (#36)', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: pageWithComponents(120), cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({
      vendors: ['github'],
      mode: 'detailed',
      component_limit: 200,
    });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results[0]!.all_components).toHaveLength(120);
    expect(result.results[0]!.all_components_total).toBe(120);
    expect(getEnrichment(ctx)).toEqual({});

    // Uncapped results carry no enrichment, so the effective output must still parse.
    const effectiveOutput = devopsStatusCheck.output.extend(devopsStatusCheck.enrichment!);
    expect(() => effectiveOutput.parse({ ...result, ...getEnrichment(ctx) })).not.toThrow();
  });

  /**
   * Paging past the per-call cap (#82): component_offset skips a vendor's components after
   * component_filter and before component_limit, and next_component_offset says where its
   * list continues. The truncation signal, its counts, and the notice follow the page.
   */
  describe('component_offset (#82)', () => {
    const TOTAL = 542;
    const ALL_NAMES = Array.from(
      { length: TOTAL },
      (_, i) => `Component ${String(i + 1).padStart(3, '0')}`,
    );
    const CONTINUE =
      'Continue a capped list with devops_status_check, passing that vendor, mode: "detailed", and its next_component_offset as component_offset.';

    /** 542 leaves in one group — one degraded on the first page, one past 500 — and an open incident. */
    function largePage(): StatuspageSummaryResponse {
      const base = pageWithComponents(TOTAL);
      const degraded: Record<string, Component['status']> = {
        'Component 003': 'degraded_performance',
        'Component 520': 'major_outage',
      };
      return {
        ...base,
        status: { indicator: 'minor', description: 'Minor Service Disruption' },
        components: base.components.map((c) =>
          degraded[c.name] ? { ...c, status: degraded[c.name]! } : c,
        ),
        incidents: [incident('Trace ingestion delays', 'minor', '2025-03-01T10:00:00Z')],
      };
    }

    type PagedResult = {
      results: VendorResult[];
      notice?: string;
      truncated?: boolean;
      shown?: number;
      cap?: number;
      totalCount?: number;
    };

    beforeEach(async () => {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      _mockFetchSummary.mockReset();
      _mockFetchSummary.mockResolvedValue({ data: largePage(), cached: false });
    });

    async function check(args: Record<string, unknown>) {
      const result = await runToolContract(devopsStatusCheck, {
        vendors: ['grafana-cloud'],
        mode: 'detailed',
        ...args,
      } as never);
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      const structured = result.structuredContent as PagedResult;
      return { result, structured, vendor: structured.results[0]!, text: readable(text) };
    }

    it('pages a list past the 500 cap so every component is listed exactly once', async () => {
      const first = await check({ component_limit: 500 });
      expect(first.vendor.all_components).toHaveLength(500);
      expect(first.vendor.all_components_total).toBe(TOTAL);
      expect(first.vendor.next_component_offset).toBe(500);
      expect(first.structured).toMatchObject({
        truncated: true,
        shown: 500,
        cap: 500,
        totalCount: TOTAL,
      });

      const last = await check({
        component_limit: 500,
        component_offset: first.vendor.next_component_offset,
      });
      expect(last.vendor.all_components).toHaveLength(42);
      expect(last.vendor.all_components_total).toBe(TOTAL);
      expect(last.vendor).not.toHaveProperty('next_component_offset');
      expect(last.structured.truncated).toBeUndefined();
      expect(last.structured.notice).toBeUndefined();

      const listed = [...first.vendor.all_components!, ...last.vendor.all_components!];
      expect(listed.map((c) => c.name)).toEqual(ALL_NAMES);
    });

    it('follows next_component_offset across several pages of the same list', async () => {
      const pages: Array<[number, number, number | undefined, boolean | undefined]> = [];
      const names: string[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined && pages.length < 10) {
        const { structured, vendor }: Awaited<ReturnType<typeof check>> = await check({
          component_limit: 200,
          component_offset: offset,
        });
        pages.push([
          offset,
          vendor.all_components!.length,
          vendor.next_component_offset,
          structured.truncated,
        ]);
        names.push(...vendor.all_components!.map((c) => c.name));
        offset = vendor.next_component_offset;
      }
      expect(pages).toEqual([
        [0, 200, 200, true],
        [200, 200, 400, true],
        [400, 142, undefined, undefined],
      ]);
      expect(names).toEqual(ALL_NAMES);
    });

    it('pages within the component_filter set, and all_components_total stays its size', async () => {
      // "component 1" matches Component 100 through Component 199.
      const middle = await check({
        component_filter: 'component 1',
        component_limit: 30,
        component_offset: 30,
      });
      expect(middle.vendor.all_components!.map((c) => c.name)).toEqual(
        Array.from({ length: 30 }, (_, i) => `Component ${130 + i}`),
      );
      expect(middle.vendor.all_components_total).toBe(100);
      expect(middle.vendor.next_component_offset).toBe(60);
      expect(middle.structured).toMatchObject({ truncated: true, shown: 30, totalCount: 100 });
      // The continuation keeps the filter, or the offset would index a different list.
      expect(middle.structured.notice).toBe(
        '40 of 100 components after this page are not shown — component lists are capped at 30 per vendor. Continue a capped list with devops_status_check, passing that vendor, mode: "detailed", the same component_filter, and its next_component_offset as component_offset. Set component_filter to reach a specific component, or raise component_limit.',
      );

      const last = await check({
        component_filter: 'component 1',
        component_limit: 30,
        component_offset: 90,
      });
      expect(last.vendor.all_components!.map((c) => c.name)).toEqual(
        Array.from({ length: 10 }, (_, i) => `Component ${190 + i}`),
      );
      expect(last.vendor.all_components_total).toBe(100);
      expect(last.vendor).not.toHaveProperty('next_component_offset');
      expect(last.structured.notice).toBeUndefined();
    });

    it('counts only the components past the page in the notice, never those before it', async () => {
      const { structured, vendor, text } = await check({
        component_limit: 50,
        component_offset: 100,
      });
      expect(vendor.all_components!.map((c) => c.name)).toEqual(ALL_NAMES.slice(100, 150));
      expect(vendor.next_component_offset).toBe(150);
      expect(structured).toMatchObject({ truncated: true, shown: 50, cap: 50, totalCount: TOTAL });
      const notice = `392 of 542 components after this page are not shown — component lists are capped at 50 per vendor. ${CONTINUE} Set component_filter to reach a specific component, or raise component_limit.`;
      expect(structured.notice).toBe(notice);
      expect(text).toContain(notice);
    });

    it('returns an empty list and a notice for an offset at or past the end, without an error', async () => {
      for (const offset of [TOTAL, 10_000]) {
        const { result, structured, vendor, text } = await check({
          component_limit: 50,
          component_offset: offset,
        });
        expect(result.isError).toBeFalsy();
        expect(vendor.error).toBeUndefined();
        expect(vendor.all_components).toEqual([]);
        expect(vendor.all_components_total).toBe(TOTAL);
        expect(vendor).not.toHaveProperty('next_component_offset');
        expect(structured.truncated).toBeUndefined();
        const notice = `component_offset ${offset} is past the last component of grafana-cloud (542 components), so all_components is empty there. Pass a smaller component_offset, or 0 to start from the first component.`;
        expect(structured.notice).toBe(notice);
        expect(text).toContain(notice);
      }

      const filtered = await check({ component_filter: 'component 1', component_offset: 100 });
      expect(filtered.vendor.all_components).toEqual([]);
      expect(filtered.structured.notice).toBe(
        'component_offset 100 is past the last component of grafana-cloud (100 components matching component_filter), so all_components is empty there. Pass a smaller component_offset, or 0 to start from the first component.',
      );

      // A filter that matches nothing is a filter miss, whatever the offset.
      const missed = await check({ component_filter: 'zzz', component_offset: 10 });
      expect(missed.structured.notice).toBe(
        'component_filter "zzz" matched no component of grafana-cloud (542 published). It matches component and group names as a case-insensitive substring; call again without component_filter to list them.',
      );
    });

    it('repeats degraded_components and active_incidents identically on every page', async () => {
      const first = await check({ component_limit: 500 });
      const last = await check({ component_limit: 500, component_offset: 500 });
      expect(first.vendor.degraded_components.map((c) => c.name)).toEqual([
        'Component 003',
        'Component 520',
      ]);
      expect(first.vendor.active_incidents).toHaveLength(1);
      expect(last.vendor.degraded_components).toEqual(first.vendor.degraded_components);
      expect(last.vendor.active_incidents).toEqual(first.vendor.active_incidents);
    });

    it('is ignored in summary mode', async () => {
      const plain = await check({ mode: 'summary' });
      const offset = await check({ mode: 'summary', component_offset: 500 });
      const comparable = (r: VendorResult) => ({ ...r, checked_at: '' });
      expect(comparable(offset.vendor)).toEqual(comparable(plain.vendor));
      expect(offset.vendor).not.toHaveProperty('all_components');
      expect(offset.vendor).not.toHaveProperty('next_component_offset');
      expect(offset.structured.notice).toBeUndefined();
    });

    it('renders the page range and next_component_offset in content[]', async () => {
      const first = await check({ component_limit: 500 });
      expect(first.text).toContain('Components (500 of 542):');
      expect(first.text).toContain('next_component_offset: 500');

      const middle = await check({ component_limit: 50, component_offset: 100 });
      expect(middle.text).toContain('Components (101–150 of 542):');
      expect(middle.text).toContain('next_component_offset: 150');

      const last = await check({ component_limit: 500, component_offset: 500 });
      expect(last.text).toContain('Components (501–542 of 542):');
      expect(last.text).toContain('Core Services / Component 542: operational');
      expect(last.text).not.toContain('next_component_offset');
    });

    it('defaults to 0 and rejects a negative or fractional offset', () => {
      expect(devopsStatusCheck.input.parse({ vendors: ['github'] }).component_offset).toBe(0);
      for (const component_offset of [-1, 1.5]) {
        expect(
          devopsStatusCheck.input.safeParse({ vendors: ['github'], component_offset }).success,
        ).toBe(false);
      }
    });
  });

  it('detailed mode adds all_components and scheduled_maintenances fields', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'], mode: 'detailed' });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results[0]!.all_components).toBeDefined();
    expect(result.results[0]!.scheduled_maintenances).toBeDefined();
  });

  it('formats output with vendor name and indicator', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'] });
    const result = await devopsStatusCheck.handler(input, ctx);
    const blocks = devopsStatusCheck.format!(result);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('GitHub');
    expect(text).toContain('none');
  });

  it('reports an unreachable vendor inline while other vendors still succeed', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    // First call (github) succeeds, second (cloudflare) fails the way the service
    // layer now fails: a contract-carrying McpError, not a bare Error.
    _mockFetchSummary
      .mockResolvedValueOnce({ data: ALL_OPERATIONAL, cached: false })
      .mockRejectedValueOnce(
        serviceUnavailable('HTTP 503 from https://www.cloudflarestatus.com/api/v2/summary.json', {
          reason: 'statuspage_unavailable',
          url: 'https://www.cloudflarestatus.com/api/v2/summary.json',
          status: 503,
        }),
      );

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github', 'cloudflare'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    // Both vendors appear — allSettled semantics
    expect(result.results).toHaveLength(2);
    expect(result.results[0]!.indicator).toBe('none'); // github ok
    // The authored message reaches the caller intact, naming status and URL.
    expect(result.results[1]!.error).toBe(
      'HTTP 503 from https://www.cloudflarestatus.com/api/v2/summary.json',
    );
    expect(result.summary.total).toBe(2);
    expect(result.summary.operational).toBe(1);
  });

  it('never puts a raw runtime TypeError message in a per-vendor error (#32)', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockRejectedValue(
      new TypeError("undefined is not an object (evaluating 'data.components.filter')"),
    );

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    const error = result.results[0]?.error ?? '';
    expect(error).not.toContain('undefined is not an object');
    expect(error).not.toContain('data.components.filter');
    expect(error).toMatch(/unexpected response/i);
    // Still counted as unchecked, not as operational.
    expect(result.summary.operational).toBe(0);
  });

  it('does not declare a statuspage_unavailable contract it can never throw (#32)', () => {
    // Every vendor is fetched under Promise.allSettled, so an unreachable vendor is
    // reported in that vendor's `error` field and never surfaces as a JSON-RPC error.
    const reasons = devopsStatusCheck.errors?.map((e) => e.reason) ?? [];
    expect(reasons).not.toContain('statuspage_unavailable');
    expect(reasons).toEqual(
      expect.arrayContaining(['vendor_not_found', 'target_blocked', 'statuspage_not_found']),
    );
  });

  it('accepts a raw Statuspage URL in place of a slug', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const rawUrl = 'https://www.githubstatus.com';
    const input = devopsStatusCheck.input.parse({ vendors: [rawUrl] });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.vendor).toBe(rawUrl);
    expect(result.results[0]!.statuspage_url).toBe(rawUrl);
  });

  it('indicator: critical maps to down count in summary', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    const CRITICAL_RESPONSE = {
      ...ALL_OPERATIONAL,
      status: { indicator: 'critical' as const, description: 'Major Outage' },
    };
    _mockFetchSummary.mockResolvedValue({ data: CRITICAL_RESPONSE, cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results[0]!.indicator).toBe('critical');
    expect(result.summary.down).toBe(1);
    expect(result.summary.operational).toBe(0);
  });

  /**
   * A page publishes `indicator: "maintenance"` while a window is open. It is
   * neither a fault nor all-clear, so it carries through to its own bucket and
   * its own icon rather than being folded into an existing one.
   */
  describe('indicator: maintenance (#44)', () => {
    const MAINTENANCE_RESPONSE: StatuspageSummaryResponse = {
      ...ALL_OPERATIONAL,
      status: { indicator: 'maintenance', description: 'Under Maintenance' },
      components: [
        {
          id: 'c1',
          name: 'Transactional Email',
          status: 'under_maintenance',
          group: false,
          group_id: null,
          description: null,
          position: 1,
          showcase: true,
          only_show_if_degraded: false,
          created_at: '',
          updated_at: '',
        },
      ],
    };

    async function checkMaintenanceVendor() {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchSummary: ReturnType<typeof vi.fn>;
      };
      _mockFetchSummary.mockResolvedValue({ data: MAINTENANCE_RESPONSE, cached: false });

      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const input = devopsStatusCheck.input.parse({ vendors: ['courier'] });
      return await devopsStatusCheck.handler(input, ctx);
    }

    it('carries the published indicator through to the caller, unmapped', async () => {
      const result = await checkMaintenanceVendor();

      expect(result.results[0]!.indicator).toBe('maintenance');
      expect(result.results[0]!.description).toBe('Under Maintenance');
      expect(result.results[0]!.error).toBeUndefined();
      // The value has to survive the declared output contract, not just the handler.
      expect(() => devopsStatusCheck.output.parse(result)).not.toThrow();
    });

    it('lands in the maintenance bucket only, and the buckets still partition', async () => {
      const result = await checkMaintenanceVendor();

      expect(result.summary.maintenance).toBe(1);
      expect(result.summary.operational).toBe(0);
      expect(result.summary.degraded).toBe(0);
      expect(result.summary.down).toBe(0);
      expect(result.summary.unavailable).toBe(0);
      const { total, operational, degraded, down, maintenance, unavailable } = result.summary;
      expect(operational + degraded + down + maintenance + unavailable).toBe(total);
    });

    it('renders with the scheduled-window icon and discloses the count', async () => {
      const result = await checkMaintenanceVendor();
      const text = (devopsStatusCheck.format!(result)[0] as { text: string }).text;

      // Same glyph the degraded-component list marks a scheduled window with.
      expect(text).toContain('### 🛠️');
      expect(text).toContain('**Indicator:** maintenance');
      expect(text).toContain('1 maintenance');
      // Not an outage and not all clear.
      expect(text).not.toContain('### 🔴');
      expect(text).not.toContain('### ✅');
    });
  });

  it('indicator: major maps to degraded count in summary', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    const MAJOR_RESPONSE = {
      ...ALL_OPERATIONAL,
      status: { indicator: 'major' as const, description: 'Major Degradation' },
    };
    _mockFetchSummary.mockResolvedValue({ data: MAJOR_RESPONSE, cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    expect(result.results[0]!.indicator).toBe('major');
    expect(result.summary.degraded).toBe(1);
    expect(result.summary.down).toBe(0);
  });

  /**
   * A vendor is counted at the worse of its published indicator and its worst open incident
   * rated minor or worse (#87). Statuspage blends the indicator from component statuses, so a
   * page reads `none` beside an incident whose impact was set to minor or major by override.
   * The rule is tabled here, at its seam; the per-tool cases below and in the watch-stack
   * suite prove only the wiring.
   */
  describe('vendor rating: the worse of indicator and open incidents (#87)', () => {
    type Indicator = VendorResult['indicator'];
    type Bucket = 'operational' | 'degraded' | 'down' | 'maintenance';

    function rated(indicator: Indicator, impacts: readonly Indicator[]): VendorResult {
      return {
        vendor: 'example',
        slug: 'example',
        name: 'Example',
        indicator,
        description: `Example is ${indicator}`,
        degraded_components: [],
        active_incidents: impacts.map((impact, i) => ({
          id: `i${i}`,
          name: `Incident ${i}`,
          impact,
          status: 'monitoring',
          started_at: null,
          latest_update: '',
        })),
        cached: false,
        checked_at: '2026-10-30T00:00:00Z',
        statuspage_url: 'https://status.example.test',
      };
    }

    const PREPARED: PreparedVendor = {
      ok: true,
      input: 'example',
      target: {
        url: 'https://status.example.test',
        name: 'Example',
        slug: 'example',
        api_type: 'statuspage',
      },
    };

    const EMPTY_SUMMARY = {
      total: 1,
      operational: 0,
      degraded: 0,
      down: 0,
      maintenance: 0,
      unavailable: 0,
    };

    // [published indicator, open incident impacts, rating, bucket]
    const TABLE: ReadonlyArray<readonly [Indicator, Indicator[], Indicator, Bucket]> = [
      ['none', [], 'none', 'operational'],
      // An informational notice and a window folded into the incident list never count.
      ['none', ['none', 'maintenance'], 'none', 'operational'],
      ['none', ['minor'], 'minor', 'degraded'],
      ['none', ['major'], 'major', 'degraded'],
      ['none', ['critical'], 'critical', 'down'],
      // The worst open incident rates, wherever it is listed.
      ['none', ['minor', 'critical', 'none'], 'critical', 'down'],
      ['minor', ['major'], 'major', 'degraded'],
      // An incident never lowers what the vendor published.
      ['major', ['minor'], 'major', 'degraded'],
      ['critical', ['minor', 'none'], 'critical', 'down'],
      ['maintenance', [], 'maintenance', 'maintenance'],
      ['maintenance', ['maintenance', 'none'], 'maintenance', 'maintenance'],
      // An outage outranks a window.
      ['maintenance', ['minor'], 'minor', 'degraded'],
      ['maintenance', ['critical'], 'critical', 'down'],
    ];

    it.each(TABLE)(
      'indicator %s with open incidents %j rates %s and counts as %s',
      (indicator, impacts, rating, bucket) => {
        const result = rated(indicator, impacts);

        expect(vendorRating(result)).toBe(rating);
        expect(summarizeVendorResults([result])).toEqual({ ...EMPTY_SUMMARY, [bucket]: 1 });
        // A suggestion goes to exactly the vendors counted as a fault, never to one counted
        // operational or in a window.
        expect(buildSuggestActionSuggestions([PREPARED], [result])).toHaveLength(
          bucket === 'degraded' || bucket === 'down' ? 1 : 0,
        );
      },
    );

    it('partitions a whole batch, with an unchecked vendor unavailable', () => {
      const batch = [
        ...TABLE.map(([indicator, impacts]) => rated(indicator, impacts)),
        { ...rated('none', []), error: 'HTTP 503 from https://status.example.test' },
      ];

      expect(summarizeVendorResults(batch)).toEqual({
        total: 14,
        operational: 2,
        degraded: 5,
        down: 4,
        maintenance: 2,
        unavailable: 1,
      });
    });
  });

  describe('a vendor counted by an open incident under indicator none (#87)', () => {
    /** linode on 2026-10-30: indicator none, one minor incident among impact-none advisories. */
    const LINODE = page(
      'Linode',
      'none',
      [component('ID-CGK (Jakarta)', 'operational')],
      [
        incident('Customer Security Advisory', 'none', '2026-10-30T18:10:58Z'),
        incident('Connectivity Issue', 'minor', '2026-10-25T13:54:31Z', 'monitoring'),
        incident('Planned upgrade', 'maintenance', '2026-10-28T20:17:01Z', 'in_progress'),
      ],
    );

    async function serve(data: StatuspageSummaryResponse) {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      _mockFetchSummary.mockResolvedValue({ data, cached: false });
    }

    it('counts it degraded on both surfaces and keeps the published indicator', async () => {
      await serve(LINODE);
      const call = await runToolContract(devopsStatusCheck, { vendors: ['linode'] });

      expect(call.isError).toBeFalsy();
      const structured = call.structuredContent as {
        results: VendorResult[];
        summary: Record<string, number>;
      };
      expect(structured.results[0]!.indicator).toBe('none');
      expect(structured.summary).toEqual({
        total: 1,
        operational: 0,
        degraded: 1,
        down: 0,
        maintenance: 0,
        unavailable: 0,
      });

      const text = readable(call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
      expect(text).toContain('✅ 0 operational');
      expect(text).toContain('⚠️ 1 degraded');
      // The vendor's heading follows the rating, while its line still reports the indicator.
      expect(text).toContain('⚠️ Linode (linode)');
      expect(text).toContain('Indicator: none');
    });

    it('stays operational when its open incidents are rated none or maintenance', async () => {
      await serve({
        ...LINODE,
        incidents: LINODE.incidents!.filter((i) => i.impact !== 'minor'),
      });
      const call = await runToolContract(devopsStatusCheck, { vendors: ['linode'] });

      const structured = call.structuredContent as { summary: Record<string, number> };
      expect(structured.summary.operational).toBe(1);
      expect(structured.summary.degraded).toBe(0);
      const text = readable(call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
      expect(text).toContain('✅ Linode (linode)');
    });
  });

  it('group components are excluded from degraded_components', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    const WITH_GROUP_COMPONENT = {
      ...ALL_OPERATIONAL,
      status: { indicator: 'minor' as const, description: 'Minor Degradation' },
      components: [
        {
          id: 'grp1',
          name: 'Group Header',
          status: 'partial_outage' as const,
          group: true, // group component — must be excluded
          group_id: null,
          description: null,
          position: 0,
          showcase: false,
          only_show_if_degraded: false,
          created_at: '',
          updated_at: '',
        },
        {
          id: 'c2',
          name: 'Real Component',
          status: 'degraded_performance' as const,
          group: false,
          group_id: 'grp1',
          description: null,
          position: 1,
          showcase: true,
          only_show_if_degraded: false,
          created_at: '',
          updated_at: '',
        },
      ],
    };
    _mockFetchSummary.mockResolvedValue({ data: WITH_GROUP_COMPONENT, cached: false });

    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const input = devopsStatusCheck.input.parse({ vendors: ['github'] });
    const result = await devopsStatusCheck.handler(input, ctx);

    // Only the non-group degraded component should appear
    expect(result.results[0]!.degraded_components).toHaveLength(1);
    expect(result.results[0]!.degraded_components[0]!.name).toBe('Real Component');
  });

  it('adapter-backed vendor (aws) resolves without touching the Statuspage service (#12)', async () => {
    // The aws slug dispatches to the AWS Health adapter — global fetch serves the
    // (UTF-16) feed and the mocked Statuspage service must stay untouched.
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchSummary: ReturnType<typeof vi.fn>;
    };
    _mockFetchSummary.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array(Buffer.from('[]', 'utf16le')).buffer),
      }),
    );
    try {
      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const input = devopsStatusCheck.input.parse({ vendors: ['aws'] });
      const result = await devopsStatusCheck.handler(input, ctx);

      expect(result.results[0]!.indicator).toBe('none');
      expect(result.results[0]!.name).toBe('Amazon Web Services');
      expect(result.results[0]!.error).toBeUndefined();
      expect(_mockFetchSummary).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('SSRF guard integration', () => {
    afterEach(() => vi.clearAllMocks());

    it('throws target_blocked for a raw URL that the guard rejects', async () => {
      const { assertSafeUrl } = await import('@/utils/ssrf-guard.js');
      vi.mocked(assertSafeUrl).mockRejectedValueOnce(
        new Error(
          'SSRF_BLOCKED: URL "http://169.254.169.254" resolves to 169.254.169.254 (link-local / cloud-metadata).',
        ),
      );

      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const input = devopsStatusCheck.input.parse({ vendors: ['http://169.254.169.254'] });
      await expect(devopsStatusCheck.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'target_blocked' },
        message:
          'None of the 1 requested vendors could be checked. URL "http://169.254.169.254" resolves to 169.254.169.254 (link-local / cloud-metadata).',
      });
    });

    it('does NOT call assertSafeUrl for registry slugs (public, pre-verified)', async () => {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchSummary: ReturnType<typeof vi.fn>;
      };
      _mockFetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

      const { assertSafeUrl } = await import('@/utils/ssrf-guard.js');
      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const input = devopsStatusCheck.input.parse({ vendors: ['github'] });
      await devopsStatusCheck.handler(input, ctx);

      // Guard must not fire for registry slugs — they're pre-verified
      expect(vi.mocked(assertSafeUrl)).not.toHaveBeenCalled();
    });

    /**
     * Several live pages omit `incidents` / `scheduled_maintenances` rather than
     * sending `[]`. Dereferencing them unguarded throws a TypeError that
     * `Promise.allSettled` turns into a per-vendor failure on a healthy page.
     */
    it('reports a healthy vendor whose summary omits the incident arrays', async () => {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchSummary: ReturnType<typeof vi.fn>;
      };
      const { incidents: _i, scheduled_maintenances: _m, ...sparse } = ALL_OPERATIONAL;
      _mockFetchSummary.mockResolvedValue({ data: sparse, cached: false });

      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const input = devopsStatusCheck.input.parse({ vendors: ['github'], mode: 'detailed' });
      const result = await devopsStatusCheck.handler(input, ctx);

      expect(result.results[0]?.error).toBeUndefined();
      expect(result.results[0]?.indicator).toBe('none');
      expect(result.results[0]?.active_incidents).toEqual([]);
      expect(result.results[0]?.scheduled_maintenances).toEqual([]);
    });
  });

  describe('nextToolSuggestions → devops_suggest_action (#47)', () => {
    type Suggestion = { toolName: string; reason: string; args: Record<string, unknown> };

    beforeEach(async () => {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      _mockFetchSummary.mockReset();
    });

    async function checkMixed() {
      await serveMixedPages();
      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const result = await devopsStatusCheck.handler(
        devopsStatusCheck.input.parse({ vendors: MIXED_VENDORS }),
        ctx,
      );
      return { result, ctx };
    }

    it('leaves every existing field of a mixed batch as it was', async () => {
      const { result, ctx } = await checkMixed();

      expect(
        result.results.map((r) => ({
          vendor: r.vendor,
          name: r.name,
          indicator: r.indicator,
          degraded: r.degraded_components.map((c) => `${c.name}:${c.status}`),
          incidents: r.active_incidents.map((i) => `${i.name}:${i.impact}:${i.started_at ?? '-'}`),
          error: r.error !== undefined,
        })),
      ).toEqual([
        {
          vendor: 'GitHub',
          name: 'GitHub',
          indicator: 'major',
          degraded: [
            'Git Operations:partial_outage',
            'Packages:under_maintenance',
            'Actions:major_outage',
          ],
          incidents: [
            'Actions delays:minor:2025-03-01T10:00:00Z',
            'Git push failures:major:2025-03-01T03:30:00-08:00',
            'Webhook backlog:major:-',
            'Informational notice:none:2025-03-02T00:00:00Z',
            'Database maintenance:maintenance:2025-03-03T00:00:00Z',
          ],
          error: false,
        },
        {
          vendor: 'cloudflare',
          name: 'Cloudflare',
          indicator: 'none',
          degraded: ['Lisbon, Portugal - (LIS):under_maintenance'],
          incidents: ['Scheduled network upgrade notice:none:2025-03-01T00:00:00Z'],
          error: false,
        },
        {
          vendor: 'npm',
          name: 'npm',
          indicator: 'none',
          degraded: [],
          incidents: ['Slow package installs:minor:-', 'Search indexing lag:minor:-'],
          error: false,
        },
        {
          vendor: 'courier',
          name: 'Courier',
          indicator: 'maintenance',
          degraded: ['Transactional Email:under_maintenance'],
          incidents: ['Planned database upgrade:maintenance:2025-03-01T00:00:00Z'],
          error: false,
        },
        {
          vendor: 'twilio',
          name: 'Twilio',
          indicator: 'none',
          degraded: [],
          incidents: [],
          error: true,
        },
        {
          vendor: 'nope-vendor',
          name: 'nope-vendor',
          indicator: 'none',
          degraded: [],
          incidents: [],
          error: true,
        },
        {
          vendor: 'anthropic',
          name: 'Anthropic',
          indicator: 'critical',
          degraded: ['Fine-tuning:under_maintenance'],
          incidents: [
            'API errors:critical:2025-03-01T12:00:00Z',
            'ChatGPT errors:major:2025-03-01T13:00:00+01:00',
          ],
          error: false,
        },
        {
          vendor: 'elastic',
          name: 'Elastic',
          indicator: 'minor',
          degraded: ['Cloud Console:degraded_performance'],
          incidents: [],
          error: false,
        },
        {
          vendor: 'github',
          name: 'GitHub',
          indicator: 'major',
          degraded: [
            'Git Operations:partial_outage',
            'Packages:under_maintenance',
            'Actions:major_outage',
          ],
          incidents: [
            'Actions delays:minor:2025-03-01T10:00:00Z',
            'Git push failures:major:2025-03-01T03:30:00-08:00',
            'Webhook backlog:major:-',
            'Informational notice:none:2025-03-02T00:00:00Z',
            'Database maintenance:maintenance:2025-03-03T00:00:00Z',
          ],
          error: false,
        },
      ]);
      /**
       * npm reads none with open minor incidents, so it counts degraded beside the vendors
       * degraded by indicator (#87); cloudflare's open incident is rated none and its
       * component is in a window, so it stays operational.
       */
      expect(result.summary).toEqual({
        total: 9,
        operational: 1,
        degraded: 4,
        down: 1,
        maintenance: 1,
        unavailable: 2,
      });
      // Nothing was capped, so nothing is disclosed.
      expect(getEnrichment(ctx)).toEqual({});
    });

    it('suggests devops_suggest_action once per vendor with an active problem, in results order', async () => {
      const { result } = await checkMixed();
      const suggestions = (result as { nextToolSuggestions: Suggestion[] }).nextToolSuggestions;

      expect(suggestions.map((s) => s.toolName)).toEqual(Array(4).fill('devops_suggest_action'));
      expect(suggestions.map((s) => s.args)).toEqual([
        {
          // The canonical slug, not the "GitHub" the caller typed (#20); the trailing
          // duplicate "github" collapses into this entry.
          vendor: 'github',
          vendor_indicator: 'major',
          affected_components: ['Git Operations', 'Actions'],
          incident_summary: 'Git push failures',
        },
        // Qualifies by incident alone: no vendor_indicator, and undated incidents keep order.
        { vendor: 'npm', incident_summary: 'Slow package installs' },
        // Same instant in two offsets is a tie — the first listed wins. Only a
        // maintenance window is degraded, so affected_components is omitted.
        { vendor: 'anthropic', vendor_indicator: 'critical', incident_summary: 'API errors' },
        // No qualifying incident, so incident_summary is omitted.
        { vendor: 'elastic', vendor_indicator: 'minor', affected_components: ['Cloud Console'] },
      ]);
    });

    it('emits args devops_suggest_action accepts as-is', async () => {
      const { result } = await checkMixed();
      const suggestions = (result as { nextToolSuggestions: Suggestion[] }).nextToolSuggestions;

      expect(suggestions.length).toBeGreaterThan(0);
      for (const s of suggestions) {
        expect(devopsSuggestAction.input.parse(s.args)).toMatchObject(s.args);
      }
    });

    it('says in each reason why the vendor qualified', async () => {
      const { result } = await checkMixed();
      const [github, npm, anthropic] = (result as { nextToolSuggestions: Suggestion[] })
        .nextToolSuggestions;

      /**
       * Names carry commas, so the reason separates them with semicolons. The indicator is
       * the vendor's, not each component's: Actions is in major_outage under a major page,
       * so the reason must not read as "partial outage on Actions".
       */
      expect(github!.reason).toBe(
        'github reports major (partial outage) overall; affected components: Git Operations; Actions.',
      );
      expect(npm!.reason).toBe(
        'npm reports none overall but has an open minor incident: "Slow package installs".',
      );
      expect(anthropic!.reason).toBe('anthropic reports critical (full outage) overall.');
    });

    it('renders the suggestions in content[] and validates against the output schema', async () => {
      await serveMixedPages();
      const call = await runToolContract(devopsStatusCheck, { vendors: MIXED_VENDORS });

      expect(call.isError).toBeFalsy();
      const structured = call.structuredContent as { nextToolSuggestions: Suggestion[] };
      expect(structured.nextToolSuggestions).toHaveLength(4);

      const text = call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('## Recommended Next Steps');
      expect(text.split('### `devops_suggest_action`')).toHaveLength(5);
      for (const s of structured.nextToolSuggestions) {
        expect(text).toContain(`**Why:** ${s.reason}`);
        expect(text).toContain(`**Args:** \`${JSON.stringify(s.args)}\``);
      }
    });

    it('returns an empty list and no heading for an all-clear batch', async () => {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      _mockFetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

      const call = await runToolContract(devopsStatusCheck, { vendors: ['github', 'cloudflare'] });

      expect(call.isError).toBeFalsy();
      expect(
        (call.structuredContent as { nextToolSuggestions: Suggestion[] }).nextToolSuggestions,
      ).toEqual([]);
      const text = call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).not.toContain('Recommended Next Steps');
      expect(text).not.toContain('devops_suggest_action');
    });

    it('names three components in the reason and counts the rest, while args keeps them all', async () => {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      const names = ['SMS, Latin America', 'Voice, APAC', 'MMS, APAC', 'Bulk Export', 'Lookup'];
      _mockFetchSummary.mockResolvedValue({
        data: page('Twilio', 'minor', [
          ...names.map((n) => component(n, 'degraded_performance')),
          component('Edge, Lisbon', 'under_maintenance'),
        ]),
        cached: false,
      });

      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const result = await devopsStatusCheck.handler(
        devopsStatusCheck.input.parse({ vendors: ['twilio'] }),
        ctx,
      );
      const [s] = (result as { nextToolSuggestions: Suggestion[] }).nextToolSuggestions;

      expect(s!.reason).toBe(
        'twilio reports minor (degraded performance) overall; affected components: SMS, Latin America; Voice, APAC; MMS, APAC and 2 more.',
      );
      expect(s!.args.affected_components).toEqual(names);
    });

    it('passes a raw Statuspage URL as its normalized URL', async () => {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      _mockFetchSummary.mockResolvedValue({
        data: page('Example', 'minor', [component('API', 'degraded_performance')]),
        cached: false,
      });

      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      const result = await devopsStatusCheck.handler(
        devopsStatusCheck.input.parse({ vendors: [' https://status.example.test/ '] }),
        ctx,
      );
      const suggestions = (result as { nextToolSuggestions: Suggestion[] }).nextToolSuggestions;

      expect(result.results[0]!.statuspage_url).toBe('https://status.example.test');
      expect(suggestions.map((s) => s.args)).toEqual([
        {
          vendor: 'https://status.example.test',
          vendor_indicator: 'minor',
          affected_components: ['API'],
        },
      ]);
    });

    /**
     * Native-adapter vendors, run through the real adapters down to a fetch fake and
     * checked on both surfaces the contract runner produces.
     */
    describe('adapter-backed vendors', () => {
      const http = createFetchMock();
      const AZURE_FEED = 'https://rssfeed.azure.status.microsoft/en-us/status/feed/';
      const AWS_FEED = 'https://health.aws.amazon.com/public/currentevents';
      const azureCapture = (name: string) =>
        readFileSync(
          new URL(`../../../services/status-adapters/fixtures/${name}`, import.meta.url),
          'utf-8',
        );
      const utf16 = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf16le');

      beforeEach(() => {
        http.reset();
        http.install();
      });

      afterEach(() => {
        http.restore();
      });

      function rendered(call: Awaited<ReturnType<typeof runToolContract>>): string {
        return call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      }

      it('azure: a listed item reads minor with one suggestion naming its title (#42)', async () => {
        http.route({
          match: AZURE_FEED,
          respond: () => new Response(azureCapture('azure-feed-20260723.xml')),
        });

        const call = await runToolContract(devopsStatusCheck, { vendors: ['azure'] });

        expect(call.isError).toBeFalsy();
        const structured = call.structuredContent as {
          results: Array<Record<string, unknown>>;
          nextToolSuggestions: Suggestion[];
        };
        expect(structured.results[0]).toMatchObject({
          vendor: 'azure',
          name: 'Microsoft Azure',
          indicator: 'minor',
          description: '1 active incident on the Azure status page',
          degraded_components: [],
          active_incidents: [
            {
              name: 'Issues connecting to resources in West US',
              impact: 'minor',
              status: 'investigating',
              started_at: '2026-07-23T16:29:09.000Z',
            },
          ],
        });
        expect(structured.nextToolSuggestions).toEqual([
          {
            toolName: 'devops_suggest_action',
            reason: 'azure reports minor (degraded performance) overall.',
            args: {
              vendor: 'azure',
              vendor_indicator: 'minor',
              incident_summary: 'Issues connecting to resources in West US',
            },
          },
        ]);
        const args = structured.nextToolSuggestions[0]!.args;
        expect(devopsSuggestAction.input.parse(args)).toMatchObject(args);

        const text = rendered(call);
        expect(text).toContain('### ⚠️ Microsoft Azure (azure)');
        expect(text).toContain('**Indicator:** minor');
        expect(text).toContain('Issues connecting to resources in West US [minor/investigating]');
        expect(text).toContain(`**Args:** \`${JSON.stringify(args)}\``);
      });

      it('azure: an empty feed reads all clear with no suggestion (#42)', async () => {
        http.route({
          match: AZURE_FEED,
          respond: () => new Response(azureCapture('azure-feed-empty.xml')),
        });

        const call = await runToolContract(devopsStatusCheck, { vendors: ['azure'] });

        const structured = call.structuredContent as {
          results: Array<{ indicator: string }>;
          nextToolSuggestions: Suggestion[];
          summary: { operational: number };
        };
        expect(structured.results[0]!.indicator).toBe('none');
        expect(structured.summary.operational).toBe(1);
        expect(structured.nextToolSuggestions).toEqual([]);
        expect(rendered(call)).not.toContain('## Recommended Next Steps');
      });

      const RESOLVED_EVENT = {
        arn: 'resolved-arn',
        status: '0',
        service_name: 'Amazon EC2',
        region_name: 'N. Virginia',
        date: '1772043269',
        summary: '[RESOLVED] Increased Error Rates',
        event_log: [
          { status: 1, message: 'Investigating.', timestamp: 1772043269 },
          { status: 0, message: 'Resolved.', timestamp: 1772052712 },
        ],
      };

      it('aws: a listed resolved event stays out of health and out of the suggestion (#50)', async () => {
        const open = {
          arn: 'open-arn',
          status: '3',
          service_name: 'Amazon S3',
          region_name: 'N. Virginia',
          date: '1772050000',
          summary: 'Increased Error Rates',
          event_log: [{ status: 3, message: 'We are investigating.', timestamp: 1772050000 }],
        };
        http.route({ match: AWS_FEED, respond: () => new Response(utf16([RESOLVED_EVENT, open])) });

        const call = await runToolContract(devopsStatusCheck, { vendors: ['aws'] });

        const structured = call.structuredContent as {
          results: Array<{
            indicator: string;
            description: string;
            degraded_components: Array<{ name: string; status: string }>;
            active_incidents: Array<{ id: string }>;
          }>;
          nextToolSuggestions: Suggestion[];
        };
        const [aws] = structured.results;
        expect(aws!.indicator).toBe('major');
        expect(aws!.description).toBe('1 open event on the AWS Health Dashboard');
        expect(aws!.degraded_components).toEqual([
          { name: 'Amazon S3 (N. Virginia)', group: null, status: 'partial_outage' },
        ]);
        expect(aws!.active_incidents.map((i) => i.id)).toEqual(['open-arn']);
        expect(structured.nextToolSuggestions.map((s) => s.args)).toEqual([
          {
            vendor: 'aws',
            vendor_indicator: 'major',
            affected_components: ['Amazon S3 (N. Virginia)'],
            incident_summary: 'Increased Error Rates — Amazon S3 (N. Virginia)',
          },
        ]);

        const text = rendered(call);
        expect(text).not.toContain('[RESOLVED]');
        expect(text).not.toContain('Amazon EC2');
        expect(text).toContain('- ⚠️ Amazon S3 (N. Virginia)');
      });

      it('aws: a feed listing only resolved events reads all clear (#50)', async () => {
        http.route({ match: AWS_FEED, respond: () => new Response(utf16([RESOLVED_EVENT])) });

        const call = await runToolContract(devopsStatusCheck, { vendors: ['aws'] });

        const structured = call.structuredContent as {
          results: Array<Record<string, unknown>>;
          nextToolSuggestions: Suggestion[];
        };
        expect(structured.results[0]).toMatchObject({
          indicator: 'none',
          description: 'All Systems Operational',
          degraded_components: [],
          active_incidents: [],
        });
        expect(structured.nextToolSuggestions).toEqual([]);
        expect(rendered(call)).toContain('### ✅ Amazon Web Services (aws)');
      });

      it('slack: latest_update is plain text in structuredContent and a quote in content[] (#63)', async () => {
        http.route({
          match: 'https://status.slack.com/api/v2.0.0/current',
          respond: () =>
            Response.json({
              status: 'active',
              date_updated: '2026-10-13T17:23:07-07:00',
              active_incidents: [
                {
                  id: 1999,
                  title: 'Trouble <loading> messages',
                  type: 'incident',
                  status: 'active',
                  date_created: '2026-10-13T16:00:00-07:00',
                  notes: [
                    {
                      date_created: '2026-10-13T17:23:07-07:00',
                      body: '<p>Some users (&lt;1%) may see <FUNCTIONALITY IMPACTED>.&nbsp;</p><p>## Not a heading</p><p>See <a href="https://slack.com/help">the Help Center</a>.</p>',
                    },
                  ],
                },
              ],
            }),
        });

        const call = await runToolContract(devopsStatusCheck, { vendors: ['slack'] });

        const structured = call.structuredContent as {
          results: Array<{ active_incidents: Array<{ name: string; latest_update: string }> }>;
        };
        expect(structured.results[0]!.active_incidents).toMatchObject([
          {
            name: 'Trouble <loading> messages',
            latest_update: [
              'Some users (<1%) may see <FUNCTIONALITY IMPACTED>.',
              '## Not a heading',
              'See the Help Center (https://slack.com/help).',
            ].join('\n'),
          },
        ]);

        const lines = rendered(call).split('\n');
        const at = lines.findIndex((l) => l.startsWith('**Incident [1999]:**'));
        expect(lines.slice(at, at + 5)).toEqual([
          '**Incident [1999]:** Trouble &lt;loading> messages [minor/investigating] started 2026-10-13T16:00:00-07:00',
          '  > Some users (&lt;1%) may see &lt;FUNCTIONALITY IMPACTED>.',
          '  > ## Not a heading',
          '  > See the Help Center (https://slack.com/help).',
          '',
        ]);
        expect(lines.filter((l) => l.startsWith('## '))).toEqual([
          '## Stack Health — 1 vendors checked',
          '## Recommended Next Steps',
        ]);
      });
    });
  });

  /**
   * Live captures (2026-10-14) of grouped Statuspage pages, where the group tells leaves
   * apart: auth0's one degraded leaf is "Other", and digitalocean publishes "NYC1" under
   * ten groups. The Status.io (neon) and AWS feeds run through their real adapters.
   */
  describe('component groups (#62)', () => {
    const http = createFetchMock();
    const fixturePath = (name: string) =>
      new URL(`../../../services/status-adapters/fixtures/${name}`, import.meta.url);
    const capture = (name: string) =>
      JSON.parse(readFileSync(fixturePath(name), 'utf-8')) as StatuspageSummaryResponse;
    const AUTH0_GROUP = 'Auth0 US-3 (PREVIEW) DEPRECATED';
    const PUBLISHED_HINT =
      'It matches component and group names as a case-insensitive substring; call again without component_filter to list them.';

    type GroupedResult = {
      results: Array<{
        degraded_components: Array<{ name: string; group: string | null; status: string }>;
        all_components?: Array<{ name: string; group: string | null; status: string }>;
        all_components_total?: number;
      }>;
      nextToolSuggestions: Array<{ reason: string; args: Record<string, unknown> }>;
      notice?: string;
      truncated?: boolean;
      totalCount?: number;
    };

    async function servePages(pages: Record<string, StatuspageSummaryResponse>) {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      const registry = getVendorRegistryService();
      const byUrl = new Map(
        Object.entries(pages).map(([slug, data]) => [
          registry.getBySlug(slug)!.statuspage_url,
          data,
        ]),
      );
      _mockFetchSummary.mockReset();
      _mockFetchSummary.mockImplementation((url: string) => {
        const data = byUrl.get(url);
        return data
          ? Promise.resolve({ data, cached: false })
          : Promise.reject(new Error(`No page served for ${url}`));
      });
    }

    async function check(args: {
      vendors: string[];
      mode?: 'summary' | 'detailed';
      component_filter?: string;
      component_limit?: number;
    }) {
      const call = await runToolContract(devopsStatusCheck, args);
      expect(call.isError).toBeFalsy();
      const text = call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return { structured: call.structuredContent as GroupedResult, text };
    }

    beforeEach(() => {
      http.reset();
      http.install();
    });

    afterEach(() => {
      http.restore();
    });

    it('carries the group of a degraded component and qualifies it in the pre-fill', async () => {
      await servePages({ auth0: capture('statuspage-auth0-summary.json') });
      const { structured, text } = await check({ vendors: ['auth0'] });

      expect(structured.results[0]!.degraded_components).toEqual([
        { name: 'Other', group: AUTH0_GROUP, status: 'partial_outage' },
      ]);
      expect(structured.nextToolSuggestions).toEqual([
        {
          toolName: 'devops_suggest_action',
          reason: `auth0 reports minor (degraded performance) overall; affected components: ${AUTH0_GROUP} / Other.`,
          args: {
            vendor: 'auth0',
            vendor_indicator: 'minor',
            affected_components: [`${AUTH0_GROUP} / Other`],
          },
        },
      ]);
      const args = structured.nextToolSuggestions[0]!.args;
      expect(devopsSuggestAction.input.parse(args)).toMatchObject(args);
      expect(text).toContain(`- ⚠️ ${AUTH0_GROUP} / Other`);
    });

    it('component_filter matches a group name, reaching every leaf under it', async () => {
      const page = capture('statuspage-digitalocean-summary.json');
      const dropletsId = page.components.find((c) => c.group && c.name === 'Droplets')!.id;
      const dropletLeaves = page.components
        .filter((c) => c.group_id === dropletsId)
        .map((c) => c.name);
      expect(dropletLeaves.length).toBeGreaterThan(10);
      await servePages({ digitalocean: page });

      const { structured, text } = await check({
        vendors: ['digitalocean'],
        mode: 'detailed',
        component_filter: 'droplets',
      });

      const [result] = structured.results;
      expect(
        result!.all_components!.filter((c) => c.group === 'Droplets').map((c) => c.name),
      ).toEqual(dropletLeaves);
      for (const c of result!.all_components!) {
        expect(`${c.group ?? ''} ${c.name}`.toLowerCase()).toContain('droplets');
      }
      expect(result!.all_components_total).toBe(result!.all_components!.length);
      expect(structured.notice).toBeUndefined();
      expect(text).toContain('- Droplets / NYC1: operational');
    });

    it('tells same-named leaves apart by group', async () => {
      await servePages({ digitalocean: capture('statuspage-digitalocean-summary.json') });
      const { structured } = await check({
        vendors: ['digitalocean'],
        mode: 'detailed',
        component_filter: 'nyc1',
      });

      const components = structured.results[0]!.all_components!;
      expect(components).toHaveLength(10);
      expect(components.every((c) => c.name === 'NYC1')).toBe(true);
      expect(new Set(components.map((c) => c.group)).size).toBe(10);
      expect(components.map((c) => c.group)).toContain('Droplets');
    });

    it('gives an ungrouped component group null and never lists a group itself', async () => {
      await servePages({
        github: page('GitHub', 'minor', [
          { ...component('Edge', 'partial_outage', true), id: 'grp-edge' },
          { ...component('Lisbon', 'partial_outage'), group_id: 'grp-edge' },
          component('API', 'degraded_performance'),
        ]),
      });
      const { structured, text } = await check({ vendors: ['github'], mode: 'detailed' });

      const [result] = structured.results;
      expect(result!.degraded_components).toEqual([
        { name: 'Lisbon', group: 'Edge', status: 'partial_outage' },
        { name: 'API', group: null, status: 'degraded_performance' },
      ]);
      expect(result!.all_components!.map((c) => [c.name, c.group])).toEqual([
        ['Lisbon', 'Edge'],
        ['API', null],
      ]);
      expect(text).toContain('- ⚠️ API');
      expect(text).not.toContain('/ API');
    });

    it('escapes a group name in content[] like any vendor text, and keeps it raw in structuredContent', async () => {
      await servePages({
        github: page('GitHub', 'minor', [
          { ...component('Core <EU>\n- forged', 'partial_outage', true), id: 'grp-x' },
          { ...component('API', 'partial_outage'), group_id: 'grp-x' },
        ]),
      });
      const { structured, text } = await check({ vendors: ['github'] });

      expect(structured.results[0]!.degraded_components[0]!.group).toBe('Core <EU>\n- forged');
      expect(text.split('\n')).toContain('- ⚠️ Core &lt;EU> - forged / API');
    });

    it('notices a filter that matched nothing for a checked vendor, on both surfaces', async () => {
      await servePages({ digitalocean: capture('statuspage-digitalocean-summary.json') });
      const { structured, text } = await check({
        vendors: ['digitalocean'],
        mode: 'detailed',
        component_filter: 'zzz-none',
      });

      const expected = `component_filter "zzz-none" matched no component of digitalocean (239 published). ${PUBLISHED_HINT}`;
      expect(structured.notice).toBe(expected);
      expect(structured.results[0]!.all_components_total).toBe(0);
      expect(structured.truncated).toBeUndefined();
      expect(text).toContain(expected);
    });

    it('names only the vendor a filter missed', async () => {
      await servePages({
        digitalocean: capture('statuspage-digitalocean-summary.json'),
        auth0: capture('statuspage-auth0-summary.json'),
      });
      const { structured } = await check({
        vendors: ['digitalocean', 'auth0'],
        mode: 'detailed',
        component_filter: 'droplets',
      });

      expect(structured.notice).toBe(
        `component_filter "droplets" matched no component of auth0 (181 published). ${PUBLISHED_HINT}`,
      );
    });

    it('lists every vendor a filter missed, comma-separated, skipping one that errored', async () => {
      await servePages({
        digitalocean: capture('statuspage-digitalocean-summary.json'),
        auth0: capture('statuspage-auth0-summary.json'),
      });
      const { structured } = await check({
        vendors: ['digitalocean', 'auth0', 'github'],
        mode: 'detailed',
        component_filter: 'zzz',
      });

      expect(structured.notice).toBe(
        `component_filter "zzz" matched no component of digitalocean (239 published), auth0 (181 published). ${PUBLISHED_HINT}`,
      );
    });

    it('joins the filter notice with the truncation notice', async () => {
      await servePages({
        digitalocean: capture('statuspage-digitalocean-summary.json'),
        auth0: capture('statuspage-auth0-summary.json'),
      });
      const { structured } = await check({
        vendors: ['digitalocean', 'auth0'],
        mode: 'detailed',
        component_filter: 'droplets',
        component_limit: 5,
      });

      const matched = structured.totalCount!;
      expect(matched).toBeGreaterThan(5);
      expect(structured.truncated).toBe(true);
      expect(structured.notice).toBe(
        `${matched - 5} of ${matched} components are not shown — component lists are capped at 5 per vendor. Continue a capped list with devops_status_check, passing that vendor, mode: "detailed", the same component_filter, and its next_component_offset as component_offset. Set component_filter to reach a specific component, or raise component_limit. component_filter "droplets" matched no component of auth0 (181 published). ${PUBLISHED_HINT}`,
      );
    });

    it('emits no filter notice in summary mode, where the filter is ignored', async () => {
      await servePages({ digitalocean: capture('statuspage-digitalocean-summary.json') });
      const ctx = createMockContext({ errors: devopsStatusCheck.errors });
      await devopsStatusCheck.handler(
        devopsStatusCheck.input.parse({ vendors: ['digitalocean'], component_filter: 'zzz' }),
        ctx,
      );
      expect(getEnrichment(ctx)).toEqual({});
    });

    it('neon: a degraded region container is its own entry under its component', async () => {
      const raw = JSON.parse(readFileSync(fixturePath('statusio-neon.json'), 'utf-8')) as {
        result: {
          status: Array<{ name: string; containers: Array<{ name: string; status_code: number }> }>;
        };
      };
      const connectivity = raw.result.status.find((c) => c.name === 'Database Connectivity')!;
      connectivity.containers.find((k) => k.name === 'AWS us-east-2')!.status_code = 400;
      http.route({
        match: 'https://status-api.hostedstatus.com/1.0/status/6878fc85709daa75be6c7e3c',
        respond: () => Response.json(raw),
      });

      const { structured, text } = await check({ vendors: ['neon'], mode: 'detailed' });

      const [result] = structured.results;
      expect(result!.degraded_components).toEqual([
        { name: 'AWS us-east-2', group: 'Database Connectivity', status: 'partial_outage' },
      ]);
      expect(result!.all_components_total).toBe(96);
      expect(text).toContain('- ⚠️ Database Connectivity / AWS us-east-2');
    });

    it('aws: a component carries its region code, and component_filter reaches it', async () => {
      http.route({
        match: 'https://health.aws.amazon.com/public/currentevents',
        respond: () => new Response(readFileSync(fixturePath('aws-currentevents.utf16be.bin'))),
      });

      const { structured } = await check({
        vendors: ['aws'],
        mode: 'detailed',
        component_filter: 'me-central-1',
      });

      const [result] = structured.results;
      expect(result!.all_components!.map((c) => [c.name, c.group])).toEqual([
        ['Multiple services (UAE, me-central-1)', null],
      ]);
      expect(result!.degraded_components.map((c) => c.name)).toEqual([
        'Multiple services (UAE, me-central-1)',
        'Multiple services (Bahrain, me-south-1)',
      ]);
      expect(structured.nextToolSuggestions[0]!.args.affected_components).toEqual([
        'Multiple services (UAE, me-central-1)',
        'Multiple services (Bahrain, me-south-1)',
      ]);
      expect(structured.notice).toBeUndefined();
    });
  });

  /**
   * sendgrid reads Twilio's page scoped to SendGrid's components (#54). The capture
   * (2026-10-14) reads minor on degraded CARRIER NETWORK leaves with seven open carrier
   * incidents, none of them SendGrid's.
   */
  describe('sendgrid on the shared Twilio page (#54)', () => {
    const twilioCapture = () =>
      JSON.parse(
        readFileSync(
          new URL(
            '../../../services/status-adapters/fixtures/statuspage-twilio-summary.json',
            import.meta.url,
          ),
          'utf-8',
        ),
      ) as StatuspageSummaryResponse;

    async function serveTwilio(data: StatuspageSummaryResponse) {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      const twilioUrl = getVendorRegistryService().getBySlug('twilio')!.statuspage_url;
      _mockFetchSummary.mockReset();
      _mockFetchSummary.mockImplementation((url: string) =>
        url === twilioUrl
          ? Promise.resolve({ data, cached: false })
          : Promise.reject(new Error(`No page served for ${url}`)),
      );
    }

    /** An open incident shaped like the capture's, touching the named components. */
    function openOn(page: StatuspageSummaryResponse, name: string, componentNames: string[]) {
      return {
        ...page.incidents![0]!,
        id: `i-${name}`,
        name,
        impact: 'major' as const,
        status: 'investigating',
        started_at: '2026-10-14T10:00:00-07:00',
        components: componentNames.map((n) => page.components.find((c) => c.name === n)!),
      };
    }

    it('reports only SendGrid components and incidents, rated by them alone', async () => {
      await serveTwilio(twilioCapture());
      const call = await runToolContract(devopsStatusCheck, {
        vendors: ['sendgrid', 'twilio'],
        mode: 'detailed',
      });

      const structured = call.structuredContent as {
        results: Array<{
          name: string;
          indicator: string;
          degraded_components: unknown[];
          active_incidents: unknown[];
          all_components_total: number;
          scheduled_maintenances: unknown[];
        }>;
        nextToolSuggestions: Array<{ args: Record<string, unknown> }>;
      };
      const [sendgrid, twilio] = structured.results;
      expect(sendgrid).toMatchObject({
        name: 'SendGrid',
        indicator: 'none',
        degraded_components: [],
        active_incidents: [],
        all_components_total: 13,
      });
      expect(sendgrid!.scheduled_maintenances).toHaveLength(4);
      // The twilio entry still reads the whole page.
      expect(twilio).toMatchObject({ name: 'Twilio', indicator: 'minor' });
      expect(twilio!.active_incidents).toHaveLength(7);
      expect(structured.nextToolSuggestions.map((s) => s.args.vendor)).toEqual(['twilio']);
    });

    it('keeps an SMTP incident and drops a carrier-only one, in the suggestion too', async () => {
      const page = twilioCapture();
      page.incidents = [
        openOn(page, 'Carrier delays', ['SMS, Latin America']),
        openOn(page, 'SMTP connection errors', ['SMTP']),
      ];
      await serveTwilio(page);

      const call = await runToolContract(devopsStatusCheck, { vendors: ['sendgrid'] });

      const structured = call.structuredContent as {
        results: Array<{ indicator: string; active_incidents: Array<{ name: string }> }>;
        nextToolSuggestions: Array<{ reason: string; args: Record<string, unknown> }>;
      };
      expect(structured.results[0]!.indicator).toBe('major');
      expect(structured.results[0]!.active_incidents.map((i) => i.name)).toEqual([
        'SMTP connection errors',
      ]);
      expect(structured.nextToolSuggestions).toEqual([
        {
          toolName: 'devops_suggest_action',
          reason: 'sendgrid reports major (partial outage) overall.',
          args: {
            vendor: 'sendgrid',
            vendor_indicator: 'major',
            incident_summary: 'SMTP connection errors',
          },
        },
      ]);
    });
  });

  /**
   * Over-cap inputs (#69): the first 20 vendors are checked and the rest come back in
   * deferred_vendors; a component_limit above 500 is clamped to 500. Each adjustment is
   * named in the one `notice`, alongside the component notices the check composes.
   */
  describe('input bounds (#69)', () => {
    /** Twenty-one Statuspage-backed registry slugs, each fetched through the mocked service. */
    const SLUGS = [
      'digitalocean',
      'linode',
      'cloudflare',
      'akamai',
      'github',
      'npm',
      'vercel',
      'netlify',
      'render',
      'segment',
      'circleci',
      'travis-ci',
      'snyk',
      'bitbucket',
      'figma',
      'launchdarkly',
      'mongodb-atlas',
      'upstash',
      'cloudinary',
      'elastic',
      'influxdb',
    ];
    const DEFERRAL_21 =
      'Only the first 20 of 21 vendors were checked (20 per call); resend the 1 in deferred_vendors in another call.';

    type BoundsResult = {
      results: Array<{
        vendor: string;
        all_components?: unknown[];
        next_component_offset?: number;
      }>;
      summary: { total: number; operational: number; unavailable: number };
      deferred_vendors: string[];
      notice?: string;
      truncated?: boolean;
      cap?: number;
      shown?: number;
    };

    async function mockSummary() {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      _mockFetchSummary.mockReset();
      return _mockFetchSummary;
    }

    async function call(args: Record<string, unknown>) {
      // Over-cap arguments are the point, so they skip the input type.
      const result = await runToolContract(devopsStatusCheck, args as never);
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return { result, structured: result.structuredContent as BoundsResult, text };
    }

    it('checks the first 20 of 21 vendors and returns the 21st in deferred_vendors', async () => {
      const fetchSummary = await mockSummary();
      fetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

      const { result, structured, text } = await call({ vendors: SLUGS });

      expect(result.isError).toBeFalsy();
      expect(structured.results.map((r) => r.vendor)).toEqual(SLUGS.slice(0, 20));
      expect(structured.deferred_vendors).toEqual(['influxdb']);
      // The deferred vendor is never resolved or fetched.
      expect(fetchSummary).toHaveBeenCalledTimes(20);
      // Every count describes the served vendors.
      expect(structured.summary).toMatchObject({ total: 20, operational: 20, unavailable: 0 });
      expect(structured.notice).toBe(DEFERRAL_21);

      expect(text).toContain('## Stack Health — 20 vendors checked');
      expect(text).toContain('**Deferred (1, not checked):** influxdb');
      expect(text).toContain(DEFERRAL_21);
    });

    /**
     * A deferred URL is echoed as a checked one would be: at its origin and path when it
     * carried credentials, a query, or a fragment, and trimmed. An entry that is no URL —
     * a slug, a name, an unknown word, a URL that does not parse — comes back as typed.
     */
    it('returns deferred entries in input order, a URL in the form a checked row echoes', async () => {
      const fetchSummary = await mockSummary();
      fetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });
      const tail = [
        'GitHub',
        ' https://status.example.test/ ',
        'https://user:pass@status.example.test/?token=x#frag',
        'nope-vendor',
        'https://exa mple.test',
        'github',
      ];

      const { structured, text } = await call({ vendors: [...SLUGS.slice(0, 20), ...tail] });

      const echoed = [
        'GitHub',
        'https://status.example.test/',
        'https://status.example.test/',
        'nope-vendor',
        'https://exa mple.test',
        'github',
      ];
      expect(structured.deferred_vendors).toEqual(echoed);
      expect(text).toContain(`**Deferred (6, not checked):** ${echoed.join(', ')}`);
      expect(structured.notice).toBe(
        'Only the first 20 of 26 vendors were checked (20 per call); resend the 6 in deferred_vendors in another call.',
      );
      for (const surface of [JSON.stringify(structured), text]) {
        expect(surface).not.toMatch(/user:pass|token=|#frag/);
      }
    });

    it('names a deferred URL in its echo form when every checked entry fails', async () => {
      const fetchSummary = await mockSummary();
      const unknown = Array.from({ length: 20 }, (_, i) => `nope-${i}`);

      const { result } = await call({
        vendors: [...unknown, 'https://user:pass@status.example.test/?token=x'],
      });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: { message: string } };
      expect(error.message).toMatch(
        / 1 more past the first 20 was not checked: https:\/\/status\.example\.test\/\.$/,
      );
      expect(JSON.stringify(result)).not.toMatch(/user:pass|token=/);
      expect(fetchSummary).not.toHaveBeenCalled();
    });

    it('accepts 100 vendors, checking 20 and deferring 80', async () => {
      const fetchSummary = await mockSummary();
      fetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });
      const vendors = Array.from({ length: 100 }, (_, i) => SLUGS[i % SLUGS.length]!);

      const { result, structured } = await call({ vendors });

      expect(result.isError).toBeFalsy();
      expect(structured.results).toHaveLength(20);
      expect(structured.deferred_vendors).toEqual(vendors.slice(20));
      expect(structured.notice).toBe(
        'Only the first 20 of 100 vendors were checked (20 per call); resend the 80 in deferred_vendors in another call.',
      );
    });

    it('rejects more than 100 vendors, naming 100', async () => {
      const fetchSummary = await mockSummary();
      const vendors = Array.from({ length: 101 }, (_, i) => SLUGS[i % SLUGS.length]!);

      const { result, text } = await call({ vendors });

      expect(result.isError).toBe(true);
      expect(text).toMatch(/vendors\b.*<=100 items/);
      expect(fetchSummary).not.toHaveBeenCalled();
    });

    it('checks exactly 20 vendors with an empty deferred_vendors and no notice', async () => {
      const fetchSummary = await mockSummary();
      fetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

      const { structured, text } = await call({ vendors: SLUGS.slice(0, 20) });

      expect(structured.results).toHaveLength(20);
      expect(structured.deferred_vendors).toEqual([]);
      expect(structured.notice).toBeUndefined();
      expect(text).not.toContain('Deferred');
      expect(text).not.toContain('Only the first');
    });

    it('a call at every cap returns the same fields as before plus an empty deferred_vendors', async () => {
      const fetchSummary = await mockSummary();
      fetchSummary.mockResolvedValue({ data: pageWithComponents(500), cached: false });

      const { structured, text } = await call({
        vendors: SLUGS.slice(0, 20),
        mode: 'detailed',
        component_limit: 500,
      });

      expect(Object.keys(structured).sort()).toEqual([
        'deferred_vendors',
        'nextToolSuggestions',
        'results',
        'summary',
      ]);
      expect(structured.deferred_vendors).toEqual([]);
      expect(structured.results[0]!.all_components).toHaveLength(500);
      expect(text).not.toContain('Deferred');
      expect(text).not.toContain('component_limit');
    });

    it('clamps component_limit above 500 to 500 and says so on both surfaces', async () => {
      const fetchSummary = await mockSummary();
      fetchSummary.mockResolvedValue({ data: pageWithComponents(510), cached: false });

      const { result, structured, text } = await call({
        vendors: ['github'],
        mode: 'detailed',
        component_limit: 501,
      });

      expect(result.isError).toBeFalsy();
      expect(structured.results[0]!.all_components).toHaveLength(500);
      expect(structured).toMatchObject({ truncated: true, shown: 500, cap: 500 });
      const clamp = 'component_limit 501 is past the maximum of 500; 500 was used.';
      // The cap cannot be raised past 500, so the guidance points at paging and the filter only.
      expect(structured.notice).toBe(
        `${clamp} 10 of 510 components are not shown — component lists are capped at 500 per vendor. Continue a capped list with devops_status_check, passing that vendor, mode: "detailed", and its next_component_offset as component_offset. Set component_filter to reach a specific component.`,
      );
      expect(structured.results[0]!.next_component_offset).toBe(500);
      expect(text).toContain(clamp);
      expect(text).not.toContain('raise component_limit');
    });

    it('clamps without a truncation notice when the page fits under 500', async () => {
      const fetchSummary = await mockSummary();
      fetchSummary.mockResolvedValue({ data: pageWithComponents(120), cached: false });

      const { structured } = await call({
        vendors: ['github'],
        mode: 'detailed',
        component_limit: 100_000,
      });

      expect(structured.results[0]!.all_components).toHaveLength(120);
      expect(structured.truncated).toBeUndefined();
      expect(structured.notice).toBe(
        'component_limit 100000 is past the maximum of 500; 500 was used.',
      );
    });

    it('still rejects component_limit below 1', () => {
      expect(
        devopsStatusCheck.input.safeParse({ vendors: ['github'], component_limit: 0 }).success,
      ).toBe(false);
    });

    it('composes the deferral, clamp, truncation, filter-miss, and atlassian notices into one', async () => {
      const fetchSummary = await mockSummary();
      const githubUrl = getVendorRegistryService().getBySlug('github')!.statuspage_url;
      fetchSummary.mockImplementation((url: string) =>
        Promise.resolve({
          data: url === githubUrl ? pageWithComponents(510) : ALL_OPERATIONAL,
          cached: false,
        }),
      );

      const lead = ['github', 'npm', 'influxdb', 'atlassian'];
      const { structured, text } = await call({
        vendors: [...lead, ...SLUGS.filter((s) => !lead.includes(s))].slice(0, 21),
        mode: 'detailed',
        component_filter: 'component',
        component_limit: 600,
      });

      const notice = structured.notice ?? '';
      const parts = [
        'Only the first 20 of 21 vendors were checked (20 per call); resend the 1 in deferred_vendors in another call.',
        'component_limit 600 is past the maximum of 500; 500 was used.',
        '10 of 510 components are not shown — component lists are capped at 500 per vendor.',
        'component_filter "component" matched no component of npm (1 published), influxdb (1 published)',
        ATLASSIAN_POINTER,
      ];
      const readableText = readable(text);
      for (const part of parts) {
        expect(notice).toContain(part);
        expect(readableText).toContain(part);
      }
      // One notice, in that order, with the atlassian pointer as its last sentence.
      const at = parts.map((p) => notice.indexOf(p));
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(notice.endsWith(ATLASSIAN_POINTER)).toBe(true);
      expect(structured.truncated).toBe(true);
    });

    it('names the deferred entries when none of the checked vendors resolves', async () => {
      await mockSummary();
      const vendors = [...Array.from({ length: 20 }, (_, i) => `nope-${i}`), 'github'];

      const { result, structured, text } = await call({ vendors });

      expect(result.isError).toBe(true);
      expect(structured).toMatchObject({ error: { data: { reason: 'vendor_not_found' } } });
      expect(text).toContain('None of the first 20 requested vendors could be checked.');
      expect(text).toContain('1 more past the first 20 was not checked: github.');
    });
  });

  /**
   * `atlassian` reads Atlassian's umbrella page, which publishes no components and posts
   * only cross-product incidents; product outages land on the product pages the registry
   * reads under their own slugs. The umbrella stays one entry, and every call that serves
   * it ends its notice with a pointer to those slugs (#74).
   */
  describe('atlassian umbrella entry (#74)', () => {
    const UMBRELLA = page('Atlassian', 'none');
    const DEFERRAL_21 =
      'Only the first 20 of 21 vendors were checked (20 per call); resend the 1 in deferred_vendors in another call.';

    type UmbrellaResult = {
      results: VendorResult[];
      deferred_vendors: string[];
      summary: { total: number; unavailable: number };
      notice?: string;
    };

    /** Serve each registry slug's page from `pages` — an Error rejects that fetch — and every other page all-clear. */
    async function serve(pages: Record<string, StatuspageSummaryResponse | Error>) {
      const { _mockFetchSummary } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
      const registry = getVendorRegistryService();
      const byUrl = new Map(
        Object.entries(pages).map(([slug, data]) => [
          registry.getBySlug(slug)!.statuspage_url,
          data,
        ]),
      );
      _mockFetchSummary.mockReset();
      _mockFetchSummary.mockImplementation((url: string) => {
        const data = byUrl.get(url) ?? ALL_OPERATIONAL;
        return data instanceof Error
          ? Promise.reject(data)
          : Promise.resolve({ data, cached: false });
      });
      return _mockFetchSummary;
    }

    async function call(args: Record<string, unknown>) {
      const result = await runToolContract(devopsStatusCheck, args as never);
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return {
        result,
        structured: result.structuredContent as UmbrellaResult,
        text: readable(text),
      };
    }

    /** Statuspage-backed slugs other than atlassian, each on a page of its own. */
    function otherSlugs(count: number): string[] {
      return getVendorRegistryService()
        .getAll()
        .filter((v) => v.api_type === 'statuspage' && !v.component_scope_prefix)
        .map((v) => v.slug)
        .filter((slug) => slug !== 'atlassian')
        .slice(0, count);
    }

    it.each(['summary', 'detailed'] as const)(
      'serves atlassian as one umbrella row with the pointer as its notice, in %s mode',
      async (mode) => {
        await serve({ atlassian: UMBRELLA });
        const { result, structured, text } = await call({ vendors: ['atlassian'], mode });

        expect(result.isError).toBeFalsy();
        expect(structured.results).toHaveLength(1);
        expect(structured.results[0]).toMatchObject({
          vendor: 'atlassian',
          indicator: 'none',
          degraded_components: [],
          active_incidents: [],
          statuspage_url: 'https://status.atlassian.com',
        });
        if (mode === 'detailed') {
          expect(structured.results[0]).toMatchObject({
            all_components: [],
            all_components_total: 0,
          });
        }
        expect(structured.summary.total).toBe(1);
        expect(structured.notice).toBe(ATLASSIAN_POINTER);
        expect(text).toContain(ATLASSIAN_POINTER);
      },
    );

    it("checks product pages by slug, with each page's components and incidents and no pointer", async () => {
      await serve({
        bitbucket: page(
          'Atlassian Bitbucket',
          'critical',
          [component('Git via SSH', 'major_outage'), component('Website', 'operational')],
          [incident('Disrupted Bitbucket availability', 'critical', '2026-10-21T17:22:02.059Z')],
        ),
        jira: page('Jira Software', 'none', [component('Viewing content', 'operational')]),
      });
      const { structured, text } = await call({ vendors: ['bitbucket', 'jira'], mode: 'detailed' });

      const [bitbucket, jira] = structured.results;
      expect(bitbucket).toMatchObject({
        vendor: 'bitbucket',
        indicator: 'critical',
        statuspage_url: 'https://bitbucket.status.atlassian.com',
        degraded_components: [{ name: 'Git via SSH', group: null, status: 'major_outage' }],
        all_components_total: 2,
      });
      expect(bitbucket!.active_incidents.map((i) => i.name)).toEqual([
        'Disrupted Bitbucket availability',
      ]);
      expect(jira).toMatchObject({
        vendor: 'jira',
        indicator: 'none',
        statuspage_url: 'https://jira-software.status.atlassian.com',
        all_components_total: 1,
      });
      expect(structured.notice).toBeUndefined();
      expect(text).not.toContain('umbrella');
    });

    it('names atlassian once however many times the batch lists it', async () => {
      await serve({ atlassian: UMBRELLA });
      const { structured } = await call({ vendors: ['atlassian', 'Atlassian', 'github'] });

      expect(structured.results).toHaveLength(3);
      expect(structured.notice).toBe(ATLASSIAN_POINTER);
    });

    it('keeps the pointer when the umbrella page cannot be fetched', async () => {
      await serve({
        atlassian: serviceUnavailable(
          'HTTP 503 from https://status.atlassian.com/api/v2/summary.json',
        ),
      });
      const { structured } = await call({ vendors: ['atlassian', 'github'] });

      expect(structured.results[0]!.error).toBeDefined();
      expect(structured.summary.unavailable).toBe(1);
      expect(structured.notice).toBe(ATLASSIAN_POINTER);
    });

    it('counts atlassian once against the 20-vendor cap: a list of 20 holding it is checked whole', async () => {
      const fetchSummary = await serve({ atlassian: UMBRELLA });
      const vendors = [...otherSlugs(19), 'atlassian'];
      const { structured } = await call({ vendors });

      expect(structured.results.map((r) => r.vendor)).toEqual(vendors);
      expect(structured.deferred_vendors).toEqual([]);
      expect(fetchSummary).toHaveBeenCalledTimes(20);
      expect(structured.notice).toBe(ATLASSIAN_POINTER);
    });

    it('carries no pointer when atlassian is deferred past the 20th vendor', async () => {
      await serve({ atlassian: UMBRELLA });
      const { structured } = await call({ vendors: [...otherSlugs(20), 'atlassian'] });

      expect(structured.deferred_vendors).toEqual(['atlassian']);
      expect(structured.notice).toBe(DEFERRAL_21);
    });
  });

  /**
   * renderVendorBlock is shared with devops_watch_stack, so this pins both tools: every
   * string a status page wrote is escaped and flattened, and nothing in it can open a
   * heading, list item, or HTML block of its own.
   */
  describe('vendor text in content[] (#63)', () => {
    const vendor = {
      vendor: 'example',
      slug: 'example',
      name: 'Example <Status>\n## Forged',
      indicator: 'major' as const,
      description: 'Partial outage &amp; <b>degraded</b>',
      degraded_components: [
        { name: 'SMS <US>\n- forged item', group: null, status: 'partial_outage' as const },
      ],
      active_incidents: [
        {
          id: 'inc<1>',
          name: 'Errors on <API>',
          impact: 'major' as const,
          status: 'identified',
          started_at: '2026-10-01T00:00:00Z',
          latest_update: 'First line (<1%).\n\n# Heading inside\n- list inside',
        },
        {
          id: 'inc-2',
          name: 'No update yet',
          impact: 'minor' as const,
          status: 'investigating',
          started_at: null,
          latest_update: '',
        },
      ],
      scheduled_maintenances: [
        {
          name: 'DB <maintenance>\r\nwindow',
          scheduled_for: '2026-10-02T00:00:00Z',
          scheduled_until: '2026-10-02T01:00:00Z',
          status: 'scheduled',
        },
      ],
      all_components: [
        {
          name: 'API & Webhooks',
          group: null,
          status: 'partial_outage',
          description: 'Serves <REST>\nand &#x3C;GraphQL>',
        },
      ],
      all_components_total: 1,
      cached: false,
      checked_at: '2026-10-01T00:00:00.000Z',
      statuspage_url: 'https://status.example.com',
    };
    const result = {
      results: [vendor],
      deferred_vendors: [],
      summary: { total: 1, operational: 0, degraded: 1, down: 0, maintenance: 0, unavailable: 0 },
      nextToolSuggestions: [
        {
          toolName: 'devops_suggest_action',
          reason: 'example reports major overall but has an open incident: "Errors on <API>".',
          args: { vendor: 'example', incident_summary: 'Errors on <API>' },
        },
      ],
    };

    it('escapes and flattens every vendor field, and quotes latest_update', () => {
      const text = (devopsStatusCheck.format!(result)[0] as { text: string }).text;
      const lines = text.split('\n');

      expect(lines).toContain('### ⚠️ Example &lt;Status> ## Forged (example)');
      expect(lines).toContain(
        '**Status:** Partial outage &amp;amp; &lt;b>degraded&lt;/b> | **Indicator:** major',
      );
      expect(lines).toContain('- ⚠️ SMS &lt;US> - forged item');
      const at = lines.indexOf(
        '**Incident [inc&lt;1>]:** Errors on &lt;API> [major/identified] started 2026-10-01T00:00:00Z',
      );
      expect(lines.slice(at + 1, at + 7)).toEqual([
        '  > First line (&lt;1%).',
        '  >',
        '  > # Heading inside',
        '  > - list inside',
        '',
        // An empty update renders no quote.
        '**Incident [inc-2]:** No update yet [minor/investigating]',
      ]);
      expect(lines).toContain(
        '**Maintenance:** DB &lt;maintenance> window [scheduled] 2026-10-02T00:00:00Z → 2026-10-02T01:00:00Z',
      );
      expect(lines).toContain(
        '- API & Webhooks: partial_outage — Serves &lt;REST> and &amp;#x3C;GraphQL>',
      );
      expect(lines).toContain(
        '**Why:** example reports major overall but has an open incident: "Errors on &lt;API>".',
      );
      // The args stay a verbatim code span — a client copies them as JSON.
      expect(lines).toContain(
        `**Args:** \`${JSON.stringify({ vendor: 'example', incident_summary: 'Errors on <API>' })}\``,
      );
      expect(lines.filter((l) => /^#{1,2} /.test(l))).toEqual([
        '## Stack Health — 1 vendors checked',
        '## Recommended Next Steps',
      ]);
    });

    it('leaves structuredContent unescaped', () => {
      const parsed = devopsStatusCheck.output.parse(result);
      expect(parsed.results[0]).toMatchObject({
        name: 'Example <Status>\n## Forged',
        description: 'Partial outage &amp; <b>degraded</b>',
        active_incidents: [
          { latest_update: 'First line (<1%).\n\n# Heading inside\n- list inside' },
          { latest_update: '' },
        ],
      });
    });
  });

  /**
   * A maintenance window whose feed publishes no planned end reports scheduled_until null,
   * and content[] says the end is not published; a window with an end renders as it did
   * (#91). buildVendorResult and renderVendorBlock are shared with devops_watch_stack, so
   * these cases table the mapping; the real Firehydrant and Status.io adapters run down to
   * the fetch fake.
   */
  describe('maintenance window with no published end (#91)', () => {
    const http = createFetchMock();
    const md = new MarkdownIt();
    const adapterFixture = (name: string) =>
      JSON.parse(
        readFileSync(
          new URL(`../../../services/status-adapters/fixtures/${name}`, import.meta.url),
          'utf-8',
        ),
      );

    beforeEach(() => {
      http.reset();
      http.install();
    });

    afterEach(() => {
      http.restore();
    });

    /** Both surfaces of a detailed check of one vendor — content[] as written, and each line as a CommonMark reader sees it. */
    async function detailed(vendor: string) {
      const call = await runToolContract(devopsStatusCheck, {
        vendors: [vendor],
        mode: 'detailed',
      });
      expect(call.isError).toBeFalsy();
      const text = call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      const read = md
        .parse(text, {})
        .filter((t) => t.type === 'inline')
        .flatMap((t) =>
          (t.children ?? [])
            .map((c) => (c.type === 'softbreak' || c.type === 'hardbreak' ? '\n' : c.content))
            .join('')
            .split('\n'),
        );
      const { results } = call.structuredContent as {
        results: Array<{ scheduled_maintenances?: Array<Record<string, unknown>> }>;
      };
      return { windows: results[0]!.scheduled_maintenances, text, read };
    }

    it('redis-cloud: an open window reads null and "end not published"', async () => {
      // The capture's MAINTENANCE item reopened; the payload publishes no planned end.
      const raw = adapterFixture('firehydrant-redis.json');
      const item = raw.incidents.find(
        (i: { id: string }) => i.id === '79a12500-5452-4148-a0e1-d3cbce47dbb1',
      );
      delete item.timestamps.resolved;
      http.route({
        match: 'https://status.redis.io/data/payload.json',
        respond: () => Response.json(raw),
      });

      const { windows, read } = await detailed('redis-cloud');

      expect(windows).toEqual([
        {
          name: item.title,
          scheduled_for: '2026-02-24T04:52:19Z',
          scheduled_until: null,
          status: 'in_progress',
        },
      ]);
      expect(read).toContain(
        `Maintenance: ${item.title} [in_progress] 2026-02-24T04:52:19Z → end not published`,
      );
    });

    it('gitlab: a window without datetime_planned_end reads null; one with it is unchanged', async () => {
      const raw = adapterFixture('statusio-incident-doc-derived.json');
      delete raw.result.maintenance.upcoming[0].datetime_planned_end;
      http.route({
        match: 'https://status-api.hostedstatus.com/1.0/status/5b36dc6502d06804c08349f7',
        respond: () => Response.json(raw),
      });

      const { windows, text, read } = await detailed('gitlab');

      expect(windows).toEqual([
        {
          name: 'Network Upgrade',
          scheduled_for: '2021-12-06T16:50:00.000Z',
          scheduled_until: '2021-12-06T17:50:00.000Z',
          status: 'in_progress',
        },
        {
          name: 'Mobile App Upgrade',
          scheduled_for: '2021-12-22T15:00:00.000Z',
          scheduled_until: null,
          status: 'scheduled',
        },
      ]);
      expect(text.split('\n')).toContain(
        '**Maintenance:** Network Upgrade [in_progress] 2021-12-06T16:50:00.000Z → 2021-12-06T17:50:00.000Z',
      );
      expect(read).toContain(
        'Maintenance: Mobile App Upgrade [scheduled] 2021-12-22T15:00:00.000Z → end not published',
      );
    });
  });
});

/**
 * The vendors a check could not reach: a raw URL on a page that serves no Statuspage API
 * fails before any request (#103), and the completion log names every unchecked vendor
 * with the reason it failed, which the output carries only as error text (#104).
 */
describe('devopsStatusCheck: unchecked vendors', () => {
  const GITHUB = 'https://www.githubstatus.com';
  const CLOUDFLARE = 'https://www.cloudflarestatus.com';
  const NPM = 'https://status.npmjs.org';
  const EXAMPLE = 'https://status.example.com';

  type Responder = () => Promise<unknown>;
  const healthy: Responder = () => Promise.resolve({ data: ALL_OPERATIONAL, cached: false });
  const failing =
    (base: string, status: number): Responder =>
    () => {
      const url = `${base}/api/v2/summary.json`;
      return Promise.reject(
        serviceUnavailable(`HTTP ${status} from ${url}`, {
          reason: 'statuspage_unavailable',
          url,
          status,
        }),
      );
    };

  /** Serve the mocked summary by base URL; an unrouted URL rejects with a name the row shows. */
  async function serve(routes: Record<string, Responder>) {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
    _mockFetchSummary.mockReset();
    _mockFetchSummary.mockImplementation(
      (url: string) => routes[url]?.() ?? Promise.reject(new Error(`Unrouted summary: ${url}`)),
    );
    return () => _mockFetchSummary.mock.calls.map(([url]) => url as string);
  }

  async function guard() {
    const { assertSafeUrl } = await import('@/utils/ssrf-guard.js');
    return vi.mocked(assertSafeUrl);
  }

  afterEach(async () => {
    // The file's default: every raw URL passes the guard.
    (await guard()).mockReset().mockResolvedValue(undefined);
  });

  async function check(vendors: string[]) {
    const ctx = createMockContext({ errors: devopsStatusCheck.errors });
    const result = await devopsStatusCheck.handler(devopsStatusCheck.input.parse({ vendors }), ctx);
    const text = (devopsStatusCheck.format!(result)[0] as { text: string }).text;
    const logs = (ctx.log as MockContextLogger).calls;
    const completed = logs.find((l) => l.msg === 'Status check completed')?.data;
    return { result, text, logs, completed };
  }

  it('logs each unchecked vendor with its reason, in row order, beside the counts (#104)', async () => {
    (await guard()).mockImplementation(async (url) => {
      if (new URL(url).hostname === '10.0.0.1') {
        throw new Error(
          'SSRF_BLOCKED: URL "http://10.0.0.1" resolves to 10.0.0.1 (private (RFC 1918)).',
        );
      }
    });
    const requested = await serve({ [GITHUB]: healthy, [CLOUDFLARE]: failing(CLOUDFLARE, 503) });

    const { result, text, completed } = await check([
      'nope-vendor',
      'http://10.0.0.1',
      'cloudflare',
      'github',
    ]);

    expect(requested()).toEqual([CLOUDFLARE, GITHUB]);
    expect(completed).toEqual({
      vendors: 4,
      deferred: 0,
      total: 4,
      operational: 1,
      degraded: 0,
      down: 0,
      maintenance: 0,
      unavailable: 3,
      failures: [
        { vendor: 'nope-vendor', reason: 'vendor_not_found' },
        { vendor: 'http://10.0.0.1', reason: 'target_blocked' },
        { vendor: 'cloudflare', reason: 'statuspage_unavailable' },
      ],
    });
    // The reasons stay in the log: the output is what it was.
    expect(Object.keys(result)).toEqual([
      'results',
      'deferred_vendors',
      'summary',
      'nextToolSuggestions',
    ]);
    for (const surface of [JSON.stringify(result), text]) {
      expect(surface).not.toMatch(/vendor_not_found|target_blocked|statuspage_unavailable/);
    }
  });

  it('logs the reason a fetch rejected with, and unclassified where it carries none (#104)', async () => {
    await serve({
      [GITHUB]: healthy,
      [EXAMPLE]: failing(EXAMPLE, 404),
      [NPM]: () => Promise.reject(new TypeError('data.components is undefined')),
    });

    const { completed } = await check(['https://status.gitlab.com', EXAMPLE, 'npm', 'github']);

    expect(completed).toMatchObject({
      unavailable: 3,
      failures: [
        { vendor: 'https://status.gitlab.com', reason: 'statuspage_not_found' },
        { vendor: EXAMPLE, reason: 'statuspage_not_found' },
        { vendor: 'npm', reason: 'unclassified' },
      ],
    });
  });

  it('logs no failures when every vendor was checked (#104)', async () => {
    await serve({ [GITHUB]: healthy });

    const { completed } = await check(['github']);

    expect(completed).toMatchObject({ unavailable: 0, failures: [] });
  });

  it('logs a raw URL without its credentials, query, or fragment (#104)', async () => {
    await serve({ [GITHUB]: healthy, [EXAMPLE]: failing(EXAMPLE, 503) });

    const { result, logs, completed } = await check([
      'github',
      'https://user:pass@status.example.com/?token=x',
    ]);

    expect(result.results[1]!.vendor).toBe('https://status.example.com/');
    expect(completed).toMatchObject({
      failures: [{ vendor: 'https://status.example.com/', reason: 'statuspage_unavailable' }],
    });
    expect(JSON.stringify(logs)).not.toMatch(/user:pass|token=/);
  });

  it('names a raw URL rejected before any request without its credentials, query, or fragment (#104)', async () => {
    await serve({ [GITHUB]: healthy });

    const { result, logs, completed } = await check([
      'github',
      'https://user:pass@status.gitlab.com/?token=x#frag',
    ]);

    expect(result.results[1]!.vendor).toBe('https://status.gitlab.com/');
    expect(completed).toMatchObject({
      failures: [{ vendor: 'https://status.gitlab.com/', reason: 'statuspage_not_found' }],
    });
    expect(JSON.stringify(logs)).not.toMatch(/user:pass|token=|#frag/);
  });

  it('rejects a raw URL on an adapter-backed page before any request, naming its slug (#103)', async () => {
    const requested = await serve({ [GITHUB]: healthy });

    const { result, text } = await check(['github', 'https://status.gitlab.com']);

    expect(requested()).toEqual([GITHUB]);
    expect(await guard()).not.toHaveBeenCalled();
    const row = result.results[1]!;
    expect(row.vendor).toBe('https://status.gitlab.com');
    expect(row.error).toContain('serves no Atlassian Statuspage API');
    expect(row.error).toContain('"gitlab"');
    expect(result.summary).toMatchObject({ total: 2, operational: 1, unavailable: 1 });
    expect(text).toContain('1 unavailable');
  });

  it('throws statuspage_not_found with its recovery when every entry fails before any request (#103)', async () => {
    const requested = await serve({});

    const result = await runToolContract(devopsStatusCheck, {
      vendors: ['https://status.gitlab.com'],
    });

    expect(requested()).toEqual([]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        message: expect.stringMatching(
          /^None of the 1 requested vendors could be checked\. https:\/\/status\.gitlab\.com serves no Atlassian Statuspage API at that base: .*"gitlab"/,
        ),
        data: {
          reason: 'statuspage_not_found',
          recovery: { hint: expect.stringContaining('registry slug') },
        },
      },
    });
  });

  it('reports a raw URL whose summary endpoint answers 404 as serving no Statuspage API (#103)', async () => {
    await serve({ [GITHUB]: healthy, [EXAMPLE]: failing(EXAMPLE, 404) });

    const { result } = await check(['github', EXAMPLE]);

    expect(result.results[1]!.error).toContain(
      `${EXAMPLE} serves no Atlassian Statuspage API at that base: HTTP 404 from ${EXAMPLE}/api/v2/summary.json`,
    );
    expect(result.summary.unavailable).toBe(1);
  });

  it('keeps a registry entry’s own 404 as the fetch reported it (#103)', async () => {
    await serve({ [GITHUB]: healthy, [CLOUDFLARE]: failing(CLOUDFLARE, 404) });

    const { result, completed } = await check(['github', 'cloudflare']);

    expect(result.results[1]!.error).toBe(`HTTP 404 from ${CLOUDFLARE}/api/v2/summary.json`);
    expect(completed).toMatchObject({
      failures: [{ vendor: 'cloudflare', reason: 'statuspage_unavailable' }],
    });
  });

  it('fails a URL that does not parse as vendor_not_found, naming it as typed', async () => {
    const requested = await serve({});

    const result = await runToolContract(devopsStatusCheck, { vendors: ['https://exa mple.test'] });

    expect(requested()).toEqual([]);
    expect(await guard()).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      error: {
        message:
          'None of the 1 requested vendors could be checked. "https://exa mple.test" is not a known vendor slug and is not a valid URL. Call devops_list_vendors to browse.',
        data: {
          reason: 'vendor_not_found',
          recovery: { hint: expect.stringContaining('devops_list_vendors') },
        },
      },
    });
  });
});

/**
 * The caller's cancellation (#105): a sweep aborted with every vendor request in flight
 * aborts each request with the caller's reason and rejects at once with that reason — no
 * `error` row, no completion log — without waiting for a response or a timeout. The fan-out
 * is shared with devops_watch_stack, so its cases live here; the real adapters run down to
 * the fetch fake, which holds every request until its own signal aborts.
 */
describe('devopsStatusCheck: caller cancellation (#105)', () => {
  const http = createFetchMock();
  /** Five adapter-backed vendors, one request each. */
  const VENDORS = ['slack', 'aws', 'gcp', 'azure', 'datadog'];
  const reason = new Error('caller cancelled');
  /**
   * Shaped like an upstream failure: every request rejects with this one error class whether
   * it failed or was cancelled, so only the caller's signal tells the two apart.
   */
  const upstreamShaped = serviceUnavailable('The caller gave up on the sweep.', {
    reason: 'statuspage_unavailable',
  });
  let caller: AbortController;
  let abortedWith: unknown[];
  /** The reason the fake aborts the caller with; a case may replace it before the sweep runs. */
  let abortReason: unknown;

  beforeEach(() => {
    caller = new AbortController();
    abortedWith = [];
    abortReason = reason;
    let requests = 0;
    http.reset();
    http.route({
      match: () => true,
      respond: (request) => {
        // The last request to go out aborts the caller, from inside the fake.
        if (++requests === VENDORS.length) caller.abort(abortReason);
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            'abort',
            () => {
              abortedWith.push(request.signal.reason);
              reject(request.signal.reason);
            },
            { once: true },
          );
        });
      },
    });
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it.each([
    ['a plain Error', reason],
    ['an McpError shaped like an upstream failure', upstreamShaped],
  ])(
    'aborts every request in flight and rejects at once with the caller’s reason, %s',
    async (_label, cancelledWith) => {
      abortReason = cancelledWith;
      const ctx = createMockContext({ errors: devopsStatusCheck.errors, signal: caller.signal });
      const run = Promise.resolve(
        devopsStatusCheck.handler(devopsStatusCheck.input.parse({ vendors: VENDORS }), ctx),
      ).then(
        () => 'resolved',
        (err: unknown) => err,
      );
      // One macrotask turn: every microtask the abort queued has run, and no response or timer has.
      const outcome = await Promise.race([
        run,
        new Promise((resolve) => setImmediate(() => resolve('still pending'))),
      ]);

      expect(outcome).toBe(cancelledWith);
      expect(http.calls).toHaveLength(VENDORS.length);
      expect(abortedWith).toHaveLength(VENDORS.length);
      for (const aborted of abortedWith) expect(aborted).toBe(cancelledWith);
      const logs = (ctx.log as MockContextLogger).calls;
      expect(logs.find((l) => l.msg === 'Status check completed')).toBeUndefined();
    },
  );

  it('answers RequestCancelled through the contract', async () => {
    const result = await runToolContract(
      devopsStatusCheck,
      { vendors: VENDORS },
      { context: { signal: caller.signal } },
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled, message: 'caller cancelled' },
    });
  });
});

describe('display-name and spaced-spelling resolution, slug field, and format heading (#112)', () => {
  const http = createFetchMock();
  const CLOUDFLARE_SUMMARY: StatuspageSummaryResponse = {
    page: {
      id: 'cf1',
      name: 'Cloudflare',
      time_zone: 'UTC',
      updated_at: '2026-12-13T17:00:00Z',
      url: 'https://www.cloudflarestatus.com',
    },
    status: { indicator: 'minor', description: 'Minor Service Outage' },
    components: [
      {
        id: 'c1',
        name: 'DNS',
        status: 'degraded_performance',
        description: null,
        group: false,
        group_id: null,
        only_show_if_degraded: false,
        position: 1,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-12-13T17:00:00Z',
      },
    ],
    incidents: [
      {
        id: 'inc-cf-1',
        page_id: 'cf1',
        name: 'DNS latency',
        impact: 'minor',
        status: 'investigating',
        created_at: '2026-12-13T16:50:00Z',
        started_at: '2026-12-13T16:50:00Z',
        monitoring_at: null,
        resolved_at: null,
        shortlink: 'https://stspg.io/cf1',
        components: [
          {
            id: 'c1',
            name: 'DNS',
            status: 'degraded_performance',
            position: 1,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-12-13T17:00:00Z',
          },
        ],
        incident_updates: [
          {
            id: 'u1',
            status: 'investigating',
            body: 'Investigating DNS latency.',
            created_at: '2026-12-13T16:55:00Z',
            display_at: '2026-12-13T16:55:00Z',
            affected_components: null,
          },
        ],
      },
    ],
    scheduled_maintenances: [],
  };

  beforeEach(async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
    _mockFetchSummary.mockReset();
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('resolves display names and spaced spellings, populates slug on succeeded/failed/raw/unresolved rows, and emits canonical nextToolSuggestions', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
    _mockFetchSummary.mockImplementation(async (baseUrl: string) => {
      if (baseUrl === 'https://www.cloudflarestatus.com') {
        return { data: CLOUDFLARE_SUMMARY, cached: false };
      }
      if (baseUrl === 'https://www.githubstatus.com') {
        throw serviceUnavailable('HTTP 503 from https://www.githubstatus.com/api/v2/summary.json', {
          reason: 'statuspage_unavailable',
          url: 'https://www.githubstatus.com/api/v2/summary.json',
          status: 503,
        });
      }
      return {
        data: {
          ...ALL_OPERATIONAL,
          page: { ...ALL_OPERATIONAL.page, name: 'Custom Status', url: baseUrl },
        },
        cached: false,
      };
    });
    // AWS adapter reads UTF-16 currentevents; serve an active event to verify canonical slug suggestion too.
    http.route({
      match: 'https://health.aws.amazon.com/public/currentevents',
      respond: () =>
        new Response(
          Buffer.from(
            JSON.stringify([
              {
                arn: 'arn:aws:health:us-east-1::event/S3/AWS_S3_OPERATIONAL_ISSUE/1',
                service: 's3-us-east-1',
                service_name: 'Amazon Simple Storage Service (N. Virginia)',
                region_name: 'N. Virginia',
                summary: 'Elevated error rates',
                date: String(Math.floor(Date.UTC(2026, 11, 13, 16, 0, 0) / 1000)),
                status: '2',
                event_log: [
                  {
                    message: 'Investigating S3 errors',
                    status: '2',
                    summary: 'Elevated error rates',
                    timestamp: String(Math.floor(Date.UTC(2026, 11, 13, 16, 5, 0) / 1000)),
                  },
                ],
              },
            ]),
            'utf16le',
          ),
        ),
    });

    const call = await runToolContract(devopsStatusCheck, {
      vendors: [
        'Amazon Web Services',
        'Cloud Flare',
        'GitHub',
        'https://status.example.test',
        'bad\n# Forged',
      ],
    });

    expect(call.isError).toBeFalsy();
    const parsed = devopsStatusCheck.output.parse(call.structuredContent);
    expect(
      parsed.results.map((r) => ({ vendor: r.vendor, slug: r.slug, errored: Boolean(r.error) })),
    ).toEqual([
      { vendor: 'Amazon Web Services', slug: 'aws', errored: false },
      { vendor: 'Cloud Flare', slug: 'cloudflare', errored: false },
      // Fetch-failed registry row still carries its canonical slug.
      { vendor: 'GitHub', slug: 'github', errored: true },
      // Raw URL reports slug: null.
      { vendor: 'https://status.example.test', slug: null, errored: false },
      // Unresolved input reports slug: null.
      { vendor: 'bad\n# Forged', slug: null, errored: true },
    ]);

    expect(parsed.nextToolSuggestions.map((s) => s.args.vendor)).toEqual(['aws', 'cloudflare']);

    const text = call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    const lines = text.split('\n');
    expect(lines).toContain('### ⚠️ Amazon Web Services (Amazon Web Services → aws)');
    expect(lines).toContain('### ⚠️ Cloudflare (Cloud Flare → cloudflare)');
    expect(lines).toContain('### ❓ GitHub (GitHub → github)');
    expect(lines).toContain('### ✅ Custom Status (https://status.example.test)');
    // Unresolved input with newline is flattened by vendorInline and cannot inject a heading.
    expect(lines).toContain('### ❓ bad # Forged (bad # Forged)');
    expect(lines.filter((l) => /^# /.test(l))).toEqual([]);
  });

  it('keeps slug-identical headings unchanged and leaves out arrow noise when vendor === slug', async () => {
    const { _mockFetchSummary } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as { _mockFetchSummary: ReturnType<typeof vi.fn> };
    _mockFetchSummary.mockResolvedValue({ data: ALL_OPERATIONAL, cached: false });

    const call = await runToolContract(devopsStatusCheck, { vendors: ['github'] });
    expect(call.isError).toBeFalsy();
    const parsed = devopsStatusCheck.output.parse(call.structuredContent);
    expect(parsed.results[0]).toMatchObject({ vendor: 'github', slug: 'github' });
    const text = call.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text.split('\n')).toContain('### ✅ GitHub (github)');
  });

  it.each(['cloud', 'Sendinblue', '---', '   ', 'github\n---', 'aws日本語'])(
    'rejects %j with vendor_not_found',
    async (bad) => {
      const call = await runToolContract(devopsStatusCheck, { vendors: [bad] });
      expect(call.isError).toBe(true);
      expect(call.structuredContent).toMatchObject({
        error: {
          data: { reason: 'vendor_not_found' },
        },
      });
    },
  );
});
