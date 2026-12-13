/**
 * @fileoverview Tests for the devops_get_incidents tool.
 * @module tests/mcp-server/tools/definitions/devops-get-incidents.tool.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VENDOR_REGISTRY } from '@/data/vendor-registry.js';
import { devopsGetIncidents } from '@/mcp-server/tools/definitions/devops-get-incidents.tool.js';
import { productSlugsNotice } from '@/mcp-server/tools/definitions/devops-vendor-result.js';
import { backendHistory, vendorHistory } from '@/services/status-adapters/status-dispatch.js';
import type {
  StatuspageIncidentsResponse,
  StatuspageScheduledMaintenancesResponse,
} from '@/services/statuspage/types.js';
import { initVendorRegistryService } from '@/services/vendor-registry/vendor-registry-service.js';
import { clearFetchCache } from '@/utils/cached-fetch.js';

/**
 * Cache entries expire immediately so every case reaches the fetch fake, and the
 * SSRF guard is off so a redirect hop to another public host resolves no DNS.
 */
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    cacheTtlMs: -1,
    fetchTimeoutMs: 1000,
    certTimeoutMs: 5000,
    dnsTimeoutMs: 3000,
    allowPrivateTargets: true,
    disableActiveProbes: false,
  }),
}));

/** A recorded Statuspage response, trimmed to the records a case needs. */
function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL(`../../../services/statuspage/fixtures/${name}`, import.meta.url),
      'utf-8',
    ),
  );
}

/**
 * Every page of a paged call from `first`, its page at offset 0: each next page is `call`
 * at the last page's nextOffset, until a page carries none. Each nextOffset must pass the
 * offset before it, and the walk reads at most the pages `first`'s totalCount allows at
 * `args.limit`, plus one — or 20 when `first` gives no total — so paging that repeats a page
 * or never ends fails here instead of looping.
 */
async function followNextOffset<P>(
  first: P,
  args: { limit: number } & Record<string, unknown>,
  call: (args: Record<string, unknown>) => Promise<P>,
  paging: (page: P) => { nextOffset?: number | undefined; totalCount?: number | undefined },
): Promise<P[]> {
  const pages = [first];
  const { totalCount, nextOffset } = paging(first);
  const maxPages = totalCount === undefined ? 20 : Math.ceil(totalCount / args.limit) + 1;
  let offset = 0;
  for (let next = nextOffset; next !== undefined; ) {
    expect(next, `nextOffset after the page at offset ${offset}`).toBeGreaterThan(offset);
    expect(pages.length, `pages read before offset ${next}`).toBeLessThan(maxPages);
    offset = next;
    const page = await call({ ...args, offset });
    pages.push(page);
    next = paging(page).nextOffset;
  }
  return pages;
}

/**
 * Only the AWS incident fetcher is replaced — it is the one AWS call that hits the
 * network. `fetchAwsScheduledMaintenances` stays real so the "AWS publishes no
 * maintenance feed" case is proved by the adapter itself, not by a stub.
 */
vi.mock('@/services/status-adapters/aws-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/status-adapters/aws-adapter.js')>();
  return { ...actual, fetchAwsIncidents: vi.fn() };
});

/**
 * The guard stays real — the config above allows private targets, so it passes every
 * URL — and a case that needs a blocked raw URL queues the rejection itself.
 */
vi.mock('@/utils/ssrf-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/ssrf-guard.js')>();
  return { ...actual, assertSafeUrl: vi.fn(actual.assertSafeUrl) };
});

/**
 * vendorHistory answers from the real backend table; a case proving that a notice keys
 * on a feed capability, not on the vendor, overrides one call's answer.
 */
vi.mock('@/services/status-adapters/status-dispatch.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/status-adapters/status-dispatch.js')>();
  return { ...actual, vendorHistory: vi.fn(actual.vendorHistory) };
});

vi.mock('@/services/statuspage/statuspage-service.js', async (importOriginal) => {
  // The dispatch layer classifies a raw URL's failures with the real predicate.
  const { lacksStatuspageFields } =
    await importOriginal<typeof import('@/services/statuspage/statuspage-service.js')>();
  const mockFetchIncidents = vi.fn();
  const mockFetchUnresolvedIncidents = vi.fn();
  const mockFetchScheduledMaintenances = vi.fn();
  const mockFetchUpcomingScheduledMaintenances = vi.fn();
  const mockFetchActiveScheduledMaintenances = vi.fn();
  const mockFetchHistory = vi.fn();
  // Read only for an entry scoped to part of a shared page, for its component table.
  const mockFetchSummary = vi.fn();
  return {
    getStatuspageService: () => ({
      fetchIncidents: mockFetchIncidents,
      fetchUnresolvedIncidents: mockFetchUnresolvedIncidents,
      fetchScheduledMaintenances: mockFetchScheduledMaintenances,
      fetchUpcomingScheduledMaintenances: mockFetchUpcomingScheduledMaintenances,
      fetchActiveScheduledMaintenances: mockFetchActiveScheduledMaintenances,
      fetchHistory: mockFetchHistory,
      fetchSummary: mockFetchSummary,
    }),
    initStatuspageService: vi.fn(),
    lacksStatuspageFields,
    _mockFetchIncidents: mockFetchIncidents,
    _mockFetchUnresolvedIncidents: mockFetchUnresolvedIncidents,
    _mockFetchScheduledMaintenances: mockFetchScheduledMaintenances,
    _mockFetchUpcomingScheduledMaintenances: mockFetchUpcomingScheduledMaintenances,
    _mockFetchActiveScheduledMaintenances: mockFetchActiveScheduledMaintenances,
    _mockFetchHistory: mockFetchHistory,
    _mockFetchSummary: mockFetchSummary,
  };
});

const RESOLVED_INCIDENT: StatuspageIncidentsResponse = {
  page: {
    id: 'p1',
    name: 'GitHub',
    time_zone: 'UTC',
    updated_at: '',
    url: 'https://www.githubstatus.com',
  },
  incidents: [
    {
      id: 'inc-001',
      name: 'API Rate Limiting Issue',
      impact: 'minor',
      status: 'resolved',
      created_at: '2025-01-01T08:00:00Z',
      started_at: '2025-01-01T08:00:00Z',
      resolved_at: '2025-01-01T10:00:00Z',
      monitoring_at: null,
      page_id: 'p1',
      shortlink: 'https://stspg.io/001',
      components: [],
      incident_updates: [
        {
          id: 'u1',
          body: 'We are investigating an issue.',
          status: 'investigating',
          created_at: '2025-01-01T08:05:00Z',
          display_at: '',
          affected_components: [
            {
              code: 'c1',
              name: 'API',
              new_status: 'degraded_performance',
              old_status: 'operational',
            },
          ],
        },
        {
          id: 'u2',
          body: 'Issue resolved.',
          status: 'resolved',
          created_at: '2025-01-01T10:00:00Z',
          display_at: '',
          affected_components: null,
        },
      ],
    },
  ],
};

const EMPTY_SCHEDULED: StatuspageScheduledMaintenancesResponse = {
  page: {
    id: 'p1',
    name: 'GitHub',
    time_zone: 'UTC',
    updated_at: '',
    url: 'https://www.githubstatus.com',
  },
  scheduled_maintenances: [],
};

beforeAll(() => {
  initVendorRegistryService();
});

/**
 * The shared response cache expires by wall clock, and the deep-history cases pin the
 * clock, so an entry cached at one time can read back as fresh at another. Clearing it
 * keeps every case independent of the order the cases run in.
 */
beforeEach(() => {
  clearFetchCache();
});

/**
 * Route the mocked service accessor to a real StatuspageService, so a case runs the
 * real fetch, redirect, and shape-gate path down to the fetch fake.
 */
async function useRealStatuspageService() {
  const actual = await vi.importActual<
    typeof import('@/services/statuspage/statuspage-service.js')
  >('@/services/statuspage/statuspage-service.js');
  const real = new actual.StatuspageService();
  const {
    _mockFetchIncidents,
    _mockFetchUnresolvedIncidents,
    _mockFetchScheduledMaintenances,
    _mockFetchUpcomingScheduledMaintenances,
    _mockFetchActiveScheduledMaintenances,
    _mockFetchHistory,
    _mockFetchSummary,
  } = (await import('@/services/statuspage/statuspage-service.js')) as unknown as {
    _mockFetchIncidents: ReturnType<typeof vi.fn>;
    _mockFetchUnresolvedIncidents: ReturnType<typeof vi.fn>;
    _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
    _mockFetchUpcomingScheduledMaintenances: ReturnType<typeof vi.fn>;
    _mockFetchActiveScheduledMaintenances: ReturnType<typeof vi.fn>;
    _mockFetchHistory: ReturnType<typeof vi.fn>;
    _mockFetchSummary: ReturnType<typeof vi.fn>;
  };
  // Every argument is forwarded, so the caller's signal reaches the real fetch.
  _mockFetchSummary.mockImplementation((...args: Parameters<typeof real.fetchSummary>) =>
    real.fetchSummary(...args),
  );
  _mockFetchIncidents.mockImplementation((...args: Parameters<typeof real.fetchIncidents>) =>
    real.fetchIncidents(...args),
  );
  _mockFetchUnresolvedIncidents.mockImplementation(
    (...args: Parameters<typeof real.fetchUnresolvedIncidents>) =>
      real.fetchUnresolvedIncidents(...args),
  );
  _mockFetchScheduledMaintenances.mockImplementation(
    (...args: Parameters<typeof real.fetchScheduledMaintenances>) =>
      real.fetchScheduledMaintenances(...args),
  );
  _mockFetchUpcomingScheduledMaintenances.mockImplementation(
    (...args: Parameters<typeof real.fetchUpcomingScheduledMaintenances>) =>
      real.fetchUpcomingScheduledMaintenances(...args),
  );
  _mockFetchActiveScheduledMaintenances.mockImplementation(
    (...args: Parameters<typeof real.fetchActiveScheduledMaintenances>) =>
      real.fetchActiveScheduledMaintenances(...args),
  );
  _mockFetchHistory.mockImplementation((...args: Parameters<typeof real.fetchHistory>) =>
    real.fetchHistory(...args),
  );
}

describe('devopsGetIncidents', () => {
  it('returns resolved incidents with full detail', async () => {
    const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
      _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
    };
    _mockFetchIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });
    _mockFetchScheduledMaintenances.mockResolvedValue({ data: EMPTY_SCHEDULED, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({
      vendor: 'github',
      filter: 'all',
      updates: 'all',
    });
    const result = await devopsGetIncidents.handler(input, ctx);

    expect(result.vendor).toBe('github');
    expect(result.incidents).toHaveLength(1);
    expect(result.incidents[0]!.id).toBe('inc-001');
    expect(result.incidents[0]!.name).toBe('API Rate Limiting Issue');
    expect(result.incidents[0]!.impact).toBe('minor');
    expect(result.incidents[0]!.status).toBe('resolved');
    expect(result.incidents[0]!.created_at).toBe('2025-01-01T08:00:00Z');
    expect(result.incidents[0]!.duration_minutes).toBe(120);
    expect(result.incidents[0]!.updates).toHaveLength(2);
    expect(result.incidents[0]!.update_count).toBe(2);
    expect(result.incidents[0]!.affected_components).toContain('API');
    expect(result.total_returned).toBe(1);
  });

  it('filters to active incidents only', async () => {
    const { _mockFetchUnresolvedIncidents } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchUnresolvedIncidents: ReturnType<typeof vi.fn>;
    };
    // Only a resolved incident in the feed — defense-in-depth active filter returns empty.
    _mockFetchUnresolvedIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'active' });
    const result = await devopsGetIncidents.handler(input, ctx);
    expect(result.incidents).toHaveLength(0);
  });

  it('throws vendor_not_found for unknown slug', async () => {
    const result = await runToolContract(devopsGetIncidents, {
      vendor: 'unknown-xyz',
      filter: 'all',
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

  it('throws target_blocked with the guard sentence, sentinel stripped, for a blocked raw URL', async () => {
    const { assertSafeUrl } = await import('@/utils/ssrf-guard.js');
    vi.mocked(assertSafeUrl).mockRejectedValueOnce(
      new Error(
        'SSRF_BLOCKED: URL "http://169.254.169.254" resolves to 169.254.169.254 (link-local / cloud-metadata).',
      ),
    );

    const result = await runToolContract(devopsGetIncidents, {
      vendor: 'http://169.254.169.254',
      filter: 'all',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        message:
          'URL "http://169.254.169.254" resolves to 169.254.169.254 (link-local / cloud-metadata).',
        data: {
          reason: 'target_blocked',
          recovery: { hint: expect.stringContaining('DEVOPS_STATUS_ALLOW_PRIVATE_TARGETS') },
        },
      },
    });
  });

  it('filters to resolved incidents only', async () => {
    const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
      _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
    };
    _mockFetchIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });
    _mockFetchScheduledMaintenances.mockResolvedValue({ data: EMPTY_SCHEDULED, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved' });
    const result = await devopsGetIncidents.handler(input, ctx);

    // The fixture incident has status 'resolved'
    expect(result.incidents).toHaveLength(1);
    expect(result.incidents[0]!.status).toBe('resolved');
  });

  it('filter: scheduled uses scheduled_maintenances key from API response', async () => {
    // Regression: scheduled-maintenances endpoint returns { scheduled_maintenances: [] },
    // NOT { incidents: [] }. The handler must use data.scheduled_maintenances.
    const SCHEDULED_RESPONSE: StatuspageScheduledMaintenancesResponse = {
      page: {
        id: 'p1',
        name: 'GitHub',
        time_zone: 'UTC',
        updated_at: '',
        url: 'https://www.githubstatus.com',
      },
      scheduled_maintenances: [
        {
          id: 'maint-001',
          name: 'Planned DB Migration',
          impact: 'none',
          status: 'scheduled',
          created_at: '2025-02-01T00:00:00Z',
          started_at: '2025-02-01T00:00:00Z',
          resolved_at: null,
          monitoring_at: null,
          page_id: 'p1',
          shortlink: 'https://stspg.io/maint-001',
          components: [],
          incident_updates: [],
          scheduled_for: '2025-02-05T02:00:00Z',
          scheduled_until: '2025-02-05T04:00:00Z',
        },
      ],
    };

    const { _mockFetchScheduledMaintenances } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
    };
    _mockFetchScheduledMaintenances.mockResolvedValue({ data: SCHEDULED_RESPONSE, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'scheduled' });
    const result = await devopsGetIncidents.handler(input, ctx);

    expect(result.incidents).toHaveLength(1);
    // Scheduled maintenances get impact='maintenance' from normalizeIncident
    expect(result.incidents[0]!.impact).toBe('maintenance');
    expect(result.incidents[0]!.scheduled_for).toBe('2025-02-05T02:00:00Z');
  });

  it('handles null started_at and shortlink (vendors using newer Statuspage format)', async () => {
    // Regression: some Statuspage-compatible APIs (e.g., the one incident.io serves at
    // status.openai.com, read here as a raw URL) omit started_at and shortlink entirely.
    // The API returns these fields as absent (undefined at runtime, null after ?? null coercion).
    // The output schema must accept null/undefined; durationMinutes must not throw.
    const SPARSE_INCIDENTS: StatuspageIncidentsResponse = {
      page: {
        id: 'p-openai',
        name: 'OpenAI',
        time_zone: 'UTC',
        updated_at: '',
        url: 'https://status.openai.com',
      },
      incidents: [
        {
          id: 'inc-sparse-001',
          name: 'Service Disruption',
          impact: 'critical',
          status: 'resolved',
          created_at: '2026-05-28T19:00:00Z',
          // started_at and shortlink intentionally absent (as in real OpenAI API responses)
          resolved_at: '2026-05-28T21:00:00Z',
          monitoring_at: null,
          page_id: 'p-openai',
          components: [],
          incident_updates: [
            {
              id: 'u1',
              body: 'Resolved.',
              status: 'resolved',
              created_at: '2026-05-28T21:00:00Z',
              display_at: '2026-05-28T21:00:00Z',
              affected_components: null,
            },
          ],
        } as unknown as StatuspageIncidentsResponse['incidents'][number],
      ],
    };

    const { _mockFetchIncidents } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
    };
    _mockFetchIncidents.mockResolvedValue({ data: SPARSE_INCIDENTS, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({
      vendor: 'https://status.openai.com',
      filter: 'resolved',
    });
    const result = await devopsGetIncidents.handler(input, ctx);

    expect(result.incidents).toHaveLength(1);
    expect(result.incidents[0]!.started_at).toBeNull();
    expect(result.incidents[0]!.shortlink).toBeNull();
    // duration_minutes should be null when started_at is absent (can't compute elapsed time)
    expect(result.incidents[0]!.duration_minutes).toBeNull();
  });

  it('keeps a merged list newest first when one record has no timestamp, and lists an undated update oldest', async () => {
    const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
      _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
    };
    const base = RESOLVED_INCIDENT.incidents[0]!;
    // created_at '' is what the incident.io adapter writes for a record with no published_at.
    const on = (id: string, day: number | null) => ({
      ...base,
      id,
      created_at: day === null ? '' : `2026-11-${String(day).padStart(2, '0')}T10:00:00Z`,
      started_at: null,
    });
    const undatedUpdate = {
      id: 'u-undated',
      body: 'Undated note.',
      status: 'monitoring',
      created_at: '',
      display_at: '',
      affected_components: null,
    };
    _mockFetchIncidents.mockResolvedValue({
      data: {
        ...RESOLVED_INCIDENT,
        incidents: [
          { ...on('i14', 14), incident_updates: [...base.incident_updates, undatedUpdate] },
          on('i12', 12),
          on('i10', 10),
          on('i08', 8),
          on('i06', 6),
          on('i04', 4),
          on('undated', null),
        ],
      },
      cached: false,
    });
    _mockFetchScheduledMaintenances.mockResolvedValue({
      data: {
        ...EMPTY_SCHEDULED,
        scheduled_maintenances: [on('m13', 13), on('m07', 7), on('m03', 3)],
      },
      cached: false,
    });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({
      vendor: 'github',
      filter: 'all',
      limit: 50,
      updates: 'all',
    });
    const result = await devopsGetIncidents.handler(input, ctx);

    expect(result.incidents.map((i) => i.id)).toEqual([
      'i14',
      'm13',
      'i12',
      'i10',
      'i08',
      'm07',
      'i06',
      'i04',
      'm03',
      'undated',
    ]);
    expect(result.incidents[0]!.updates.map((u) => u.body)).toEqual([
      'Undated note.',
      'We are investigating an issue.',
      'Issue resolved.',
    ]);
  });

  it('suggests a filter that takes no until without the until the call set', async () => {
    const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
      _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
    };
    _mockFetchScheduledMaintenances.mockResolvedValue({ data: EMPTY_SCHEDULED, cached: false });
    const ctx = () => createMockContext({ errors: devopsGetIncidents.errors });

    // No incident record at all: only "scheduled" can return more, and it rejects until.
    _mockFetchIncidents.mockResolvedValue({
      data: { ...RESOLVED_INCIDENT, incidents: [] },
      cached: false,
    });
    const emptyCtx = ctx();
    await devopsGetIncidents.handler(
      devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', until: '2026-11-15' }),
      emptyCtx,
    );
    expect(getEnrichment(emptyCtx).notice).toBe(
      'GitHub currently lists no incidents. Try filter: "scheduled" without since or until for its maintenance windows.',
    );

    // Records, none resolved: "active" and "scheduled" are offered and reject until too.
    const open = { ...RESOLVED_INCIDENT.incidents[0]!, status: 'investigating', resolved_at: null };
    _mockFetchIncidents.mockResolvedValue({
      data: { ...RESOLVED_INCIDENT, incidents: [open] },
      cached: false,
    });
    const openCtx = ctx();
    await devopsGetIncidents.handler(
      devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', until: '2026-11-15' }),
      openCtx,
    );
    expect(getEnrichment(openCtx).notice).toBe(
      'No incidents matched filter "resolved" for GitHub. Try filter: "all" or "active" or "scheduled". Drop since and until for "active" or "scheduled", which accept neither.',
    );
  });

  it('non-truncated results pass the effective-output parse without enrichment (#5)', async () => {
    // Regression for #5: every enrichment field is written only on the path that
    // produces it, so they must be optional — a plain result (nothing capped, nothing
    // empty, the vendor feed nowhere near its ceiling) must validate against
    // output.extend(enrichment) with no enrichment written at all.
    const { _mockFetchIncidents } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
    };
    _mockFetchIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({
      vendor: 'github',
      filter: 'resolved',
      limit: 3,
    });
    const result = await devopsGetIncidents.handler(input, ctx);

    expect(result.incidents).toHaveLength(1);
    expect(result.total_returned).toBe(1);
    expect(getEnrichment(ctx)).toEqual({});

    const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
    expect(() => effectiveOutput.parse({ ...result, ...getEnrichment(ctx) })).not.toThrow();
  });

  it('writes truncation enrichment when more incidents matched than the limit', async () => {
    const TWO_INCIDENTS: StatuspageIncidentsResponse = {
      ...RESOLVED_INCIDENT,
      incidents: [
        RESOLVED_INCIDENT.incidents[0]!,
        { ...RESOLVED_INCIDENT.incidents[0]!, id: 'inc-002', name: 'Second Incident' },
      ],
    };
    const { _mockFetchIncidents } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
    };
    _mockFetchIncidents.mockResolvedValue({ data: TWO_INCIDENTS, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({
      vendor: 'github',
      filter: 'resolved',
      limit: 1,
    });
    const result = await devopsGetIncidents.handler(input, ctx);

    expect(result.incidents).toHaveLength(1);
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 1, cap: 1 });
  });

  it('a truncated page carries nextOffset and the guidance through the declared enrichment (#24)', async () => {
    // The handler always composed continuation guidance, but the enrichment block
    // declared neither `notice` nor `nextOffset`, so output.extend(enrichment) — the
    // schema that builds structuredContent and the content[] trailer — stripped both.
    const base = RESOLVED_INCIDENT.incidents[0]!;
    const THREE: StatuspageIncidentsResponse = {
      ...RESOLVED_INCIDENT,
      incidents: [
        { ...base, id: 'inc-a' },
        { ...base, id: 'inc-b' },
        { ...base, id: 'inc-c' },
      ],
    };
    const { _mockFetchIncidents } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
    };
    _mockFetchIncidents.mockResolvedValue({ data: THREE, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const result = await devopsGetIncidents.handler(
      devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', limit: 1, offset: 0 }),
      ctx,
    );

    const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
    const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

    // The typed continuation value — an agent should not parse an offset out of prose.
    expect(structured.nextOffset).toBe(1);
    expect(structured.totalCount).toBe(3);
    // …and the same value stated in the human-readable trailer.
    expect(structured.notice).toContain('offset: 1');
    expect(structured.notice).toContain('of 3');

    // A second call at the disclosed offset returns the next window, not a repeat.
    const ctx2 = createMockContext({ errors: devopsGetIncidents.errors });
    const page2 = await devopsGetIncidents.handler(
      devopsGetIncidents.input.parse({
        vendor: 'github',
        filter: 'resolved',
        limit: 1,
        offset: structured.nextOffset as number,
      }),
      ctx2,
    );
    expect(page2.incidents.map((i) => i.id)).toEqual(['inc-b']);

    // The last page must not advertise a next one — an agent looping on nextOffset
    // needs its absence to be the stop condition.
    const ctx3 = createMockContext({ errors: devopsGetIncidents.errors });
    const page3 = await devopsGetIncidents.handler(
      devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', limit: 1, offset: 2 }),
      ctx3,
    );
    expect(page3.incidents.map((i) => i.id)).toEqual(['inc-c']);
    expect(effectiveOutput.parse({ ...page3, ...getEnrichment(ctx3) }).nextOffset).toBeUndefined();
  });

  it('pages through incidents with offset, disclosing totalCount and truncation (#22)', async () => {
    const base = RESOLVED_INCIDENT.incidents[0]!;
    const THREE: StatuspageIncidentsResponse = {
      ...RESOLVED_INCIDENT,
      incidents: [
        { ...base, id: 'inc-a', name: 'First' },
        { ...base, id: 'inc-b', name: 'Second' },
        { ...base, id: 'inc-c', name: 'Third' },
      ],
    };
    const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
      _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
    };
    _mockFetchIncidents.mockResolvedValue({ data: THREE, cached: false });
    _mockFetchScheduledMaintenances.mockResolvedValue({ data: EMPTY_SCHEDULED, cached: false });

    // First page — offset 0, limit 2: two incidents, truncated, true total disclosed.
    const ctx1 = createMockContext({ errors: devopsGetIncidents.errors });
    const page1 = await devopsGetIncidents.handler(
      devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', limit: 2, offset: 0 }),
      ctx1,
    );
    expect(page1.incidents.map((i) => i.id)).toEqual(['inc-a', 'inc-b']);
    expect(page1.total_returned).toBe(2);
    expect(getEnrichment(ctx1)).toMatchObject({
      truncated: true,
      shown: 2,
      cap: 2,
      totalCount: 3,
      nextOffset: 2,
    });

    // Second page — offset 2: the remaining incident, no truncation, no enrichment.
    const ctx2 = createMockContext({ errors: devopsGetIncidents.errors });
    const page2 = await devopsGetIncidents.handler(
      devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', limit: 2, offset: 2 }),
      ctx2,
    );
    expect(page2.incidents.map((i) => i.id)).toEqual(['inc-c']);
    expect(page2.total_returned).toBe(1);
    expect(getEnrichment(ctx2)).toEqual({});

    // The two windows cover the full set with no overlap — every incident is reachable.
    const seen = [...page1.incidents, ...page2.incidents].map((i) => i.id);
    expect(new Set(seen)).toEqual(new Set(['inc-a', 'inc-b', 'inc-c']));
    expect(seen).toHaveLength(3);
  });

  it('returns null duration_minutes when resolved_at precedes started_at (#6)', async () => {
    // Regression for #6: vendor-authored Statuspage data can carry inverted
    // timestamps; the derived duration must be null, never negative.
    const INVERTED: StatuspageIncidentsResponse = {
      ...RESOLVED_INCIDENT,
      incidents: [
        {
          ...RESOLVED_INCIDENT.incidents[0]!,
          id: 'inc-inverted',
          started_at: '2026-06-19T14:38:09.691Z',
          resolved_at: '2026-06-17T19:00:00.000Z',
        },
      ],
    };
    const { _mockFetchIncidents } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
    };
    _mockFetchIncidents.mockResolvedValue({ data: INVERTED, cached: false });

    const ctx = createMockContext({ errors: devopsGetIncidents.errors });
    const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved' });
    const result = await devopsGetIncidents.handler(input, ctx);

    expect(result.incidents).toHaveLength(1);
    expect(result.incidents[0]!.duration_minutes).toBeNull();
  });

  it('format omits the duration when duration_minutes is null', () => {
    const result = {
      vendor: 'github',
      slug: 'github',
      name: 'GitHub',
      incidents: [
        {
          id: 'inc-nodur',
          name: 'Webhook Incident',
          impact: 'minor' as const,
          status: 'resolved',
          created_at: '2026-06-17T19:00:00.000Z',
          started_at: '2026-06-19T14:38:09.691Z',
          resolved_at: '2026-06-17T19:00:00.000Z',
          scheduled_for: null,
          scheduled_until: null,
          duration_minutes: null,
          shortlink: null,
          affected_components: [],
          updates: [],
          update_count: 0,
          source: 'api' as const,
        },
      ],
      total_returned: 1,
      statuspage_url: 'https://www.githubstatus.com',
    };
    const blocks = devopsGetIncidents.format!(result);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Resolved:** 2026-06-17T19:00:00.000Z');
    expect(text).not.toMatch(/\(-?\d+ min\)/);
    expect(text).not.toContain('? min');
  });

  it('format states an empty result without guessing a follow-up filter (#17, #34)', () => {
    const result = {
      vendor: 'github',
      slug: 'github',
      name: 'GitHub',
      incidents: [],
      total_returned: 0,
      statuspage_url: 'https://www.githubstatus.com',
    };
    const blocks = devopsGetIncidents.format!(result);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('GitHub');
    expect(text).toContain('github');
    expect(text).toMatch(/no incidents/i);
    // format() receives only the domain object — no filter, offset, or backend — so
    // it cannot name a useful follow-up. The handler writes that to `notice`, which
    // the framework renders into this same content[] block as a trailer; a filter
    // named here would contradict it (see the empty-result guidance tests below).
    expect(text).not.toMatch(/"all"|"resolved"|"active"|"scheduled"/);
  });

  /**
   * Every omitted incident must stay discoverable: when the vendor's own feed, not
   * this tool's window, is what bounded the history, the response says so and names
   * the ceiling rather than presenting a full window as complete history (#25).
   */
  describe('upstream history ceiling', () => {
    function incidentsPage(count: number): StatuspageIncidentsResponse {
      const base = RESOLVED_INCIDENT.incidents[0]!;
      return {
        ...RESOLVED_INCIDENT,
        incidents: Array.from({ length: count }, (_, i) => ({ ...base, id: `inc-${i}` })),
      };
    }

    it('discloses the 50-record Statuspage cap when the feed returns 50 (#25)', async () => {
      const { _mockFetchIncidents } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({ data: incidentsPage(50), cached: false });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', limit: 50 }),
        ctx,
      );

      // The window covers everything the feed returned, so tool-side truncation is
      // silent — the cap is the vendor's, and only the ceiling signal reveals it.
      expect(result.total_returned).toBe(50);
      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      expect(structured.truncated).toBeUndefined();
      expect(structured.upstreamCeiling).toBe(50);
      // Says the omitted incidents are unreachable by paging, not just "capped", and, on a
      // Statuspage page read without since, that since reaches them through its archive (#97),
      // keeping the status page for a page that publishes none.
      expect(structured.notice).toBe(
        "The vendor's status API returns at most 50 incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable at any offset. Set since to reach them through the status page's history archive, 24 months back at most, where the page publishes one; where it publishes none, see https://www.githubstatus.com for the older history.",
      );

      // Control: one record short of the ceiling is the whole history, so claiming a
      // cap there would be as wrong as hiding it above.
      const ctxUnder = createMockContext({ errors: devopsGetIncidents.errors });
      _mockFetchIncidents.mockResolvedValue({ data: incidentsPage(49), cached: false });
      const under = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', limit: 50 }),
        ctxUnder,
      );
      expect(under.total_returned).toBe(49);
      expect(getEnrichment(ctxUnder)).toEqual({});
    });

    it('composes the ceiling with paging guidance when both bound the result (#24, #25)', async () => {
      const { _mockFetchIncidents } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({ data: incidentsPage(50), cached: false });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved', limit: 20 }),
        ctx,
      );

      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      // `notice` is last-wins across enrich calls, so both reasons must survive in one string.
      expect(structured.nextOffset).toBe(20);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('offset: 20');
      expect(structured.notice).toContain('at most 50 incidents');
    });
  });

  /**
   * Statuspage's scheduled-maintenances.json serves the 50 most recent windows by start and
   * ignores every paging parameter, so a list at 50 leaves out the windows that start before
   * its earliest. twilio-scheduled-maintenances-20261127.json is that list as Twilio served it
   * on 2026-11-27: 28 scheduled and 22 completed windows, the earliest starting
   * 2026-11-23T21:00-08:00 (2026-11-24 UTC), none touching a SendGrid component (#106).
   */
  describe('maintenance feed ceiling (#106)', () => {
    const TWILIO = 'https://status.twilio.com';
    /** Just after the capture was served; the history-archive floor is 2024-11-28. */
    const NOW = '2026-11-28T02:00:00Z';
    type Window = StatuspageScheduledMaintenancesResponse['scheduled_maintenances'][number];
    type Payload = {
      incidents: Array<{ id: string; impact: string; source: string }>;
      total_returned: number;
      nextOffset?: number;
      upstreamCeiling?: number;
      maintenanceCeiling?: number;
      notice?: string;
    };

    const capture = () =>
      fixture(
        'twilio-scheduled-maintenances-20261127.json',
      ) as StatuspageScheduledMaintenancesResponse;
    const windows = () => capture().scheduled_maintenances;

    /** The sentence where filter "all" with since reaches the windows, the page named once. */
    const SINCE =
      'The vendor\'s scheduled-maintenance feed returns at most 50 windows per fetch, the most recent by start, and offers no pagination, so windows starting before the earliest one it returned, which starts on 2026-11-24, are not reachable at any offset; filter: "all" with since reads those completed windows from the status page\'s history archive, 24 months back at most, where the page publishes one, and https://status.twilio.com lists them where it publishes none.';
    /** The same, after an incident-ceiling sentence that already names the status page. */
    const SINCE_AFTER_INCIDENTS =
      'The vendor\'s scheduled-maintenance feed returns at most 50 windows per fetch, the most recent by start, and offers no pagination, so windows starting before the earliest one it returned, which starts on 2026-11-24, are not reachable at any offset; filter: "all" with since reads those completed windows from the status page\'s history archive, 24 months back at most, where the page publishes one.';
    /** The sentence where no archive read reaches the windows. */
    const PAGE =
      "The vendor's scheduled-maintenance feed returns at most 50 windows per fetch, the most recent by start, and offers no pagination, so windows starting before the earliest one it returned, which starts on 2026-11-24, are not reachable through this tool at any offset; see https://status.twilio.com for them.";
    const PAGE_AFTER_INCIDENTS =
      "The vendor's scheduled-maintenance feed returns at most 50 windows per fetch, the most recent by start, and offers no pagination, so windows starting before the earliest one it returned, which starts on 2026-11-24, are not reachable through this tool at any offset; the status page lists them.";
    /** Twilio's incident-ceiling sentences, as the upstream history ceiling cases pin them. */
    const INCIDENTS_SINCE =
      "The vendor's status API returns at most 50 incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable at any offset. Set since to reach them through the status page's history archive, 24 months back at most, where the page publishes one; where it publishes none, see https://status.twilio.com for the older history.";
    const INCIDENTS_PAGE =
      "The vendor's status API returns at most 50 incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable through this tool at any offset. See https://status.twilio.com for the older history.";
    const paging = (from: number, to: number, of: number) =>
      `Showing incidents ${from}–${to} of ${of}. Call again with offset: ${to} for the next page, or narrow with filter, since, until, or match.`;

    async function mocks() {
      return (await import('@/services/statuspage/statuspage-service.js')) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchUnresolvedIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
        _mockFetchUpcomingScheduledMaintenances: ReturnType<typeof vi.fn>;
        _mockFetchActiveScheduledMaintenances: ReturnType<typeof vi.fn>;
        _mockFetchHistory: ReturnType<typeof vi.fn>;
        _mockFetchSummary: ReturnType<typeof vi.fn>;
      };
    }

    /** A history page `page` quarters back from the clock's quarter, holding no record. */
    function emptyQuarter(_url: string, page: number) {
      const now = new Date(Date.now());
      const quarter = Math.floor(now.getUTCMonth() / 3) - (page - 1);
      const start = new Date(Date.UTC(now.getUTCFullYear(), quarter * 3, 1));
      return Promise.resolve({
        data: { start_time: `${start.toISOString().slice(0, 10)}T00:00:00-08:00`, months: [] },
        cached: false,
      });
    }

    /**
     * Twilio's page: its 50 recorded incidents (so its incident feed is at its ceiling too,
     * unless `incidents` says otherwise), `list` as its maintenance feed, its component table,
     * empty secondary feeds by default, and a history archive of empty quarters.
     */
    async function serve(
      list: Window[],
      incidents = 50,
      secondary: { upcoming?: Window[]; active?: Window[] } = {},
    ) {
      const m = await mocks();
      const feed = fixture('twilio-incidents.json') as StatuspageIncidentsResponse;
      m._mockFetchIncidents.mockResolvedValue({
        data: { ...feed, incidents: feed.incidents.slice(0, incidents) },
        cached: false,
      });
      m._mockFetchUnresolvedIncidents.mockResolvedValue({
        data: { page: feed.page, incidents: [] },
        cached: false,
      });
      m._mockFetchScheduledMaintenances.mockResolvedValue({
        data: { page: capture().page, scheduled_maintenances: list },
        cached: false,
      });
      m._mockFetchUpcomingScheduledMaintenances.mockResolvedValue({
        data: { page: capture().page, scheduled_maintenances: secondary.upcoming ?? [] },
        cached: false,
      });
      m._mockFetchActiveScheduledMaintenances.mockResolvedValue({
        data: { page: capture().page, scheduled_maintenances: secondary.active ?? [] },
        cached: false,
      });
      m._mockFetchSummary.mockResolvedValue({
        data: JSON.parse(
          readFileSync(
            new URL(
              '../../../services/status-adapters/fixtures/statuspage-twilio-summary.json',
              import.meta.url,
            ),
            'utf-8',
          ),
        ),
        cached: false,
      });
      m._mockFetchHistory.mockClear();
      m._mockFetchHistory.mockImplementation(emptyQuarter);
      return m;
    }

    /** One call through the production contract, both surfaces as received. */
    async function call(args: Record<string, unknown>) {
      const result = await runToolContract(devopsGetIncidents, args as never);
      expect(result.isError).toBeFalsy();
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return { payload: result.structuredContent as Payload, text };
    }

    /** The notice appears once in content[], and the field beside it. */
    function bothSurfaces({ payload, text }: { payload: Payload; text: string }) {
      expect(text.split(payload.notice!)).toHaveLength(2);
      expect(text).toMatch(/maintenanceCeiling\W+50/i);
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(NOW));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('twilio, scheduled, limit 50: discloses the ceiling and the way past it on both surfaces', async () => {
      await serve(windows());
      const page = await call({ vendor: 'twilio', filter: 'scheduled', limit: 50 });

      expect(page.payload.total_returned).toBe(50);
      expect(page.payload.incidents.every((i) => i.impact === 'maintenance')).toBe(true);
      expect(page.payload).toMatchObject({ maintenanceCeiling: 50, notice: SINCE });
      // The incident feed is not read under scheduled, so its ceiling stays unsaid.
      expect(page.payload).not.toHaveProperty('upstreamCeiling');
      expect(page.payload).not.toHaveProperty('nextOffset');
      bothSurfaces(page);
      expect(SINCE.split(TWILIO)).toHaveLength(2);
    });

    it('twilio, scheduled, limit 1: the same ceiling sentence after the paging sentence', async () => {
      await serve(windows());
      const page = await call({ vendor: 'twilio', filter: 'scheduled', limit: 1 });

      expect(page.payload).toMatchObject({
        total_returned: 1,
        nextOffset: 1,
        maintenanceCeiling: 50,
        notice: `${paging(1, 1, 50)} ${SINCE}`,
      });
      bothSurfaces(page);
    });

    it('twilio, all: both ceilings, one sentence each, the status page named once', async () => {
      await serve(windows());
      const page = await call({ vendor: 'twilio', limit: 50 });

      expect(page.payload).toMatchObject({
        total_returned: 50,
        nextOffset: 50,
        upstreamCeiling: 50,
        maintenanceCeiling: 50,
        notice: `${paging(1, 50, 100)} ${INCIDENTS_SINCE} ${SINCE_AFTER_INCIDENTS}`,
      });
      expect(page.payload.notice!.split(TWILIO)).toHaveLength(2);
      bothSurfaces(page);
    });

    it('discloses both ceilings the same way at any limit and under either mode', async () => {
      await serve(windows());
      const tails = new Set<string>();
      for (const limit of [1, 10, 50]) {
        for (const updates of ['latest', 'all'] as const) {
          const { payload } = await call({ vendor: 'twilio', limit, updates });
          expect(payload.upstreamCeiling).toBe(50);
          expect(payload.maintenanceCeiling).toBe(50);
          const opening = `${paging(1, limit, 100)} `;
          expect(payload.notice!.startsWith(opening)).toBe(true);
          tails.add(payload.notice!.slice(opening.length));
        }
      }
      expect([...tails]).toEqual([`${INCIDENTS_SINCE} ${SINCE_AFTER_INCIDENTS}`]);
    });

    it('sets nothing for a list under the ceiling: 49 windows, and github with 34', async () => {
      await serve(windows().slice(0, 49));
      const short = await call({ vendor: 'twilio', filter: 'scheduled', limit: 50 });
      expect(short.payload.total_returned).toBe(49);
      expect(short.payload).not.toHaveProperty('maintenanceCeiling');
      expect(short.payload).not.toHaveProperty('notice');

      const m = await mocks();
      const github = fixture(
        'github-scheduled-maintenances-20261014.json',
      ) as StatuspageScheduledMaintenancesResponse;
      expect(github.scheduled_maintenances).toHaveLength(34);
      m._mockFetchScheduledMaintenances.mockResolvedValue({ data: github, cached: false });
      const whole = await call({ vendor: 'github', filter: 'scheduled', limit: 50 });
      expect(whole.payload.total_returned).toBe(34);
      expect(whole.payload).not.toHaveProperty('maintenanceCeiling');
      expect(whole.payload).not.toHaveProperty('notice');
      // The default page keeps its paging sentence alone.
      const first = await call({ vendor: 'github', filter: 'scheduled' });
      expect(first.payload).not.toHaveProperty('maintenanceCeiling');
      expect(first.payload.notice).toBe(paging(1, 10, 34));
    });

    it("sendgrid, scheduled: counts Twilio's whole feed and points to the status page, no window in scope", async () => {
      await serve(windows());
      const page = await call({ vendor: 'sendgrid', filter: 'scheduled' });

      expect(page.payload.incidents).toEqual([]);
      expect(page.payload).toMatchObject({
        maintenanceCeiling: 50,
        notice: `No incidents matched filter "scheduled" for SendGrid. Try filter: "all" or "active" or "resolved". ${PAGE}`,
      });
      // sendgrid reads no archive, so since is no way past the ceiling for it.
      expect(page.payload.notice).not.toContain('since');
      bothSurfaces(page);
    });

    it('sendgrid, all: both ceilings point to the status page, named once', async () => {
      await serve(windows());
      const page = await call({ vendor: 'sendgrid' });

      expect(page.payload).toMatchObject({
        incidents: [],
        upstreamCeiling: 50,
        maintenanceCeiling: 50,
        notice: `None of the incidents or maintenance windows SendGrid's status feed returned touch SendGrid's components, so the narrower filters have nothing to return either. ${INCIDENTS_PAGE} ${PAGE_AFTER_INCIDENTS}`,
      });
      expect(page.payload.notice!.split(TWILIO)).toHaveLength(2);
      bothSurfaces(page);
    });

    /**
     * Under the incident ceiling but at the maintenance one, an empty "all" for a scoped entry
     * read only part of the shared page's windows, so it never claims the feed was spanned.
     */
    it('sendgrid, all, incidents under their ceiling: no "spans everything" claim at the maintenance ceiling', async () => {
      await serve(windows(), 49);
      const page = await call({ vendor: 'sendgrid' });

      expect(page.payload.incidents).toEqual([]);
      expect(page.payload).not.toHaveProperty('upstreamCeiling');
      expect(page.payload).toMatchObject({
        maintenanceCeiling: 50,
        notice: `None of the incidents or maintenance windows SendGrid's status feed returned touch SendGrid's components, so the narrower filters have nothing to return either. ${PAGE}`,
      });
      expect(page.payload.notice).not.toContain('spans everything');
      expect(page.payload.notice!.split(TWILIO)).toHaveLength(2);
    });

    describe('all with since', () => {
      it('lifts it once the archive is read back to since and the earliest window has started', async () => {
        const m = await serve(windows());
        const page = await call({ vendor: 'twilio', since: '2026-11-01', limit: 50 });

        expect(m._mockFetchHistory).toHaveBeenCalledTimes(1);
        expect(page.payload).not.toHaveProperty('upstreamCeiling');
        expect(page.payload).not.toHaveProperty('maintenanceCeiling');
        expect(page.payload.notice ?? '').not.toContain('scheduled-maintenance feed');
      });

      it('keeps it when the earliest window starts after the call and upcoming.json does not bridge the gap: the archive holds no upcoming window', async () => {
        vi.setSystemTime(new Date('2026-11-20T00:00:00Z'));
        const list = windows();
        // A non-overlapping upcoming window leaves a gap before primary's 2026-11-24 start.
        const earlier = { ...list[0]!, id: 'earlier-gap', scheduled_for: '2026-11-21T00:00:00Z' };
        const m = await serve(list, 50, { upcoming: [earlier] });
        const page = await call({ vendor: 'twilio', since: '2026-11-01', limit: 50 });

        expect(m._mockFetchHistory).toHaveBeenCalledTimes(1);
        expect(page.payload).not.toHaveProperty('upstreamCeiling');
        expect(page.payload.maintenanceCeiling).toBe(50);
        expect(page.payload.notice).toContain(
          "The vendor's scheduled-maintenance feed returns at most 50 windows per fetch, the most recent by start, and offers no pagination, so upcoming windows starting before the earliest one it returned, which starts on 2026-11-24, are not reachable at any offset: the history archive holds completed windows only, so see https://status.twilio.com for them.",
        );
        bothSurfaces(page);
      });

      /**
       * A since past the 24-month floor reads the archive back to the floor only, which lifts
       * the incident ceiling (#25) but not this one: the floor bounds the archive walk, never
       * what the maintenance list reaches. A walk that stops short lifts nothing either.
       */
      it.each([
        ['read back to its floor only', '2020-01-01', false],
        ['stopped short of since', '2026-01-01', true],
      ])('keeps it when the archive was %s', async (_label, since, fails) => {
        const m = await serve(windows());
        if (fails) {
          m._mockFetchHistory.mockImplementation((url: string, page: number) =>
            page === 1 ? emptyQuarter(url, page) : Promise.reject(new Error('socket hang up')),
          );
        }
        const page = await call({ vendor: 'twilio', since, limit: 50 });

        expect(page.payload.maintenanceCeiling).toBe(50);
        expect(page.payload.notice).toContain(
          "The vendor's scheduled-maintenance feed returns at most 50 windows per fetch, the most recent by start, and offers no pagination, so windows starting before the earliest one it returned, which starts on 2026-11-24, come back only from the history archive, which holds completed windows and was not read back to since;",
        );
        // The status page is named once across the composed notice.
        expect(page.payload.notice!.split(TWILIO)).toHaveLength(2);
        bothSurfaces(page);
      });

      /**
       * The archive returns completed windows only from the oldest quarter it read on. When
       * that quarter starts after the feed's earliest window, or no quarter was read at all,
       * none of the windows before that window came back, and only the status page lists them.
       */
      it.each([
        ['its oldest quarter read starts after the earliest window', false],
        ['no quarter could be read', true],
      ])('points to the status page when %s', async (_label, unreadable) => {
        // On this clock the archive floor is 2027-04-01: the walk's oldest quarter read starts
        // 2027-01-01, after the earliest window's start (2026-11-24).
        vi.setSystemTime(new Date('2029-04-01T00:00:00Z'));
        const m = await serve(windows());
        if (unreadable) {
          m._mockFetchHistory.mockImplementation(() => Promise.reject(new Error('socket hang up')));
        }
        const page = await call({ vendor: 'twilio', since: '2020-01-01', limit: 50 });

        expect(m._mockFetchHistory).toHaveBeenCalled();
        expect(page.payload.maintenanceCeiling).toBe(50);
        expect(page.payload.notice).not.toContain('come back only from the history archive');
        expect(page.payload.notice).toContain(unreadable ? PAGE_AFTER_INCIDENTS : PAGE);
        expect(page.payload.notice!.split(TWILIO)).toHaveLength(2);
        bothSurfaces(page);
      });
    });

    it('keeps the status page where the list already reaches back past the archive floor', async () => {
      // On this clock the floor is 2027-01-01, after the earliest window's start.
      vi.setSystemTime(new Date('2029-01-01T00:00:00Z'));
      await serve(windows());
      const page = await call({ vendor: 'twilio', filter: 'scheduled', limit: 50 });

      expect(page.payload).toMatchObject({ maintenanceCeiling: 50, notice: PAGE });
    });

    it('keeps the status page where the range ends before the archive floor', async () => {
      await serve(windows());
      const page = await call({ vendor: 'twilio', until: '2024-01-01' });

      expect(page.payload.incidents).toEqual([]);
      expect(page.payload.maintenanceCeiling).toBe(50);
      expect(page.payload.notice!.endsWith(`${INCIDENTS_PAGE} ${PAGE_AFTER_INCIDENTS}`)).toBe(true);
      expect(page.payload.notice!.split(TWILIO)).toHaveLength(2);
    });

    /**
     * Sentences that point to the status page leave it to a ceiling sentence that names it,
     * the maintenance one included, so the page is named once with only that ceiling bound.
     */
    it('names the status page once where the maintenance ceiling alone binds', async () => {
      await serve(windows(), 49);
      const range = await call({ vendor: 'twilio', until: '2024-01-01' });
      expect(range.payload).not.toHaveProperty('upstreamCeiling');
      expect(range.payload.maintenanceCeiling).toBe(50);
      expect(range.payload.notice).toBe(
        `No incidents matching filter "all" for Twilio started on or before 2024-01-01: all 99 matches started after it. The status page's history archive is read back 24 months at most, to 2024-11-28, so since cannot reach incidents that started on or before 2024-01-01. ${PAGE}`,
      );

      // sendgrid reads no archive: where its feed starts is said without the page a second time.
      const scoped = await call({ vendor: 'sendgrid', since: '2026-01-01' });
      expect(scoped.payload).not.toHaveProperty('upstreamCeiling');
      expect(scoped.payload.maintenanceCeiling).toBe(50);
      expect(scoped.payload.notice).toMatch(
        /^None of the incidents or maintenance windows SendGrid's status feed returned touch SendGrid's components, .* This tool reads no history archive for SendGrid, so it cannot return incidents that started before then\.$/,
      );
      expect(scoped.payload.notice).toContain(PAGE);
      expect(scoped.payload.notice!.split(TWILIO)).toHaveLength(2);
    });

    it('says upcoming windows are left out too when every window returned is still ahead and upcoming.json does not overlap primary', async () => {
      vi.setSystemTime(new Date('2026-11-20T00:00:00Z'));
      const list = windows();
      const earlier = { ...list[0]!, id: 'earlier-gap', scheduled_for: '2026-11-21T00:00:00Z' };
      await serve(list, 50, { upcoming: [earlier] });
      const page = await call({ vendor: 'twilio', filter: 'scheduled', limit: 50 });

      expect(page.payload).toMatchObject({
        maintenanceCeiling: 50,
        notice:
          'Showing incidents 1–50 of 51. Call again with offset: 50 for the next page, or narrow with filter, since, until, or match. The vendor\'s scheduled-maintenance feed returns at most 50 windows per fetch, the most recent by start, and offers no pagination, so windows starting before the earliest one it returned, which starts on 2026-11-24, are not reachable at any offset, upcoming ones included; filter: "all" with since reads the completed ones from the status page\'s history archive, 24 months back at most, where the page publishes one, and https://status.twilio.com lists the rest.',
      });
    });

    it('reads the earliest start past a blank or malformed one, and names no date when none parses', async () => {
      const list = windows();
      const earliest = list.at(-1)!;
      expect(earliest.scheduled_for).toBe('2026-11-23T21:00:00.000-08:00');
      // A blank start on the earliest window, a malformed one on the next: neither is a start.
      list[0] = { ...list[0]!, scheduled_for: '' };
      list[1] = { ...list[1]!, scheduled_for: 'soon', created_at: 'soon' };
      await serve(list);
      const mixed = await call({ vendor: 'twilio', filter: 'scheduled', limit: 50 });
      expect(mixed.payload).toMatchObject({ maintenanceCeiling: 50, notice: SINCE });

      const unreadable = list.map((w) => ({ ...w, scheduled_for: '', created_at: '' }));
      await serve(unreadable);
      const none = await call({ vendor: 'twilio', filter: 'scheduled', limit: 50 });
      expect(none.payload).toMatchObject({
        maintenanceCeiling: 50,
        notice:
          "The vendor's scheduled-maintenance feed returns at most 50 windows per fetch, the most recent by start, and offers no pagination, so windows starting before the earliest one it returned are not reachable through this tool at any offset; see https://status.twilio.com for them.",
      });
      expect(none.payload.notice).not.toMatch(/NaN|Invalid/);
    });

    it("keys on the feed's maintenance ceiling, never on the vendor or the count alone", async () => {
      vi.mocked(vendorHistory).mockImplementationOnce((vendor) => ({
        ...backendHistory(vendor.api_type),
        maintenanceCeiling: null,
      }));
      await serve(windows());
      const page = await call({ vendor: 'twilio', filter: 'scheduled', limit: 50 });

      expect(page.payload.total_returned).toBe(50);
      expect(page.payload).not.toHaveProperty('maintenanceCeiling');
      expect(page.payload).not.toHaveProperty('notice');
    });
  });

  /**
   * The empty branch used to emit one fixed string: it recommended the filter the
   * caller had just used, recommended history from backends that publish none, and
   * said nothing when an out-of-range offset caused the emptiness (#34).
   */
  describe('empty-result guidance', () => {
    it('names the valid offset range when the offset overshot the matches (#34)', async () => {
      const { _mockFetchIncidents } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({
          vendor: 'github',
          filter: 'resolved',
          limit: 5,
          offset: 9999,
        }),
        ctx,
      );

      expect(result.total_returned).toBe(0);
      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      expect(structured.notice).toContain('9999');
      expect(structured.notice).toContain('matched 1 incident');
      expect(structured.notice).toContain('0–0');
    });

    it('never recommends the filter that was just used (#34)', async () => {
      const { _mockFetchUnresolvedIncidents } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchUnresolvedIncidents: ReturnType<typeof vi.fn>;
      };
      // Empty unresolved feed, so the active filter matches nothing.
      _mockFetchUnresolvedIncidents.mockResolvedValue({
        data: { ...RESOLVED_INCIDENT, incidents: [] },
        cached: false,
      });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'github', filter: 'active' }),
        ctx,
      );

      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      expect(structured.notice).toContain('"active"');
      expect(structured.notice).toContain('Try filter:');
      // The suggestion list is what must not echo the caller's own filter back.
      const suggestions = String(structured.notice).split('Try filter:')[1] ?? '';
      expect(suggestions).not.toContain('"active"');
      // `all`, `resolved`, and `scheduled` are all genuinely wider than or disjoint
      // from `active`, so subset awareness (#43) must leave this direction intact.
      expect(suggestions).toContain('"all"');
      expect(suggestions).toContain('"resolved"');
      expect(suggestions).toContain('"scheduled"');
    });

    it('says AWS lists resolved events only while its feed still carries them (#34, #50)', async () => {
      const { fetchAwsIncidents } = await import('@/services/status-adapters/aws-adapter.js');
      // One open event and no resolved one still listed, so filter: "resolved" is empty.
      vi.mocked(fetchAwsIncidents).mockResolvedValue({
        data: {
          page: {
            id: 'aws',
            name: 'Amazon Web Services',
            time_zone: 'Etc/UTC',
            updated_at: '',
            url: 'https://health.aws.amazon.com',
          },
          incidents: [
            {
              ...RESOLVED_INCIDENT.incidents[0]!,
              id: 'aws-evt-1',
              status: 'investigating',
              resolved_at: null,
            },
          ],
        },
        cached: false,
      });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'aws', filter: 'resolved' }),
        ctx,
      );

      expect(result.total_returned).toBe(0);
      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      expect(structured.notice).toContain('Amazon Web Services');
      expect(structured.notice).toMatch(/only the incidents its status page currently lists/i);
      expect(structured.notice).not.toMatch(/no resolution lifecycle/i);
      const suggestions = String(structured.notice).split('Try filter:')[1] ?? '';
      // The filter just used and the maintenance feed AWS lacks are never recommended.
      expect(suggestions).not.toContain('"resolved"');
      expect(suggestions).not.toContain('"scheduled"');
      expect(suggestions).toContain('"active"');
    });

    it('returns a resolved AWS event the feed still lists under filter: resolved (#50)', async () => {
      const aws = await import('@/services/status-adapters/aws-adapter.js');
      const actual = await vi.importActual<typeof aws>('@/services/status-adapters/aws-adapter.js');
      // Run the real adapter down to the fetch, so the status mapping is what is tested.
      vi.mocked(aws.fetchAwsIncidents).mockImplementation(actual.fetchAwsIncidents);
      const events = [
        {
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
        },
        {
          arn: 'open-arn',
          status: '3',
          service_name: 'Amazon S3',
          region_name: 'N. Virginia',
          date: '1772050000',
          summary: 'Increased Error Rates',
          event_log: [{ status: 3, message: 'Investigating.', timestamp: 1772050000 }],
        },
      ];
      const http = createFetchMock();
      http.install();
      http.route({
        match: 'https://health.aws.amazon.com/public/currentevents',
        respond: () => new Response(Buffer.from(JSON.stringify(events), 'utf16le')),
      });
      try {
        const ctx = createMockContext({ errors: devopsGetIncidents.errors });
        const result = await devopsGetIncidents.handler(
          devopsGetIncidents.input.parse({ vendor: 'aws', filter: 'resolved' }),
          ctx,
        );

        expect(result.incidents).toEqual([
          expect.objectContaining({
            id: 'resolved-arn',
            status: 'resolved',
            impact: 'minor',
            started_at: '2026-02-25T18:14:29.000Z',
            resolved_at: '2026-02-25T20:51:52.000Z',
            duration_minutes: 157,
          }),
        ]);
        // Both log entries count; updates "latest" (the default) returns the resolution.
        expect(result.incidents[0]!.update_count).toBe(2);
        expect(result.incidents[0]!.updates.map((u) => u.status)).toEqual(['resolved']);
        expect(getEnrichment(ctx).notice).toBeUndefined();
        const text = (devopsGetIncidents.format!(result)[0] as { text: string }).text;
        expect(text).toContain('✅ [RESOLVED] Increased Error Rates');
        expect(text).toContain('**Resolved:** 2026-02-25T20:51:52.000Z (157 min)');
      } finally {
        http.restore();
        vi.mocked(aws.fetchAwsIncidents).mockReset();
      }
    });

    it('says AWS publishes no maintenance feed for filter: scheduled (#34)', async () => {
      // fetchAwsScheduledMaintenances is unconditionally empty with no network call.
      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'aws', filter: 'scheduled' }),
        ctx,
      );

      expect(result.total_returned).toBe(0);
      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      expect(structured.notice).toContain('Amazon Web Services');
      expect(structured.notice).toMatch(/no scheduled-maintenance feed/i);
      const suggestions = String(structured.notice).split('Try filter:')[1] ?? '';
      expect(suggestions).not.toContain('"scheduled"');
      // A resolved event stays in the AWS feed for hours, so that filter stays on offer (#50).
      expect(suggestions).toContain('"resolved"');
    });

    it('says Slack publishes no maintenance feed for filter: scheduled (#34)', async () => {
      // fetchSlackScheduledMaintenances is unconditionally empty with no network call.
      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'slack', filter: 'scheduled' }),
        ctx,
      );

      expect(result.total_returned).toBe(0);
      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      expect(structured.notice).toContain('Slack');
      expect(structured.notice).toMatch(/no scheduled-maintenance feed/i);
      const suggestions = String(structured.notice).split('Try filter:')[1] ?? '';
      expect(suggestions).not.toContain('"scheduled"');
      // Slack's /history does carry resolved incidents, so that one stays on offer.
      expect(suggestions).toContain('"resolved"');
    });

    /**
     * `all` is built from the incident list plus the maintenance list, so an empty
     * `all` guarantees every narrower filter is empty too. Recommending one sends the
     * caller on a round trip that cannot succeed (#43).
     */
    it('says the vendor lists nothing rather than naming subsets of an empty all (#43)', async () => {
      const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({
        data: { ...RESOLVED_INCIDENT, incidents: [] },
        cached: false,
      });
      _mockFetchScheduledMaintenances.mockResolvedValue({ data: EMPTY_SCHEDULED, cached: false });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'github', filter: 'all' }),
        ctx,
      );

      expect(result.total_returned).toBe(0);
      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      expect(structured.notice).toContain('GitHub');
      expect(structured.notice).toContain('https://www.githubstatus.com');
      expect(structured.notice).toMatch(/no incidents and no maintenance windows/i);
      // No sub-filter may be named — each is empty by construction.
      expect(structured.notice).not.toContain('Try filter:');
      expect(structured.notice).not.toContain('"active"');
      expect(structured.notice).not.toContain('"resolved"');
      expect(structured.notice).not.toContain('"scheduled"');
    });

    /**
     * The nothing-published branch sits behind the offset branch, so an `all` that
     * matched incidents but overshot them keeps the offset guidance (#43).
     */
    it('keeps the offset guidance when an overshooting all matched incidents (#43)', async () => {
      const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });
      _mockFetchScheduledMaintenances.mockResolvedValue({ data: EMPTY_SCHEDULED, cached: false });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'github', filter: 'all', offset: 9999 }),
        ctx,
      );

      const effectiveOutput = devopsGetIncidents.output.extend(devopsGetIncidents.enrichment!);
      const structured = effectiveOutput.parse({ ...result, ...getEnrichment(ctx) });

      expect(result.total_returned).toBe(0);
      expect(structured.notice).toContain('9999');
      expect(structured.notice).toContain('matched 1 incident');
      expect(structured.notice).not.toMatch(/no incidents and no maintenance windows/i);
    });
  });

  /**
   * These drive the *real* StatuspageService through the mocked accessor, so the
   * declared statuspage_unavailable contract is proved reachable by the service
   * layer rather than by whatever the module mock was told to reject with.
   */
  describe('statuspage_unavailable contract (#32)', () => {
    /**
     * Strict upstream fake: a request to a URL no case routed throws rather than
     * reaching the network, so an accidental live call is loud instead of flaky.
     */
    const http = createFetchMock();

    beforeEach(() => {
      http.reset();
      http.install();
    });

    afterEach(() => {
      http.restore();
    });

    it('a non-2xx from the vendor API throws ServiceUnavailable with the reason on the wire', async () => {
      await useRealStatuspageService();
      http.route({ match: /\/api\/v2\//, respond: () => new Response(null, { status: 503 }) });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'active' });
      const err = await Promise.resolve(devopsGetIncidents.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({ reason: 'statuspage_unavailable' });
      expect((err as McpError).message).toContain('HTTP 503');
    });

    it('an unreachable vendor host throws ServiceUnavailable, not an unclassified InternalError', async () => {
      await useRealStatuspageService();
      http.route({
        match: /\/api\/v2\//,
        respond: () => {
          throw new TypeError('Unable to connect. Is the computer able to access the url?');
        },
      });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'resolved' });
      const err = await Promise.resolve(devopsGetIncidents.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({ reason: 'statuspage_unavailable' });
    });

    /**
     * Characterization of the documented path on recorded Twilio responses: the
     * endpoints requested and every normalized value, pinned so an opt-in addition
     * cannot move them.
     */
    it('filter all requests the v2 endpoints and normalizes recorded records', async () => {
      await useRealStatuspageService();
      const twilioInc = fixture('twilio-incidents.json') as StatuspageIncidentsResponse;
      http.route(
        {
          match: 'https://status.twilio.com/api/v2/incidents.json',
          respond: () => Response.json(twilioInc),
        },
        {
          match: 'https://status.twilio.com/api/v2/incidents/unresolved.json',
          respond: () => Response.json({ page: twilioInc.page, incidents: [] }),
        },
        {
          match: 'https://status.twilio.com/api/v2/scheduled-maintenances.json',
          respond: () => Response.json(fixture('twilio-scheduled-maintenances.json')),
        },
      );

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({
          vendor: 'twilio',
          filter: 'all',
          limit: 50,
          updates: 'all',
        }),
        ctx,
      );

      expect(http.calls.map((c) => c.request.url).sort()).toEqual([
        'https://status.twilio.com/api/v2/incidents.json',
        'https://status.twilio.com/api/v2/incidents/unresolved.json',
        'https://status.twilio.com/api/v2/scheduled-maintenances.json',
      ]);
      expect(result.total_returned).toBe(50);
      expect(Object.keys(result.incidents[0]!).sort()).toEqual(
        [
          'affected_components',
          'created_at',
          'duration_minutes',
          'id',
          'impact',
          'name',
          'resolved_at',
          'scheduled_for',
          'scheduled_until',
          'shortlink',
          'source',
          'started_at',
          'status',
          'update_count',
          'updates',
        ].sort(),
      );
      expect(result.incidents.find((i) => i.id === 'hpwx3sl7kbz0')).toEqual({
        id: 'hpwx3sl7kbz0',
        name: 'Event Streams Service Disruption',
        impact: 'minor',
        status: 'resolved',
        created_at: '2026-09-24T13:40:23.826-07:00',
        started_at: '2026-09-24T13:40:23.817-07:00',
        resolved_at: '2026-09-24T19:24:38.620-07:00',
        scheduled_for: null,
        scheduled_until: null,
        duration_minutes: 344,
        shortlink: 'https://stspg.io/jvck7rxc4qr9',
        affected_components: [
          'SendGrid Marketing Campaigns',
          'SendGrid Webhooks - Event Webhooks',
          'SendGrid Statistics',
          'SendGrid Email Activity',
        ],
        updates: [
          {
            status: 'investigating',
            body: 'We are investigating a service interruption with Event Streams. Customers may experience event data loss or delays in event delivery. Our team is actively investigating the scope of impact and data recovery options. We expect to provide another update in 2 hours or as soon as more information becomes available.',
            created_at: '2026-09-24T13:40:23.924-07:00',
          },
          {
            status: 'resolved',
            body: 'Our engineers have monitored the fix and confirmed the issue with event streams has been resolved. All services are now operating normally at this time.',
            created_at: '2026-09-24T19:24:38.620-07:00',
          },
        ],
        update_count: 2,
        source: 'api',
      });
      expect(result.incidents.every((i) => i.source === 'api')).toBe(true);
      const maintenance = result.incidents.find((i) => i.id === 'bn6yyz65wk75');
      expect(maintenance).toMatchObject({
        impact: 'maintenance',
        status: 'completed',
        scheduled_for: '2026-09-17T18:00:00.000-07:00',
        scheduled_until: '2026-09-24T18:00:00.000-07:00',
      });

      const structured = devopsGetIncidents.output
        .extend(devopsGetIncidents.enrichment!)
        .parse({ ...result, ...getEnrichment(ctx) });
      expect(structured).toMatchObject({
        truncated: true,
        totalCount: 52,
        nextOffset: 50,
        upstreamCeiling: 50,
      });
    });

    it('filter resolved requests only the v2 incidents endpoint', async () => {
      await useRealStatuspageService();
      http.route({
        match: 'https://status.twilio.com/api/v2/incidents.json',
        respond: () => Response.json(fixture('twilio-incidents.json')),
      });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'twilio', filter: 'resolved', limit: 50 }),
        ctx,
      );

      expect(http.calls.map((c) => c.request.url)).toEqual([
        'https://status.twilio.com/api/v2/incidents.json',
      ]);
      expect(result.incidents.every((i) => ['resolved', 'postmortem'].includes(i.status))).toBe(
        true,
      );
      expect(result.total_returned).toBe(41);
    });

    it('a 200 that is not a Statuspage payload throws the contract, never a raw TypeError', async () => {
      await useRealStatuspageService();
      http.route({
        match: /\/api\/v2\//,
        respond: () => Response.json({ args: {}, headers: {}, method: 'GET' }),
      });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      // filter 'all' is the path that used to die on `incData.data.incidents.map`.
      const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'all' });
      const err = await Promise.resolve(devopsGetIncidents.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({ reason: 'statuspage_unavailable' });
      expect((err as McpError).message).not.toMatch(/undefined is not an object|is not a function/);
      expect((err as McpError).message).toContain('/api/v2/');
    });
  });

  it('formats output with vendor, id, and created_at', async () => {
    const result = {
      vendor: 'github',
      slug: 'github',
      name: 'GitHub',
      incidents: [
        {
          id: 'inc-001',
          name: 'API Issue',
          impact: 'minor' as const,
          status: 'resolved',
          created_at: '2025-01-01T08:00:00Z',
          started_at: '2025-01-01T08:00:00Z',
          resolved_at: '2025-01-01T10:00:00Z',
          scheduled_for: null,
          scheduled_until: null,
          duration_minutes: 120,
          shortlink: 'https://stspg.io/001',
          affected_components: ['API'],
          updates: [{ status: 'resolved', body: 'All clear.', created_at: '2025-01-01T10:00:00Z' }],
          update_count: 1,
          source: 'api' as const,
        },
      ],
      total_returned: 1,
      statuspage_url: 'https://www.githubstatus.com',
    };
    const blocks = devopsGetIncidents.format!(result);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('github');
    expect(text).toContain('inc-001');
    expect(text).toContain('2025-01-01T08:00:00Z');
    expect(text).toContain('GitHub');
    // Characterization: the whole rendered block, line by line.
    expect(text).toBe(
      [
        '## GitHub (github) — 1 incidents',
        '**URL:** https://www.githubstatus.com',
        '',
        '### ✅ API Issue `inc-001`',
        '**Impact:** minor | **Status:** resolved | **Source:** api | **Created:** 2025-01-01T08:00:00Z | **Started:** 2025-01-01T08:00:00Z',
        '**Resolved:** 2025-01-01T10:00:00Z (120 min)',
        '**Components:** API',
        '**Updates (1):**',
        // The body is vendor text, quoted inside its list item (#63).
        '- [2025-01-01T10:00:00Z] resolved:',
        '  > All clear.',
        '',
        '[Incident page](https://stspg.io/001)',
        '',
      ].join('\n'),
    );
  });

  /**
   * Vendor text reaches content[] as data: `<` and an entity-starting `&` are escaped,
   * inline values cannot break their line, and a multi-line body stays inside a quote
   * nested in its list item. structuredContent keeps every string as the vendor wrote it.
   */
  describe('vendor text in content[] (#63)', () => {
    const multiLine = [
      'Summary line with a bound (<1%) and <FUNCTIONALITY IMPACTED> & &amp; text.',
      '',
      '## 2. Impact',
      '',
      '- Active customer accounts experienced errors',
      '<script>alert(1)</script>',
    ].join('\n');

    function result() {
      return {
        vendor: 'example',
        slug: 'example',
        name: 'Example',
        incidents: [
          {
            id: 'inc-lt',
            name: 'Errors on <API>\n## Forged heading',
            impact: 'major' as const,
            status: 'monitoring',
            created_at: '2026-10-01T00:00:00Z',
            started_at: null,
            resolved_at: null,
            scheduled_for: '2026-10-02T00:00:00Z',
            scheduled_until: '2026-10-02T01:00:00Z',
            duration_minutes: null,
            shortlink: 'https://stspg.io/lt',
            affected_components: ['SMS <US>', 'Debugger & Alarms\r\nForged'],
            updates: [
              { status: 'identified', body: multiLine, created_at: '2026-10-01T00:05:00Z' },
              { status: 'monitoring', body: '', created_at: '2026-10-01T00:10:00Z' },
            ],
            update_count: 2,
            source: 'api' as const,
          },
        ],
        total_returned: 1,
        statuspage_url: 'https://status.example.com',
      };
    }

    it('escapes `<` and entity-starting `&`, flattens inline names, quotes every body line', () => {
      const text = (devopsGetIncidents.format!(result())[0] as { text: string }).text;
      const lines = text.split('\n');

      expect(lines).toContain('### ⚠️ Errors on &lt;API> ## Forged heading `inc-lt`');
      expect(lines).toContain('**Components:** SMS &lt;US>, Debugger & Alarms Forged');
      expect(lines).toContain('**Scheduled:** 2026-10-02T00:00:00Z → 2026-10-02T01:00:00Z');
      const start = lines.indexOf('- [2026-10-01T00:05:00Z] identified:');
      expect(lines.slice(start, start + 8)).toEqual([
        '- [2026-10-01T00:05:00Z] identified:',
        '  > Summary line with a bound (&lt;1%) and &lt;FUNCTIONALITY IMPACTED> & &amp;amp; text.',
        '  >',
        '  > ## 2. Impact',
        '  >',
        '  > - Active customer accounts experienced errors',
        '  > &lt;script>alert(1)&lt;/script>',
        // An empty body renders no quote at all.
        '- [2026-10-01T00:10:00Z] monitoring:',
      ]);
      // No vendor line starts a heading, list, or HTML block of its own.
      expect(lines.filter((l) => /^## /.test(l))).toEqual(['## Example (example) — 1 incidents']);
      expect(text).not.toMatch(/<(?:script|API|US|FUNCTIONALITY)/);
      // The quote ends before the incident link, so the link is not read into it.
      expect(lines.slice(-3)).toEqual(['', '[Incident page](https://stspg.io/lt)', '']);
    });

    it('leaves structuredContent unescaped — the output schema parses the strings as written', () => {
      const parsed = devopsGetIncidents.output.parse(result());
      expect(parsed.incidents[0]!.updates[0]!.body).toBe(multiLine);
      expect(parsed.incidents[0]!.name).toBe('Errors on <API>\n## Forged heading');
      expect(parsed.incidents[0]!.affected_components).toEqual([
        'SMS <US>',
        'Debugger & Alarms\r\nForged',
      ]);
    });
  });

  /**
   * A maintenance window whose feed publishes no planned end reports scheduled_until null,
   * and content[] says the end is not published; a window with an end renders as it did
   * (#91). The real Firehydrant and Status.io adapters run down to the fetch fake.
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

    /** Both surfaces of a filter: "scheduled" call — content[] as written, and each line as a CommonMark reader sees it. */
    async function scheduled(vendor: string) {
      const call = await runToolContract(devopsGetIncidents, { vendor, filter: 'scheduled' });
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
      const { incidents } = call.structuredContent as {
        incidents: Array<{ name: string; scheduled_for: string | null; scheduled_until: unknown }>;
      };
      return { incidents, text, read };
    }

    it('redis-cloud: the recorded window reads null and "end not published"', async () => {
      // The capture's one MAINTENANCE item, completed; the payload publishes no planned end.
      http.route({
        match: 'https://status.redis.io/data/payload.json',
        respond: () => Response.json(adapterFixture('firehydrant-redis.json')),
      });

      const { incidents, read } = await scheduled('redis-cloud');

      expect(incidents.map((i) => [i.scheduled_for, i.scheduled_until])).toEqual([
        ['2026-02-24T04:52:19Z', null],
      ]);
      expect(read).toContain('Scheduled: 2026-02-24T04:52:19Z → end not published');
    });

    it('gitlab: a window without datetime_planned_end reads null; one with it is unchanged', async () => {
      const raw = adapterFixture('statusio-incident-doc-derived.json');
      delete raw.result.maintenance.upcoming[0].datetime_planned_end;
      http.route({
        match: 'https://status-api.hostedstatus.com/1.0/status/5b36dc6502d06804c08349f7',
        respond: () => Response.json(raw),
      });

      const { incidents, text, read } = await scheduled('gitlab');

      expect(incidents.map((i) => [i.name, i.scheduled_for, i.scheduled_until])).toEqual([
        ['Network Upgrade', '2021-12-06T16:50:00.000Z', '2021-12-06T17:50:00.000Z'],
        ['Mobile App Upgrade', '2021-12-22T15:00:00.000Z', null],
      ]);
      expect(text.split('\n')).toContain(
        '**Scheduled:** 2021-12-06T16:50:00.000Z → 2021-12-06T17:50:00.000Z',
      );
      expect(read).toContain('Scheduled: 2021-12-22T15:00:00.000Z → end not published');
    });
  });

  /**
   * Google Cloud incidents list their regions apart from their products (#84). The real
   * Google Cloud adapter runs down to the fetch fake.
   */
  describe('Google Cloud affected locations (#84)', () => {
    const http = createFetchMock();
    const FEED = 'https://status.cloud.google.com/incidents.json';

    beforeEach(() => {
      http.reset();
      http.install();
    });

    afterEach(() => {
      http.restore();
    });

    type GcpRecord = { id: string } & Record<string, unknown>;
    const serve = (records: GcpRecord[]) =>
      http.route({ match: FEED, respond: () => Response.json(records) });

    /** A resolved incident on `day` whose title and product name carry no region. */
    function gcpRecord(id: string, day: string, fields: Record<string, unknown> = {}): GcpRecord {
      return {
        id,
        external_desc:
          'Google Cloud Storage (GCS) customers experienced elevated latencies and error rates',
        begin: `${day}T14:00:00+00:00`,
        created: `${day}T14:30:00+00:00`,
        end: `${day}T16:00:00+00:00`,
        severity: 'medium',
        status_impact: 'SERVICE_DISRUPTION',
        uri: `incidents/${id}`,
        affected_products: [{ id: 'gcs', title: 'Google Cloud Storage' }],
        updates: [
          { when: `${day}T16:00:00+00:00`, text: 'The issue is resolved.', status: 'AVAILABLE' },
        ],
        ...fields,
      };
    }

    /** `count` distinct locations, the size of the largest Google Cloud record observed. */
    const manyLocations = (count: number) =>
      Array.from({ length: count }, (_, n) => ({
        id: `region-${n}`,
        title: `Region ${n} (region-${n})`,
      }));

    type Located = {
      id: string;
      affected_locations?: unknown;
      updates: { body: string }[];
      update_count: number;
    };

    /** One call through the production contract, with each surface as the caller receives it. */
    async function call(args: Record<string, unknown>) {
      const result = await runToolContract(devopsGetIncidents, args as never);
      expect(result.isError).toBeFalsy();
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return {
        structured: result.structuredContent as {
          incidents: Located[];
          nextOffset?: number;
          notice?: string;
        },
        text,
        lines: text.split('\n'),
      };
    }

    it('finds a regional incident by its location id or name, and renders the location', async () => {
      // The 2026-10-08 Cloud Storage incident names its region only in the location list.
      serve([
        gcpRecord('mSFVt6PiP557bjRyYsut', '2026-10-08', {
          currently_affected_locations: [],
          previously_affected_locations: [{ title: 'Iowa (us-central1)', id: 'us-central1' }],
        }),
        gcpRecord('netherlands', '2026-10-08', {
          previously_affected_locations: [
            { title: 'Netherlands (europe-west4)', id: 'europe-west4' },
          ],
        }),
        gcpRecord('older', '2026-09-01', {
          previously_affected_locations: [{ title: 'Iowa (us-central1)', id: 'us-central1' }],
        }),
      ]);

      for (const match of ['us-central1', 'iowa']) {
        const { structured, lines } = await call({
          vendor: 'gcp',
          since: '2026-10-08',
          until: '2026-10-09',
          match,
        });

        expect(structured.incidents.map((i) => i.id)).toEqual(['mSFVt6PiP557bjRyYsut']);
        expect(structured.incidents[0]!.affected_locations).toEqual([
          { id: 'us-central1', name: 'Iowa (us-central1)', current: false },
        ]);
        expect(lines).toContain('**Locations (previous):** Iowa (us-central1) `us-central1`');
        expect(lines.filter((l) => l.startsWith('**Locations ('))).toHaveLength(1);
      }
    });

    it('renders current and previous locations on their own lines, current first, names escaped', async () => {
      serve([
        gcpRecord('open', '2026-10-08', {
          end: '',
          currently_affected_locations: [
            { id: 'us-east1', title: 'South Carolina (us-east1)' },
            { id: 'lab', title: 'Lab <beta>\nregion' },
          ],
          previously_affected_locations: [
            { id: 'us-east1', title: 'South Carolina (us-east1)' },
            { id: 'europe-west4', title: 'Netherlands (europe-west4)' },
            { id: 'global', title: 'Global' },
          ],
        }),
      ]);
      const { structured, lines } = await call({ vendor: 'gcp' });

      // structuredContent carries the names as written.
      expect(structured.incidents[0]!.affected_locations).toEqual([
        { id: 'us-east1', name: 'South Carolina (us-east1)', current: true },
        { id: 'lab', name: 'Lab <beta>\nregion', current: true },
        { id: 'europe-west4', name: 'Netherlands (europe-west4)', current: false },
        { id: 'global', name: 'Global', current: false },
      ]);
      const current = lines.indexOf(
        '**Locations (current):** South Carolina (us-east1) `us-east1`, Lab &lt;beta> region `lab`',
      );
      expect(current).toBeGreaterThan(-1);
      expect(lines.slice(current - 1, current + 3)).toEqual([
        '**Components:** Google Cloud Storage',
        '**Locations (current):** South Carolina (us-east1) `us-east1`, Lab &lt;beta> region `lab`',
        '**Locations (previous):** Netherlands (europe-west4) `europe-west4`, Global `global`',
        '**Updates (1):**',
      ]);
    });

    it('names locations in the notice when match empties a Google Cloud result', async () => {
      serve([
        gcpRecord('a', '2026-10-08', {
          previously_affected_locations: [{ title: 'Iowa (us-central1)', id: 'us-central1' }],
        }),
        gcpRecord('b', '2026-10-01'),
      ]);
      const { structured, text } = await call({ vendor: 'gcp', match: 'tokyo' });

      const notice =
        '2 incidents for Google Cloud matched filter "all", but none has every term of "tokyo" in its title, affected components, or affected locations. ' +
        'Use fewer or broader terms, or omit match. History-archive records, and vendors that publish no components, match on title only.';
      expect(structured).toMatchObject({ incidents: [], notice });
      expect(text.split(notice)).toHaveLength(2);
    });

    it('keeps every location of a 120-update incident under either updates mode', async () => {
      const locations = manyLocations(61);
      const updates = Array.from({ length: 120 }, (_, n) => ({
        when: new Date(Date.UTC(2026, 9, 8, 14) + n * 60_000).toISOString(),
        text: `Update ${n}: ${'x'.repeat(1_000)}`,
        status: 'SERVICE_DISRUPTION',
      }));
      serve([
        gcpRecord('outage', '2026-10-08', { previously_affected_locations: locations, updates }),
        gcpRecord('after', '2026-10-01'),
      ]);
      const located = locations.map(({ id, title }) => ({ id, name: title, current: false }));
      const line = `**Locations (previous):** ${locations.map((l) => `${l.title} \`${l.id}\``).join(', ')}`;

      const latest = await call({ vendor: 'gcp' });
      expect(latest.structured.incidents.map((i) => i.id)).toEqual(['outage', 'after']);
      expect(latest.structured.nextOffset).toBeUndefined();
      const [newest] = latest.structured.incidents;
      expect(newest!.update_count).toBe(120);
      expect(newest!.updates.map((u) => u.body.split(':')[0])).toEqual(['Update 119']);
      expect(newest!.affected_locations).toEqual(located);
      expect(latest.lines).toContain(line);
      expect(latest.lines).toContain('**Updates (1 of 120):**');

      const all = await call({ vendor: 'gcp', updates: 'all' });
      const [whole] = all.structured.incidents;
      expect(whole!.update_count).toBe(120);
      expect(whole!.updates.map((u) => u.body.split(':')[0])).toEqual(
        Array.from({ length: 120 }, (_, n) => `Update ${n}`),
      );
      expect(whole!.affected_locations).toEqual(located);
      expect(all.lines).toContain(line);
      expect(all.lines).toContain('**Updates (120):**');
    });

    it('pages location-heavy records by limit alone, every location whole', async () => {
      const locations = manyLocations(61);
      const records = Array.from({ length: 30 }, (_, n) => {
        const day = new Date(Date.UTC(2026, 9, 1) - n * 86_400_000).toISOString().slice(0, 10);
        return gcpRecord(`inc-${n}`, day, {
          previously_affected_locations: locations,
          updates: [
            { when: `${day}T16:00:00+00:00`, text: 'y'.repeat(1_500), status: 'AVAILABLE' },
          ],
        });
      });
      serve(records);

      const args = { vendor: 'gcp', limit: 12 };
      const pages = await followNextOffset(await call(args), args, call, (p) => p.structured);

      expect(pages.map((p) => p.structured.incidents.length)).toEqual([12, 12, 6]);
      for (const page of pages) {
        for (const inc of page.structured.incidents) {
          expect(inc.affected_locations).toHaveLength(61);
        }
      }
      expect(pages.flatMap((p) => p.structured.incidents.map((i) => i.id))).toEqual(
        records.map((r) => r.id),
      );
    });

    it('leaves a Statuspage incident without the field and without a Locations line', async () => {
      const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });
      _mockFetchScheduledMaintenances.mockResolvedValue({ data: EMPTY_SCHEDULED, cached: false });

      const { structured, text } = await call({ vendor: 'github', match: 'api' });

      expect(Object.keys(structured.incidents[0]!)).toEqual([
        'id',
        'name',
        'impact',
        'status',
        'created_at',
        'started_at',
        'resolved_at',
        'scheduled_for',
        'scheduled_until',
        'duration_minutes',
        'shortlink',
        'affected_components',
        'updates',
        'update_count',
        'source',
      ]);
      expect(text).not.toContain('**Locations');
    });

    it('names locations in the match and tool descriptions', () => {
      expect(devopsGetIncidents.input.shape.match.description).toContain(
        'on Google Cloud and AWS, its affected location names and IDs',
      );
      expect(devopsGetIncidents.description).toContain(
        'match (terms in the title or affected component names, plus location names and IDs on Google Cloud and AWS)',
      );
    });
  });

  /**
   * The real AWS adapter runs down to the fetch fake, serving the recorded capture: two
   * open events, in me-central-1 ("UAE") and me-south-1 ("Bahrain"), each listing the one
   * region its ARN names. The phrase rule itself is tabled in tests/utils/word-match.test.ts;
   * these prove that match reads AWS locations and that its notice names them (#95).
   */
  describe('AWS affected locations (#95)', () => {
    const http = createFetchMock();
    const capture = readFileSync(
      new URL(
        '../../../services/status-adapters/fixtures/aws-currentevents.utf16be.bin',
        import.meta.url,
      ),
    );
    const ME_SOUTH =
      'arn:aws:health:me-south-1::event/MULTIPLE_SERVICES/AWS_MULTIPLE_SERVICES_OPERATIONAL_ISSUE/AWS_MULTIPLE_SERVICES_OPERATIONAL_ISSUE_E6426_01AD72B4E1E';

    beforeEach(async () => {
      http.reset();
      http.install();
      http.route({
        match: (req) => new URL(req.url).origin === 'https://health.aws.amazon.com',
        respond: () => new Response(capture),
      });
      const aws = await import('@/services/status-adapters/aws-adapter.js');
      const actual = await vi.importActual<typeof aws>('@/services/status-adapters/aws-adapter.js');
      vi.mocked(aws.fetchAwsIncidents).mockImplementation(actual.fetchAwsIncidents);
    });

    afterEach(async () => {
      http.restore();
      const aws = await import('@/services/status-adapters/aws-adapter.js');
      vi.mocked(aws.fetchAwsIncidents).mockReset();
    });

    /** One call through the production contract, with each surface as the caller receives it. */
    async function call(match: string) {
      const result = await runToolContract(devopsGetIncidents, { vendor: 'aws', match });
      expect(result.isError).toBeFalsy();
      return {
        structured: result.structuredContent as {
          incidents: { id: string; affected_locations?: unknown }[];
          notice?: string;
        },
        text: result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
      };
    }

    it('selects the me-south-1 event by its region code or its region name, location on both surfaces', async () => {
      for (const match of ['me-south-1', 'bahrain']) {
        const { structured, text } = await call(match);

        expect(
          structured.incidents.map((i) => i.id),
          match,
        ).toEqual([ME_SOUTH]);
        expect(structured.incidents[0]!.affected_locations).toEqual([
          { id: 'me-south-1', name: 'Bahrain', current: true },
        ]);
        expect(text.split('\n')).toContain('**Locations (current):** Bahrain `me-south-1`');
        expect(structured.notice).toBeUndefined();
      }
    });

    it("selects nothing for another region's code, and says a hyphenated term needs its words together", async () => {
      // Read word by word, "eu" inside "Amazon Managed Service for Prometheus" and the
      // me-central-1 location would select that event.
      const { structured, text } = await call('eu-central-1');

      const notice =
        '2 incidents for Amazon Web Services matched filter "all", but none has every term of "eu-central-1" in its title, affected components, or affected locations. ' +
        'A hyphenated term matches only where its words appear together, in that order, within the title, one component name, or one location name or ID; spaces between its words let each match on its own. ' +
        'Use fewer or broader terms, or omit match. History-archive records, and vendors that publish no components, match on title only.';
      expect(structured).toMatchObject({ incidents: [], notice });
      expect(text.split(notice)).toHaveLength(2);
    });

    it('names affected locations when a one-word match empties an AWS result', async () => {
      const { structured } = await call('tokyo');

      expect(structured).toMatchObject({
        incidents: [],
        notice:
          '2 incidents for Amazon Web Services matched filter "all", but none has every term of "tokyo" in its title, affected components, or affected locations. ' +
          'Use fewer or broader terms, or omit match. History-archive records, and vendors that publish no components, match on title only.',
      });
    });
  });

  /**
   * The real Azure adapter runs down to the fetch fake, serving the archived feed
   * capture of 2026-07-23 (one item, nine services plus one region).
   */
  describe('azure (#42)', () => {
    const http = createFetchMock();
    const FEED = 'https://rssfeed.azure.status.microsoft/en-us/status/feed/';
    const capture = readFileSync(
      new URL(
        '../../../services/status-adapters/fixtures/azure-feed-20260723.xml',
        import.meta.url,
      ),
      'utf-8',
    );

    beforeEach(() => {
      http.reset();
      http.install();
      http.route({ match: FEED, respond: () => new Response(capture) });
    });

    afterEach(() => {
      http.restore();
    });

    async function call(filter: string) {
      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor: 'azure', filter }),
        ctx,
      );
      const structured = devopsGetIncidents.output
        .extend(devopsGetIncidents.enrichment!)
        .parse({ ...result, ...getEnrichment(ctx) });
      const text = (devopsGetIncidents.format!(result)[0] as { text: string }).text;
      return { result, structured, text };
    }

    it('returns the listed item as an open minor incident, categories as its components', async () => {
      const { result, structured, text } = await call('all');

      expect(result.incidents).toEqual([
        {
          id: 'issues-connecting-to-resources-in-west-us@2026-07-23T16:29:09.000Z',
          name: 'Issues connecting to resources in West US',
          impact: 'minor',
          status: 'investigating',
          created_at: '2026-07-23T16:29:09.000Z',
          started_at: '2026-07-23T16:29:09.000Z',
          resolved_at: null,
          scheduled_for: null,
          scheduled_until: null,
          duration_minutes: null,
          shortlink: null,
          affected_components: [
            'API Management',
            'Application Gateway',
            'Azure Database for PostgreSQL',
            'Azure Kubernetes Service (AKS)',
            'ExpressRoute Circuits',
            'ExpressRoute Gateways',
            'Network Infrastructure',
            'VPN Gateway',
            'Virtual WAN',
            'West US',
          ],
          updates: [
            {
              status: 'investigating',
              body: expect.stringMatching(/^We are investigating a networking issue/),
              created_at: '2026-07-23T16:29:09.000Z',
            },
          ],
          update_count: 1,
          source: 'api',
        },
      ]);
      expect(result.incidents[0]!.updates[0]!.body).not.toMatch(/<p>|&lt;|&nbsp;/);
      expect(structured.notice).toBeUndefined();
      expect(http.calls.map((c) => c.request.url)).toEqual([FEED]);

      expect(text).toContain('## Microsoft Azure (azure) — 1 incidents');
      expect(text).toContain(
        '**Impact:** minor | **Status:** investigating | **Source:** api | **Created:** 2026-07-23T16:29:09.000Z',
      );
      expect(text).toContain('**Components:** API Management, Application Gateway,');
      // The body is quoted under its update line (#63).
      expect(text).toContain(
        '- [2026-07-23T16:29:09.000Z] investigating:\n  > We are investigating',
      );
      expect(text).not.toContain('[Incident page]');
    });

    it('returns the item under filter: active', async () => {
      const { result } = await call('active');
      expect(result.incidents.map((i) => i.status)).toEqual(['investigating']);
    });

    it('filter: resolved is empty and says the feed has no resolution lifecycle', async () => {
      const { result, structured, text } = await call('resolved');

      expect(result.total_returned).toBe(0);
      expect(structured.notice).toContain('Microsoft Azure');
      expect(structured.notice).toMatch(/no resolution lifecycle/i);
      const suggestions = String(structured.notice).split('Try filter:')[1] ?? '';
      expect(suggestions).not.toContain('"resolved"');
      expect(suggestions).not.toContain('"scheduled"');
      expect(suggestions).toContain('"active"');
      expect(text).toContain('No incidents matched this filter.');
    });

    it('filter: scheduled is empty with no feed request and says there is no maintenance feed', async () => {
      const { result, structured } = await call('scheduled');

      expect(result.total_returned).toBe(0);
      expect(http.calls).toHaveLength(0);
      expect(structured.notice).toContain('Microsoft Azure');
      expect(structured.notice).toMatch(/no scheduled-maintenance feed/i);
      const suggestions = String(structured.notice).split('Try filter:')[1] ?? '';
      expect(suggestions).not.toContain('"scheduled"');
      expect(suggestions).not.toContain('"resolved"');
    });

    it('a body that is not the feed surfaces statuspage_unavailable', async () => {
      http.reset();
      http.route({ match: FEED, respond: () => new Response('<html>maintenance</html>') });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const err = await Promise.resolve(
        devopsGetIncidents.handler(
          devopsGetIncidents.input.parse({ vendor: 'azure', filter: 'all' }),
          ctx,
        ),
      ).catch((e: unknown) => e);

      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toMatchObject({ reason: 'statuspage_unavailable' });
    });
  });

  describe('pages that publish no scheduled-maintenances endpoint', () => {
    /**
     * Statuspage-compatible pages (incident.io's, read as a raw URL) 404 on
     * scheduled-maintenances.json. Under filter:'all'
     * the incidents fetch already proved the base URL is a real Statuspage, so the
     * 404 means "publishes no maintenance data" and must not fail the whole call.
     */
    it('filter:all degrades to incidents only when scheduled-maintenances 404s', async () => {
      const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });
      _mockFetchScheduledMaintenances.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'HTTP 404 from .../scheduled', {
          reason: 'statuspage_unavailable',
          status: 404,
        }),
      );

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'all' });
      const result = await devopsGetIncidents.handler(input, ctx);

      expect(result.incidents).toHaveLength(1);
      expect(result.incidents[0]?.id).toBe('inc-001');
    });

    /**
     * filter:'scheduled' fetches nothing else, so the 404 alone is indistinguishable from a
     * wrong base URL. The incidents feed settles it: serving, the page publishes no
     * maintenance feed and the result is empty with that said; not serving, the call fails.
     */
    it('filter:scheduled reads incidents.json on the 404 and returns an empty result when it serves', async () => {
      const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockReset();
      _mockFetchIncidents.mockResolvedValue({ data: RESOLVED_INCIDENT, cached: false });
      _mockFetchScheduledMaintenances.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'HTTP 404 from .../scheduled', {
          reason: 'statuspage_unavailable',
          status: 404,
        }),
      );

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'scheduled' });
      const result = await devopsGetIncidents.handler(input, ctx);

      expect(result.incidents).toEqual([]);
      expect(_mockFetchIncidents).toHaveBeenCalledWith('https://www.githubstatus.com', {
        signal: ctx.signal,
      });
      expect(getEnrichment(ctx).notice).toBe(
        'GitHub publishes no scheduled-maintenance feed, so filter: "scheduled" is always empty for it. Try filter: "all" or "active" or "resolved".',
      );
    });

    it("filter:scheduled keeps a registry entry's 404 statuspage_unavailable when incidents.json 404s too", async () => {
      const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      const notServed = (path: string) =>
        new McpError(JsonRpcErrorCode.ServiceUnavailable, `HTTP 404 from ${path}`, {
          reason: 'statuspage_unavailable',
          status: 404,
        });
      _mockFetchIncidents.mockRejectedValueOnce(notServed('.../incidents.json'));
      _mockFetchScheduledMaintenances.mockRejectedValue(notServed('.../scheduled'));

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const input = devopsGetIncidents.input.parse({ vendor: 'github', filter: 'scheduled' });
      await expect(devopsGetIncidents.handler(input, ctx)).rejects.toMatchObject({
        message: 'HTTP 404 from .../incidents.json',
        data: { reason: 'statuspage_unavailable' },
      });
    });
  });

  /**
   * A raw URL is read only as a Statuspage base (#103). Every case runs the real service,
   * fetch, redirect, and shape-gate path down to a strict fetch fake; the mechanism's
   * full status table is proved at the dispatch seam, so these prove the wiring.
   */
  describe('raw URL that serves no Statuspage API (#103)', () => {
    const http = createFetchMock();
    const RAW = 'https://www.raw-status.example';
    const RECOVERY =
      "Pass the vendor's registry slug (devops_list_vendors lists them) or the base URL of a page hosted on Atlassian Statuspage.";

    beforeEach(async () => {
      http.reset();
      http.install();
      await useRealStatuspageService();
      const { assertSafeUrl } = await import('@/utils/ssrf-guard.js');
      vi.mocked(assertSafeUrl).mockClear();
    });

    afterEach(() => {
      http.restore();
    });

    const requested = () => http.calls.map((c) => c.request.url);
    const notFound = () => new Response('Not Found', { status: 404 });
    const incidentsBody = () => Response.json(RESOLVED_INCIDENT);
    const text = (result: { content: unknown }) =>
      (result.content as { type: string; text: string }[]).map((c) => c.text).join('\n');

    it('rejects a URL on an adapter-backed status page before any request, naming its slug', async () => {
      const { assertSafeUrl } = await import('@/utils/ssrf-guard.js');
      const result = await runToolContract(devopsGetIncidents, {
        vendor: 'https://status.gitlab.com',
        filter: 'all',
      });

      const message =
        'https://status.gitlab.com serves no Atlassian Statuspage API at that base: its status page runs on another backend, which this server reads only by the vendor\'s registry slug. The registry entry for this host\'s status page is "gitlab" — pass that slug as the vendor instead.';
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message,
          data: {
            reason: 'statuspage_not_found',
            url: 'https://status.gitlab.com',
            recovery: { hint: RECOVERY },
          },
        },
      });
      expect(text(result)).toContain(message);
      expect(text(result)).toContain('statuspage_not_found');
      expect(requested()).toEqual([]);
      expect(vi.mocked(assertSafeUrl)).not.toHaveBeenCalled();
    });

    it('a 404 from incidents.json is statuspage_not_found, not a retryable outage', async () => {
      http.route({ match: /\/api\/v2\//, respond: notFound });

      const result = await runToolContract(devopsGetIncidents, {
        vendor: RAW,
        filter: 'resolved',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: `${RAW} serves no Atlassian Statuspage API at that base: HTTP 404 from ${RAW}/api/v2/incidents.json. ${RECOVERY}`,
          data: { reason: 'statuspage_not_found', url: RAW, recovery: { hint: RECOVERY } },
        },
      });
      expect(text(result)).not.toContain('Retry after 30s');
      expect(requested()).toEqual([`${RAW}/api/v2/incidents.json`]);
    });

    it('filter all: both v2 endpoints 404ing fail as statuspage_not_found', async () => {
      http.route({ match: /\/api\/v2\//, respond: notFound });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const input = devopsGetIncidents.input.parse({ vendor: RAW, filter: 'all' });
      await expect(devopsGetIncidents.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'statuspage_not_found' },
      });
      expect(requested().sort()).toEqual([
        `${RAW}/api/v2/incidents.json`,
        `${RAW}/api/v2/scheduled-maintenances.json`,
      ]);
    });

    it('a 200 JSON echo without the Statuspage fields is statuspage_not_found', async () => {
      http.route({
        match: /\/api\/v2\//,
        respond: () => Response.json({ args: {}, headers: {}, method: 'GET' }),
      });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const input = devopsGetIncidents.input.parse({ vendor: RAW, filter: 'active' });
      await expect(devopsGetIncidents.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: `${RAW} serves no Atlassian Statuspage API at that base: ${RAW}/api/v2/incidents/unresolved.json answered JSON without the Statuspage fields. ${RECOVERY}`,
        data: { reason: 'statuspage_not_found' },
      });
    });

    it('a 503 from a raw URL stays retryable statuspage_unavailable', async () => {
      http.route({ match: /\/api\/v2\//, respond: () => new Response(null, { status: 503 }) });

      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const input = devopsGetIncidents.input.parse({ vendor: RAW, filter: 'active' });
      await expect(devopsGetIncidents.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'statuspage_unavailable', status: 503 },
      });
    });

    it('declares statuspage_not_found as NotFound and leaves it non-retryable', () => {
      const entry = devopsGetIncidents.errors?.find((e) => e.reason === 'statuspage_not_found');
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.NotFound, recovery: RECOVERY });
      expect(entry).not.toHaveProperty('retryable');
    });

    describe('filter: "scheduled" on a page with no maintenance endpoint', () => {
      // incident.io's Statuspage-compatible API, which a raw URL on its page reads, serves none.
      const OPENAI = 'https://status.openai.com';
      const GITHUB = 'https://www.githubstatus.com';
      const NO_FEED =
        'publishes no scheduled-maintenance feed, so filter: "scheduled" is always empty for it. Try filter: "all" or "active" or "resolved".';

      it.each([
        ['the raw URL', OPENAI, OPENAI, OPENAI],
        ['a Statuspage registry slug', 'github', 'GitHub', GITHUB],
      ])(
        'returns an empty result with the no-feed notice for %s',
        async (_label, vendor, name, base) => {
          http.route(
            { match: `${base}/api/v2/scheduled-maintenances.json`, respond: notFound },
            { match: `${base}/api/v2/incidents.json`, respond: incidentsBody },
          );

          const result = await runToolContract(devopsGetIncidents, { vendor, filter: 'scheduled' });

          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toMatchObject({
            vendor,
            incidents: [],
            total_returned: 0,
            notice: `${name} ${NO_FEED}`,
          });
          expect(text(result)).toContain(`${name} ${NO_FEED}`);
          expect(requested()).toEqual([
            `${base}/api/v2/scheduled-maintenances.json`,
            `${base}/api/v2/incidents.json`,
          ]);
        },
      );

      it('fails as statuspage_not_found on a raw URL whose incidents.json 404s too', async () => {
        http.route({ match: /\/api\/v2\//, respond: notFound });

        const ctx = createMockContext({ errors: devopsGetIncidents.errors });
        const input = devopsGetIncidents.input.parse({ vendor: RAW, filter: 'scheduled' });
        await expect(devopsGetIncidents.handler(input, ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          message: `${RAW} serves no Atlassian Statuspage API at that base: HTTP 404 from ${RAW}/api/v2/incidents.json. ${RECOVERY}`,
        });
      });

      it('stays retryable when incidents.json is unavailable rather than missing', async () => {
        http.route(
          { match: `${RAW}/api/v2/scheduled-maintenances.json`, respond: notFound },
          {
            match: `${RAW}/api/v2/incidents.json`,
            respond: () => new Response(null, { status: 503 }),
          },
        );

        const ctx = createMockContext({ errors: devopsGetIncidents.errors });
        const input = devopsGetIncidents.input.parse({ vendor: RAW, filter: 'scheduled' });
        await expect(devopsGetIncidents.handler(input, ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'statuspage_unavailable', status: 503 },
        });
      });

      it('reads only the maintenance endpoint when it serves, and returns its windows', async () => {
        const window = {
          ...RESOLVED_INCIDENT.incidents[0]!,
          id: 'maint-raw',
          name: 'Planned DB Migration',
          impact: 'none',
          status: 'scheduled',
          resolved_at: null,
          incident_updates: [],
          scheduled_for: '2026-12-05T02:00:00Z',
          scheduled_until: '2026-12-05T04:00:00Z',
        };
        http.route({
          match: `${RAW}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json({ ...EMPTY_SCHEDULED, scheduled_maintenances: [window] }),
        });

        const result = await runToolContract(devopsGetIncidents, {
          vendor: RAW,
          filter: 'scheduled',
        });

        expect(requested()).toEqual([`${RAW}/api/v2/scheduled-maintenances.json`]);
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          vendor: RAW,
          total_returned: 1,
          incidents: [
            {
              id: 'maint-raw',
              name: 'Planned DB Migration',
              impact: 'maintenance',
              status: 'scheduled',
              scheduled_for: '2026-12-05T02:00:00Z',
              scheduled_until: '2026-12-05T04:00:00Z',
            },
          ],
        });
        expect(result.structuredContent).not.toHaveProperty('notice');
        expect(text(result)).toContain('Planned DB Migration');
        expect(text(result)).toContain(
          '**Scheduled:** 2026-12-05T02:00:00Z → 2026-12-05T04:00:00Z',
        );
        expect(text(result)).not.toContain(NO_FEED);
      });
    });
  });

  /**
   * A raw URL is read at its origin and path: a query string would otherwise swallow the
   * appended API path, and userinfo would reach the upstream as Basic auth and every echo.
   */
  describe('raw URL normalization', () => {
    const http = createFetchMock();
    const GITHUB = 'https://www.githubstatus.com';

    beforeEach(async () => {
      http.reset();
      http.install();
      await useRealStatuspageService();
    });

    afterEach(() => {
      http.restore();
    });

    async function call(vendor: string) {
      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(
        devopsGetIncidents.input.parse({ vendor, filter: 'resolved', limit: 50 }),
        ctx,
      );
      const structured = devopsGetIncidents.output
        .extend(devopsGetIncidents.enrichment!)
        .parse({ ...result, ...getEnrichment(ctx) });
      const text = (devopsGetIncidents.format!(result)[0] as { text: string }).text;
      return { result, structured, text, logs: (ctx.log as MockContextLogger).calls };
    }

    it('reads the same incidents for a URL with a query string as for the bare base URL', async () => {
      // The page root answers with its summary, whose few open incidents pass the incidents gate.
      http.route({
        match: (req) => new URL(req.url).hostname === 'www.githubstatus.com',
        respond: (req) =>
          new URL(req.url).pathname === '/api/v2/incidents.json'
            ? Response.json(fixture('github-incidents.json'))
            : Response.json(RESOLVED_INCIDENT),
      });

      const bare = await call(GITHUB);
      const withQuery = await call(`${GITHUB}?ref=x`);

      expect(http.calls.map((c) => c.request.url)).toEqual([
        `${GITHUB}/api/v2/incidents.json`,
        `${GITHUB}/api/v2/incidents.json`,
      ]);
      expect(withQuery.structured.totalCount).toBe(bare.structured.totalCount);
      expect(withQuery.structured.upstreamCeiling).toBe(50);
      expect(withQuery.result.incidents.map((i) => i.id)).toEqual(
        bare.result.incidents.map((i) => i.id),
      );
      expect(withQuery.result.vendor).toBe(`${GITHUB}/`);
      expect(withQuery.result.statuspage_url).toBe(GITHUB);
    });

    it('sends, echoes, and logs no credential, query, or fragment from the URL', async () => {
      const { assertSafeUrl } = await import('@/utils/ssrf-guard.js');
      http.route({
        match: 'https://status.creds.example/api/v2/incidents.json',
        respond: () => Response.json(RESOLVED_INCIDENT),
      });

      const { result, structured, text, logs } = await call(
        'https://user:pass@status.creds.example/?token=x#frag',
      );

      const [request] = http.calls.map((c) => c.request);
      expect(request?.url).toBe('https://status.creds.example/api/v2/incidents.json');
      expect(request?.headers.get('authorization')).toBeNull();
      expect(vi.mocked(assertSafeUrl)).toHaveBeenLastCalledWith('https://status.creds.example');
      expect(result).toMatchObject({
        vendor: 'https://status.creds.example/',
        name: 'https://status.creds.example/',
        statuspage_url: 'https://status.creds.example',
      });
      expect(logs.find((l) => l.msg === 'Incidents fetched')?.data).toMatchObject({
        vendor: 'https://status.creds.example/',
      });
      for (const surface of [JSON.stringify(structured), text, JSON.stringify(logs)]) {
        expect(surface).not.toMatch(/user|pass|token|frag/);
      }
    });

    it('keeps them out of a failure too, on both surfaces', async () => {
      http.route({ match: /creds\.example/, respond: () => new Response(null, { status: 503 }) });

      const result = await runToolContract(devopsGetIncidents, {
        vendor: 'https://user:pass@status.creds.example/?token=x',
        filter: 'active',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          message: 'HTTP 503 from https://status.creds.example/api/v2/incidents/unresolved.json',
          data: { reason: 'statuspage_unavailable' },
        },
      });
      const surfaces = [JSON.stringify(result.structuredContent), JSON.stringify(result.content)];
      for (const surface of surfaces) expect(surface).not.toMatch(/user|pass|token/);
    });
  });

  /**
   * `since` reads the status page's quarterly history archive past the v2 feed's
   * 50-record ceiling. Every case runs the real service, fetch, redirect, and
   * shape-gate path against recorded pages; the clock is pinned to the day they
   * were recorded so page 1 is still the current quarter.
   */
  describe('deep history (since)', () => {
    const http = createFetchMock();

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T05:00:00Z'));
      http.reset();
      http.install();
      await useRealStatuspageService();
    });

    afterEach(() => {
      http.restore();
      vi.useRealTimers();
    });

    const json = (name: string) => () => Response.json(fixture(name));
    const historyPage = (base: string, page: number) => `${base}/history.json?page=${page}`;
    const requested = () => http.calls.map((c) => c.request.url);
    const historyRequests = () => requested().filter((u) => u.includes('/history.json'));

    type HistoryFixture = {
      months: {
        name: string;
        incidents: { code: string; name: string; message: string; timestamp: string }[];
      }[];
    };
    const historyRecord = (name: string, code: string) =>
      (fixture(name) as HistoryFixture).months
        .flatMap((m) => m.incidents)
        .find((r) => r.code === code)!;

    async function call(args: Record<string, unknown>) {
      const ctx = createMockContext({ errors: devopsGetIncidents.errors });
      const result = await devopsGetIncidents.handler(devopsGetIncidents.input.parse(args), ctx);
      const structured = devopsGetIncidents.output
        .extend(devopsGetIncidents.enrichment!)
        .parse({ ...result, ...getEnrichment(ctx) });
      return { result, structured };
    }

    const GITHUB = 'https://www.githubstatus.com';
    /** GitHub history page 1's records that neither v2 list carries, newest first. */
    const PAGE_ONE_HISTORY_ONLY = ['zq3c1jst2vkq', '20frdtvv3yg6', 'g40zcbvchny4'];
    function routeGithub(
      pages: Record<number, (req: Request) => Response | Promise<Response>> = {},
    ) {
      const ghInc = fixture('github-incidents.json') as StatuspageIncidentsResponse;
      http.route(
        { match: `${GITHUB}/api/v2/incidents.json`, respond: () => Response.json(ghInc) },
        {
          match: `${GITHUB}/api/v2/incidents/unresolved.json`,
          respond: () => Response.json({ page: ghInc.page, incidents: [] }),
        },
        {
          match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
          respond: json('github-scheduled-maintenances.json'),
        },
      );
      for (let page = 1; page <= 5; page++) {
        http.route({
          match: historyPage(GITHUB, page),
          respond: pages[page] ?? json(`github-history-p${page}.json`),
        });
      }
    }

    const TWILIO = 'https://status.twilio.com';
    function routeTwilio() {
      const twInc = fixture('twilio-incidents.json') as StatuspageIncidentsResponse;
      http.route(
        { match: `${TWILIO}/api/v2/incidents.json`, respond: () => Response.json(twInc) },
        {
          match: `${TWILIO}/api/v2/incidents/unresolved.json`,
          respond: () => Response.json({ page: twInc.page, incidents: [] }),
        },
        {
          match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
          respond: json('twilio-scheduled-maintenances.json'),
        },
      );
      for (let page = 1; page <= 4; page++) {
        http.route({
          match: historyPage(TWILIO, page),
          respond: json(`twilio-history-p${page}.json`),
        });
      }
    }

    /** The ceiling notice where since cannot reach past it, so the status page is the way (#25). */
    const pageCeiling = (url: string) =>
      `The vendor's status API returns at most 50 incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable through this tool at any offset. See ${url} for the older history.`;
    /**
     * The ceiling notice on GitHub's Statuspage page read without since, which reaches past it
     * where the page publishes an archive; the status page stays for one that publishes none (#97).
     */
    const SINCE_CEILING =
      "The vendor's status API returns at most 50 incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable at any offset. Set since to reach them through the status page's history archive, 24 months back at most, where the page publishes one; where it publishes none, see https://www.githubstatus.com for the older history.";

    it('github, resolved, one year back: reaches records older than the oldest v2 record', async () => {
      routeGithub();
      const args = { vendor: 'github', filter: 'resolved', since: '2025-09-25', limit: 50 };
      const first = await call(args);
      const { structured } = first;

      // One quarter per page, stopping at the first quarter that holds the floor.
      expect(historyRequests()).toEqual([1, 2, 3, 4, 5].map((p) => historyPage(GITHUB, p)));
      // Under resolved the maintenance list is read too, so a record it carries is not re-added.
      expect(requested()).toContain(`${GITHUB}/api/v2/scheduled-maintenances.json`);

      const oldestV2 = Date.parse('2026-07-24T11:00:00.000Z');
      const all = (await followNextOffset(first, args, call, (p) => p.structured)).flatMap(
        (p) => p.result.incidents,
      );
      const history = all.filter((i) => i.source === 'history');
      expect(history.length).toBeGreaterThan(0);
      expect(history.some((i) => Date.parse(i.created_at) < oldestV2)).toBe(true);
      for (const i of history) {
        expect(i.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
        expect(i.resolved_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
        expect(i.status).toBe('resolved');
      }
      // No id twice, and the three page-1 records v2 already carries stay v2 records.
      const ids = all.map((i) => i.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ['1dk955gg3bvz', '8zc63m64hy36', 'f6yrxnz5f7bs']) {
        expect(all.filter((i) => i.id === id).map((i) => i.source)).toEqual(['api']);
      }
      // Floored on start: page 5's September records are in, its July and August ones out.
      expect(ids).toContain('0s5rb1l03m76');
      expect(ids).not.toContain('x7gtw6r3x2s1');
      expect(ids).not.toContain('spbr5ff8hyt2');
      expect(all.every((i) => Date.parse(i.created_at) >= Date.parse('2025-09-25T00:00:00Z'))).toBe(
        true,
      );
      // Newest first across both sources.
      const times = all.map((i) => Date.parse(i.created_at));
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      // The floor was reached, so the v2 ceiling no longer bounds this result.
      expect(structured.upstreamCeiling).toBeUndefined();

      const raw = historyRecord('github-history-p1.json', 'zq3c1jst2vkq');
      expect(all.find((i) => i.id === 'zq3c1jst2vkq')).toEqual({
        id: 'zq3c1jst2vkq',
        name: raw.name,
        impact: 'major',
        status: 'resolved',
        created_at: '2026-07-23T07:53:00.000Z',
        started_at: null,
        resolved_at: '2026-07-23T09:39:00.000Z',
        scheduled_for: null,
        scheduled_until: null,
        duration_minutes: null,
        shortlink: 'https://www.githubstatus.com/incidents/zq3c1jst2vkq',
        affected_components: [],
        updates: [
          {
            status: 'resolved',
            // The archive message is HTML (`<br />` pairs); it arrives as plain text (#63).
            body: [
              'On July 23, 2026, between 07:08 and 09:39 UTC, several services experienced delays: 8% of actions workflow runs experienced an average run start delay of 10 minutes, 5% of webhook deliveries exceeded SLO, and code scanning, repos, notifications, issues and pull requests experienced increased latency over the life of the incident.',
              'The root cause of the incident was a node of our background job processing system which did not recover after entering scheduled host maintenance. The incident was mitigated by identifying the problematic shard and restoring its correct state, after which queue backlogs drained and services recovered.',
              'To speed mitigation, we have added monitors for nodes in this unhealthy state after maintenance operations. To prevent future recurrence, we are adapting our lifecycle automation to verify host rejoin after a scheduled reboot.',
            ].join('\n'),
            created_at: '2026-07-23T09:39:00.000Z',
          },
        ],
        update_count: 1,
        source: 'history',
      });
      expect(raw.message).toContain('<br /><br />');
    });

    it('twilio, all: walks four quarters and merges history under both v2 lists', async () => {
      routeTwilio();
      const { result, structured } = await call({
        vendor: 'twilio',
        filter: 'all',
        since: '2025-12-29',
        limit: 50,
      });
      const rest = await call({
        vendor: 'twilio',
        filter: 'all',
        since: '2025-12-29',
        limit: 50,
        offset: 50,
      });
      const all = [...result.incidents, ...rest.result.incidents];
      const byId = (id: string) => all.filter((i) => i.id === id);

      expect(historyRequests()).toEqual(
        [1, 2, 3, 4, 1, 2, 3, 4].map((p) => historyPage(TWILIO, p)),
      );
      // 50 v2 incidents + 2 v2 maintenances + 15 history-only records at or after the floor.
      expect(structured).toMatchObject({ truncated: true, totalCount: 67, nextOffset: 50 });
      expect(rest.result.total_returned).toBe(17);
      expect(rest.structured.nextOffset).toBeUndefined();
      expect(structured.upstreamCeiling).toBeUndefined();

      // A record in both sources appears once, as the v2 record — from either v2 list.
      expect(byId('hpwx3sl7kbz0').map((i) => i.source)).toEqual(['api']);
      expect(byId('st6rn5kjs488').map((i) => i.source)).toEqual(['api']);
      expect(byId('yll2y7hhb3hd')).toEqual([
        expect.objectContaining({ source: 'api', impact: 'maintenance' }),
      ]);
      expect(byId('bn6yyz65wk75')).toEqual([
        expect.objectContaining({
          source: 'api',
          status: 'completed',
          scheduled_for: '2026-09-17T18:00:00.000-07:00',
        }),
      ]);

      // A history record with no end has no published lifecycle stage.
      expect(byId('408d7njdzzlw')).toEqual([
        expect.objectContaining({
          source: 'history',
          status: 'unknown',
          created_at: '2026-09-25T03:00:00.000Z',
          resolved_at: null,
          updates: [
            expect.objectContaining({ status: 'unknown', created_at: '2026-09-25T03:00:00.000Z' }),
          ],
        }),
      ]);

      // Year boundary: December starts filed under the January 2026 bucket.
      expect(byId('bchpvm9st7h2')[0]).toMatchObject({
        created_at: '2026-01-01T06:28:00.000Z',
        resolved_at: '2026-01-01T16:17:00.000Z',
      });
      expect(byId('lc1txpxrvm2r')[0]).toMatchObject({
        created_at: '2025-12-29T08:32:00.000Z',
        resolved_at: '2026-01-06T21:43:00.000Z',
      });

      // Both sides of the 2026-03-08 PST → PDT change, and a span straddling it.
      expect(byId('q5vcf66029py')[0]).toMatchObject({
        created_at: '2026-03-07T18:45:00.000Z',
        resolved_at: '2026-03-07T23:36:00.000Z',
      });
      expect(byId('4lmk03nn0ptx')[0]).toMatchObject({
        created_at: '2026-03-09T16:22:00.000Z',
        resolved_at: '2026-03-09T21:30:00.000Z',
      });
      expect(byId('rkvy1mv3c47t')[0]).toMatchObject({
        created_at: '2026-03-07T15:50:00.000Z',
        resolved_at: '2026-03-10T11:12:00.000Z',
      });

      // Page 4 holds the floor, which is UTC midnight: Dec 30 is in, and so is Dec 28
      // 18:01 PST (2025-12-29T02:01Z); November and October are out.
      expect(byId('xcdk5zq41ztc')[0]).toMatchObject({ created_at: '2025-12-31T01:55:00.000Z' });
      expect(byId('l389xq3k5gqw')[0]).toMatchObject({ created_at: '2025-12-29T02:01:00.000Z' });
      for (const id of ['jd1ldm4c680v', 'h7ngyb37q2pb']) expect(byId(id)).toEqual([]);

      const ids = all.map((i) => i.id);
      expect(new Set(ids).size).toBe(ids.length);

      // Both consumption paths carry the source.
      const text = (devopsGetIncidents.format!(rest.result)[0] as { text: string }).text;
      expect(text).toContain('**Source:** history');
      expect(text).toContain('`bchpvm9st7h2`');
      const firstText = (devopsGetIncidents.format!(result)[0] as { text: string }).text;
      expect(firstText).toContain('**Source:** api');
      expect(firstText).toContain('**Status:** unknown');
    });

    /**
     * sendgrid reads Twilio's page scoped to SendGrid's components (#54). The recorded
     * Twilio summary carries the component table; the recorded 50-record feed has its
     * components stripped, so one record is given SendGrid's SMTP leaf.
     */
    describe('sendgrid (scoped to its components on the Twilio page)', () => {
      const twilioSummary = () =>
        JSON.parse(
          readFileSync(
            new URL(
              '../../../services/status-adapters/fixtures/statuspage-twilio-summary.json',
              import.meta.url,
            ),
            'utf-8',
          ),
        ) as { components: Array<{ id: string; name: string }> };
      type Feed = { incidents: Array<{ id: string; components: unknown[] }> };

      function routeSendgrid(feed: Feed) {
        const page = (fixture('twilio-incidents.json') as StatuspageIncidentsResponse).page;
        http.route(
          { match: `${TWILIO}/api/v2/summary.json`, respond: () => Response.json(twilioSummary()) },
          { match: `${TWILIO}/api/v2/incidents.json`, respond: () => Response.json(feed) },
          {
            match: `${TWILIO}/api/v2/incidents/unresolved.json`,
            respond: () => Response.json({ page, incidents: [] }),
          },
          {
            match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
            respond: json('twilio-scheduled-maintenances.json'),
          },
        );
      }

      it('keeps only records touching a SendGrid component, reads no archive, and still discloses the ceiling', async () => {
        const feed = fixture('twilio-incidents.json') as Feed;
        const smtp = twilioSummary().components.find((c) => c.name === 'SMTP')!;
        feed.incidents[3] = { ...feed.incidents[3]!, components: [smtp] };
        routeSendgrid(feed);

        const { result, structured } = await call({
          vendor: 'sendgrid',
          filter: 'all',
          since: '2026-01-01',
          limit: 50,
        });

        expect(historyRequests()).toEqual([]);
        expect(result.name).toBe('SendGrid');
        expect(result.incidents.map((i) => [i.id, i.source])).toEqual([
          [feed.incidents[3]!.id, 'api'],
        ]);
        // Twilio's unfiltered feed returned 50 records, which is its ceiling.
        expect(structured.upstreamCeiling).toBe(50);
        expect(structured.notice).toContain('returns at most 50 incidents per fetch');
      });

      it('returns nothing when no record touches a SendGrid component, and says why', async () => {
        routeSendgrid(fixture('twilio-incidents.json') as Feed);

        const { result, structured } = await call({
          vendor: 'sendgrid',
          filter: 'resolved',
          since: '2026-01-01',
          limit: 50,
        });

        expect(historyRequests()).toEqual([]);
        expect(result.incidents).toEqual([]);
        expect(structured.upstreamCeiling).toBe(50);
        expect(structured.notice).toContain('returns at most 50 incidents per fetch');
      });

      /**
       * At Twilio's 50-record ceiling, an empty "all" says the records the feed returned
       * hold nothing in SendGrid's scope, and leaves the way to older SendGrid incidents to
       * the ceiling notice, which names the status page (#99). Below the ceiling the feed's
       * whole record was read, so the nothing-published sentence stands.
       */
      it('says an empty "all" at the ceiling found nothing in scope, naming the status page once (#99)', async () => {
        routeSendgrid(fixture('twilio-incidents.json') as Feed);

        const result = await runToolContract(devopsGetIncidents, { vendor: 'sendgrid' });

        const notice = `None of the incidents or maintenance windows SendGrid's status feed returned touch SendGrid's components, so the narrower filters have nothing to return either. ${pageCeiling(TWILIO)}`;
        expect(result.structuredContent).toMatchObject({
          incidents: [],
          upstreamCeiling: 50,
          notice,
        });
        expect(notice.split(TWILIO)).toHaveLength(2);
        const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        expect(text.split(notice)).toHaveLength(2);
      });

      it('keeps the nothing-published sentence for an empty "all" below the ceiling (#99)', async () => {
        const feed = fixture('twilio-incidents.json') as Feed;
        feed.incidents.pop();
        routeSendgrid(feed);

        const { result, structured } = await call({ vendor: 'sendgrid' });

        expect(result.incidents).toEqual([]);
        expect(structured.upstreamCeiling).toBeUndefined();
        expect(structured.notice).toBe(
          `SendGrid currently lists no incidents and no maintenance windows at all. Filter "all" already spans everything its status feed publishes, so the narrower filters have nothing to return either. See ${TWILIO} to confirm on the vendor's own status page.`,
        );
      });

      it('keeps the status-page pointer at the ceiling without since: no archive is read for it (#97)', async () => {
        const feed = fixture('twilio-incidents.json') as Feed;
        const smtp = twilioSummary().components.find((c) => c.name === 'SMTP')!;
        feed.incidents[3] = { ...feed.incidents[3]!, components: [smtp] };
        routeSendgrid(feed);

        const { result, structured } = await call({ vendor: 'sendgrid' });

        expect(result.incidents.map((i) => i.id)).toEqual([feed.incidents[3]!.id]);
        expect(structured.upstreamCeiling).toBe(50);
        expect(structured.notice).toBe(pageCeiling(TWILIO));
      });
    });

    /**
     * On a Statuspage page the history archive reaches past the status API's 50-record
     * ceiling, so a call that read none says since reaches the older incidents. Where since
     * cannot — an entry scoped to part of a shared page, an until older than the archive
     * floor, or a call whose archive walk stopped short — the status page stays the way (#97).
     */
    describe('the ceiling notice names since where since reaches past it (#97)', () => {
      it('names since and its 24-month reach on a Statuspage page read without since, on both surfaces', async () => {
        routeGithub();
        const result = await runToolContract(devopsGetIncidents, {
          vendor: 'github',
          limit: 1,
          offset: 49,
        });

        expect(historyRequests()).toEqual([]);
        // 50 v2 incidents and 3 maintenance windows match "all".
        const notice = `Showing incidents 50–50 of 53. Call again with offset: 50 for the next page, or narrow with filter, since, until, or match. ${SINCE_CEILING}`;
        expect(result.structuredContent).toMatchObject({
          totalCount: 53,
          nextOffset: 50,
          upstreamCeiling: 50,
          notice,
        });
        const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        expect(text.split(notice)).toHaveLength(2);
        expect(notice).not.toContain('through this tool');
        // The status page is named once, for a page with no archive behind since.
        expect(notice.split(GITHUB)).toHaveLength(2);

        // An until the archive floor (2024-09-25 on this clock) does not pass still lets since reach.
        http.reset();
        routeGithub();
        const until = await call({ vendor: 'github', until: '2026-09-01' });
        expect(until.result.total_returned).toBeGreaterThan(0);
        expect(until.structured.upstreamCeiling).toBe(50);
        expect(until.structured.notice?.endsWith(SINCE_CEILING)).toBe(true);
      });

      it('keeps the status-page pointer under a filter that rejects since (fallback when unresolved.json is 404)', async () => {
        http.route(
          {
            match: `${GITHUB}/api/v2/incidents/unresolved.json`,
            respond: () => new Response(null, { status: 404 }),
          },
          {
            match: `${GITHUB}/api/v2/incidents.json`,
            respond: json('github-incidents.json'),
          },
        );
        const { structured } = await call({ vendor: 'github', filter: 'active' });

        // Fallback reads incidents.json (all 50 resolved), so "active" is empty and the ceiling binds.
        expect(structured.upstreamCeiling).toBe(50);
        expect(structured.notice?.endsWith(pageCeiling(GITHUB))).toBe(true);
        expect(structured.notice).not.toContain('since');
      });

      it('leaves a Statuspage until-only notice as it was when no ceiling follows', async () => {
        const page = (fixture('github-incidents.json') as StatuspageIncidentsResponse).page;
        const record = {
          ...RESOLVED_INCIDENT.incidents[0]!,
          id: 'only',
          created_at: '2026-08-10T10:00:00Z',
          started_at: '2026-08-10T10:00:00Z',
        };
        const route = () =>
          http.route(
            {
              match: `${GITHUB}/api/v2/incidents.json`,
              respond: () => Response.json({ page, incidents: [record] }),
            },
            {
              match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
              respond: () => Response.json({ page, scheduled_maintenances: [] }),
            },
          );

        route();
        const inside = await call({ vendor: 'github', until: '2026-08-01' });
        expect(inside.structured.upstreamCeiling).toBeUndefined();
        expect(inside.structured.notice).toBe(
          'No incidents matching filter "all" for GitHub started on or before 2026-08-01: all 1 match started after it. ' +
            "Add since (up to 24 months back) to also read the status page's history archive, which reaches incidents older than the ones its status API returns.",
        );

        http.reset();
        route();
        const older = await call({ vendor: 'github', until: '2024-01-01' });
        expect(older.structured.notice).toBe(
          'No incidents matching filter "all" for GitHub started on or before 2024-01-01: all 1 match started after it. ' +
            "The status page's history archive is read back 24 months at most, to 2024-09-25, so since cannot reach incidents that started on or before 2024-01-01. " +
            `See ${GITHUB} for earlier history.`,
        );
        expect(historyRequests()).toEqual([]);
      });
    });

    it('an offset past the merged list names the valid range', async () => {
      routeTwilio();
      const { result, structured } = await call({
        vendor: 'twilio',
        filter: 'all',
        since: '2025-12-29',
        offset: 9999,
      });
      expect(result.total_returned).toBe(0);
      expect(structured.notice).toContain('matched 67 incidents');
      expect(structured.notice).toContain('0–66');
    });

    it('cloudflare (no archive, HTTP 404): returns the v2 result with the gap named, never an error', async () => {
      const base = 'https://www.cloudflarestatus.com';
      http.route(
        { match: `${base}/api/v2/incidents.json`, respond: json('cloudflare-incidents.json') },
        {
          match: `${base}/api/v2/scheduled-maintenances.json`,
          respond: () =>
            Response.json({ page: { name: 'Cloudflare Status' }, scheduled_maintenances: [] }),
        },
        {
          match: historyPage(base, 1),
          respond: () =>
            Response.json(
              {
                errors: [{ code: 1001, message: 'no matching operation was found' }],
                messages: [],
                success: false,
              },
              { status: 404 },
            ),
        },
      );

      const { result, structured } = await call({
        vendor: 'cloudflare',
        filter: 'resolved',
        since: '2026-09-15',
        limit: 50,
      });

      expect(historyRequests()).toEqual([historyPage(base, 1)]);
      expect(result.total_returned).toBeGreaterThan(0);
      expect(result.incidents.every((i) => i.source === 'api')).toBe(true);
      expect(
        result.incidents.every(
          (i) => Date.parse(i.created_at) >= Date.parse('2026-09-15T00:00:00Z'),
        ),
      ).toBe(true);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('404');
      expect(structured.notice).toContain('2026-09-15');
      expect(structured.notice).toContain(base);
    });

    // A raw URL's own 404s prove it serves no Statuspage API; the archive's never does (#103).
    it('the same page by raw URL: an archive 404 stays a notice, never statuspage_not_found', async () => {
      const base = 'https://www.cloudflarestatus.com';
      http.route(
        { match: `${base}/api/v2/incidents.json`, respond: json('cloudflare-incidents.json') },
        {
          match: `${base}/api/v2/scheduled-maintenances.json`,
          respond: () =>
            Response.json({ page: { name: 'Cloudflare Status' }, scheduled_maintenances: [] }),
        },
        { match: historyPage(base, 1), respond: () => new Response(null, { status: 404 }) },
      );

      const { result, structured } = await call({
        vendor: base,
        filter: 'resolved',
        since: '2026-09-15',
        limit: 50,
      });

      expect(historyRequests()).toEqual([historyPage(base, 1)]);
      expect(result.vendor).toBe(base);
      expect(result.total_returned).toBeGreaterThan(0);
      expect(result.incidents.every((i) => i.source === 'api')).toBe(true);
      expect(structured.notice).toContain('404');
      expect(structured.notice).toContain(base);
    });

    /**
     * Under resolved the maintenance list is read only to match archive records against,
     * so its failure costs the archive, never the v2 result the same call without since
     * returns.
     */
    it('resolved: a failed maintenance read skips the archive and keeps the v2 result', async () => {
      http.route(
        { match: `${GITHUB}/api/v2/incidents.json`, respond: json('github-incidents.json') },
        {
          match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
          respond: () => new Response('upstream error', { status: 500 }),
        },
      );

      const { result, structured } = await call({
        vendor: 'github',
        filter: 'resolved',
        since: '2026-01-01',
        limit: 50,
      });

      expect(historyRequests()).toEqual([]);
      // All 50 v2 incidents are kept, on one page at limit 50.
      expect(result.total_returned).toBe(50);
      expect(structured.truncated).toBeUndefined();
      expect(structured.nextOffset).toBeUndefined();
      expect(result.incidents.every((i) => i.source === 'api')).toBe(true);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('HTTP 500');
      expect(structured.notice).toContain('2026-01-01');
    });

    it('all: a failed maintenance read still fails the call, as it does without since', async () => {
      http.route(
        { match: `${GITHUB}/api/v2/incidents.json`, respond: json('github-incidents.json') },
        {
          match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
          respond: () => new Response('upstream error', { status: 500 }),
        },
      );

      const err = await call({ vendor: 'github', filter: 'all', since: '2026-01-01' }).catch(
        (e: unknown) => e,
      );
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(historyRequests()).toEqual([]);
    });

    it('a timeout on page 2 keeps page 1 and says how far history reached', async () => {
      routeGithub({
        2: (req) =>
          new Promise<Response>((_, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason));
          }),
      });

      // All 50 v2 records are resolved and newer than any history record, so offset 50
      // is exactly where the history-only records begin.
      const { result, structured } = await call({
        vendor: 'github',
        filter: 'resolved',
        since: '2025-09-25',
        limit: 50,
        offset: 50,
      });

      expect(historyRequests()).toEqual([historyPage(GITHUB, 1), historyPage(GITHUB, 2)]);
      expect(result.incidents.map((i) => i.id)).toEqual(PAGE_ONE_HISTORY_ONLY);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('2026-07-01');
      expect(structured.notice).toMatch(/timed out/i);
      // since was set and its walk stopped short, so the status page stays the way (#97).
      expect(structured.notice).toContain(pageCeiling(GITHUB));
      expect(structured.notice).not.toContain('Set since');
    });

    it('a page that is not a history payload stops the walk with the gap named', async () => {
      routeGithub({ 3: () => Response.json({ months: 'unavailable' }) });

      const { result, structured } = await call({
        vendor: 'github',
        filter: 'resolved',
        since: '2025-09-25',
        limit: 50,
        offset: 50,
      });

      expect(historyRequests()).toEqual([1, 2, 3].map((p) => historyPage(GITHUB, p)));
      const pageTwoCodes = (fixture('github-history-p2.json') as HistoryFixture).months.flatMap(
        (m) => m.incidents.map((r) => r.code),
      );
      expect(result.incidents.map((i) => i.id).sort()).toEqual(
        [...PAGE_ONE_HISTORY_ONLY, ...pageTwoCodes].sort(),
      );
      expect(result.incidents.every((i) => i.source === 'history')).toBe(true);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('2026-04-01');
      expect(structured.notice).toContain('history payload');
    });

    it('a timestamp outside the known grammar drops that page and names the gap', async () => {
      const page2 = fixture('github-history-p2.json') as HistoryFixture;
      const broken = page2.months[0]!.incidents[0]!;
      broken.timestamp = 'Jun 30, 2026 10:00 UTC';
      routeGithub({ 2: () => Response.json(page2) });

      const { result, structured } = await call({
        vendor: 'github',
        filter: 'resolved',
        since: '2025-09-25',
        limit: 50,
        offset: 50,
      });

      expect(historyRequests()).toEqual([historyPage(GITHUB, 1), historyPage(GITHUB, 2)]);
      // The page with the unreadable record contributes nothing; page 1 stands.
      expect(result.incidents.map((i) => i.id)).toEqual(PAGE_ONE_HISTORY_ONLY);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain(broken.code);
      expect(structured.notice).toContain('2026-07-01');
    });

    /**
     * status.sendgrid.com 302s every history URL to status.twilio.com/history.json,
     * dropping ?page=, so page 2 arrives as page 1 again. The registry's sendgrid entry
     * now reads Twilio's page directly (#54), so the redirecting host is reached as a
     * raw URL.
     */
    it('a redirect that drops the page parameter never presents page 1 as an older quarter', async () => {
      const base = 'https://status.sendgrid.com';
      const redirect = (location: string) => () =>
        new Response(null, { status: 302, headers: { location } });
      http.route(
        {
          match: `${base}/api/v2/incidents.json`,
          respond: redirect(`${TWILIO}/api/v2/incidents.json`),
        },
        {
          match: `${base}/api/v2/scheduled-maintenances.json`,
          respond: redirect(`${TWILIO}/api/v2/scheduled-maintenances.json`),
        },
        {
          match: (req) => req.url.startsWith(`${base}/history.json?page=`),
          respond: redirect(`${TWILIO}/history.json`),
        },
        { match: `${TWILIO}/api/v2/incidents.json`, respond: json('twilio-incidents.json') },
        {
          match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
          respond: json('twilio-scheduled-maintenances.json'),
        },
        { match: `${TWILIO}/history.json`, respond: json('twilio-history-p1.json') },
      );

      const { result, structured } = await call({
        vendor: base,
        filter: 'all',
        since: '2026-01-01',
        limit: 50,
      });

      expect(historyRequests()).toEqual([
        historyPage(base, 1),
        `${TWILIO}/history.json`,
        historyPage(base, 2),
        `${TWILIO}/history.json`,
      ]);
      const pageOneStart = Date.parse('2026-07-01T00:00:00-07:00');
      const history = result.incidents.filter((i) => i.source === 'history');
      expect(history.length).toBeGreaterThan(0);
      expect(history.every((i) => Date.parse(i.created_at) >= pageOneStart)).toBe(true);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('page 2');
      expect(structured.notice).toContain('2026-07-01');
    });

    /**
     * A raw URL points the walk at any host. One whose page 1 claims a quarter years
     * ahead, then steps back one quarter per page, passes every per-page check, so the
     * walk must stop on a page count the floor fixes rather than on the page contents.
     */
    it('stops after the pages the floor needs when the archive starts in the future', async () => {
      const base = 'https://status.future.example';
      const quarterStart = (page: number) => {
        const quarter = 2036 * 4 + 3 - (page - 1);
        const month = String((quarter % 4) * 3 + 1).padStart(2, '0');
        return `${Math.floor(quarter / 4)}-${month}-01T00:00:00Z`;
      };
      http.route(
        { match: `${base}/api/v2/incidents.json`, respond: json('github-incidents.json') },
        {
          match: `${base}/api/v2/scheduled-maintenances.json`,
          respond: json('github-scheduled-maintenances.json'),
        },
        {
          match: (req) => req.url.startsWith(`${base}/history.json?page=`),
          respond: (req) => {
            const page = Number(new URL(req.url).searchParams.get('page'));
            return Response.json({ start_time: quarterStart(page), months: [] });
          },
        },
      );

      const { result, structured } = await call({
        vendor: base,
        filter: 'resolved',
        since: '2025-09-25',
        limit: 50,
      });

      // 2025-09-25 is four quarters back: five pages reach it, plus a page of slack at
      // each end for a page zone on either side of UTC.
      expect(historyRequests()).toEqual([1, 2, 3, 4, 5, 6, 7].map((p) => historyPage(base, p)));
      // All 50 v2 incidents are kept, on one page at limit 50.
      expect(result.total_returned).toBe(50);
      expect(structured.truncated).toBeUndefined();
      expect(structured.nextOffset).toBeUndefined();
      expect(result.incidents.every((i) => i.source === 'api')).toBe(true);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('2035-04-01');
      expect(structured.notice).toContain('2025-09-25');
    });

    it('a history month with an out-of-range year stops the walk rather than failing the call', async () => {
      const page2 = fixture('github-history-p2.json') as HistoryFixture & {
        months: { year: number }[];
      };
      page2.months[0]!.year = 300_000;
      routeGithub({ 2: () => Response.json(page2) });

      const { result, structured } = await call({
        vendor: 'github',
        filter: 'resolved',
        since: '2025-09-25',
        limit: 50,
        offset: 50,
      });

      expect(historyRequests()).toEqual([historyPage(GITHUB, 1), historyPage(GITHUB, 2)]);
      expect(result.incidents.map((i) => i.id)).toEqual(PAGE_ONE_HISTORY_ONLY);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('2026-07-01');
      expect(structured.notice).toContain('history payload');
    });

    it('a non-Statuspage backend applies the floor and requests no history', async () => {
      http.route({
        match: 'https://status.cloud.google.com/incidents.json',
        respond: () =>
          Response.json(
            JSON.parse(
              readFileSync(
                new URL(
                  '../../../services/status-adapters/fixtures/gcp-incidents.json',
                  import.meta.url,
                ),
                'utf-8',
              ),
            ),
          ),
      });

      // limit 2 splits the three matches across pages; every page is walked by nextOffset.
      const args = { vendor: 'gcp', filter: 'all', since: '2026-06-01', limit: 2 };
      const pages = await followNextOffset(await call(args), args, call, (p) => p.structured);
      const incidents = pages.flatMap((p) => p.result.incidents);

      expect(new Set(requested())).toEqual(
        new Set(['https://status.cloud.google.com/incidents.json']),
      );
      expect(incidents.map((i) => i.id)).toEqual([
        '3BvH3LVGcupoYqV6F4Nw',
        'T8gmtofFSTGT5tbhyciF',
        '5fGQt4VbkDnr3Yp8PXPr',
      ]);
      expect(incidents.every((i) => i.source === 'api')).toBe(true);
      // Paging is the only thing any page explains: no history read, so no gap.
      for (const { structured } of pages) {
        expect(structured.notice ?? '').not.toMatch(/history archive/);
      }
    });

    it('a floor that leaves nothing says so and points at an earlier since', async () => {
      routeGithub();
      const { result, structured } = await call({
        vendor: 'github',
        filter: 'resolved',
        since: '2026-09-25',
      });

      expect(historyRequests()).toEqual([historyPage(GITHUB, 1)]);
      expect(result.total_returned).toBe(0);
      expect(structured.notice).toContain('2026-09-25');
      expect(structured.notice).toMatch(/earlier since/);
      expect(structured.notice).not.toMatch(/no incidents and no maintenance windows/i);
    });

    it('an empty since is read as omitted, as form clients send it', async () => {
      http.route(
        { match: `${GITHUB}/api/v2/incidents.json`, respond: json('github-incidents.json') },
        {
          match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
          respond: json('github-scheduled-maintenances.json'),
        },
      );
      const { result } = await call({ vendor: 'github', filter: 'all', since: '' });
      expect(historyRequests()).toEqual([]);
      expect(result.incidents.every((i) => i.source === 'api')).toBe(true);
    });

    /**
     * Some v2-compatible pages publish no `page.time_zone`. The archive's timestamps
     * cannot be placed without it, so no page is requested and the gap is named.
     */
    it('a page with no time zone reads no history and names why', async () => {
      const incidents = fixture('github-incidents.json') as { page: Record<string, unknown> };
      delete incidents.page.time_zone;
      // No history route: the strict fetch fake throws on any archive request.
      http.route(
        { match: `${GITHUB}/api/v2/incidents.json`, respond: () => Response.json(incidents) },
        {
          match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
          respond: json('github-scheduled-maintenances.json'),
        },
      );

      const { result, structured } = await call({
        vendor: 'github',
        filter: 'resolved',
        since: '2026-01-01',
        limit: 50,
      });

      expect(historyRequests()).toEqual([]);
      // All 50 v2 incidents are kept, on one page at limit 50.
      expect(result.total_returned).toBe(50);
      expect(structured.truncated).toBeUndefined();
      expect(structured.nextOffset).toBeUndefined();
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('time zone');
      expect(structured.notice).toContain('2026-01-01');
    });

    /** The archive's own Rails zone name is not IANA; a v2 page that sent one is named, not guessed. */
    it('a page whose time zone is not an IANA zone reads no history and names it', async () => {
      const incidents = fixture('github-incidents.json') as { page: Record<string, unknown> };
      incidents.page.time_zone = 'Pacific Time (US & Canada)';
      http.route(
        { match: `${GITHUB}/api/v2/incidents.json`, respond: () => Response.json(incidents) },
        {
          match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
          respond: json('github-scheduled-maintenances.json'),
        },
      );

      const { result, structured } = await call({
        vendor: 'github',
        filter: 'all',
        since: '2026-01-01',
        limit: 10,
      });

      expect(historyRequests()).toEqual([]);
      expect(result.incidents.every((i) => i.source === 'api')).toBe(true);
      expect(structured.upstreamCeiling).toBe(50);
      expect(structured.notice).toContain('"Pacific Time (US & Canada)"');
      expect(structured.notice).toContain('not a recognized zone');
    });

    /**
     * The 24-month floor bounds how far back the history archive is read, never which
     * records the live feeds return are kept (#69, #71). GitHub's maintenance list keeps
     * completed windows back years — this capture reaches 2018 — and the floor on this
     * clock is 2024-09-25.
     */
    describe('the 24-month history-archive floor', () => {
      /** Live capture of GitHub's scheduled-maintenances list, taken 2026-10-14. */
      const MAINTENANCES = 'github-scheduled-maintenances-20261014.json';
      /** Quarter start of history page `page`, counting back from page 1's 2026-07-01. */
      const quarterStart = (page: number) => {
        const quarter = 2026 * 4 + 2 - (page - 1);
        const month = String((quarter % 4) * 3 + 1).padStart(2, '0');
        return `${Math.floor(quarter / 4)}-${month}-01T00:00:00Z`;
      };

      /**
       * GitHub with the full maintenance capture. History pages 1–5 are recorded; pages
       * 6–9 (2025-04-01 back to 2024-07-01) are quarters with no records, so the walk
       * reaches the floor at page 9.
       */
      function routeGithubBeyondFloor(
        pages: Record<number, (req: Request) => Response | Promise<Response>> = {},
      ) {
        const ghInc = fixture('github-incidents.json') as StatuspageIncidentsResponse;
        http.route(
          { match: `${GITHUB}/api/v2/incidents.json`, respond: () => Response.json(ghInc) },
          {
            match: `${GITHUB}/api/v2/incidents/unresolved.json`,
            respond: () => Response.json({ page: ghInc.page, incidents: [] }),
          },
          { match: `${GITHUB}/api/v2/scheduled-maintenances.json`, respond: json(MAINTENANCES) },
        );
        for (let page = 1; page <= 9; page++) {
          http.route({
            match: historyPage(GITHUB, page),
            respond:
              pages[page] ??
              (page <= 5
                ? json(`github-history-p${page}.json`)
                : () => Response.json({ start_time: quarterStart(page), months: [] })),
          });
        }
      }

      it('an until older than the floor keeps the maintenances that started on or before it', async () => {
        routeGithubBeyondFloor();
        const result = await runToolContract(devopsGetIncidents, {
          vendor: 'github',
          until: '2023-01-01',
          limit: 50,
        });

        expect(result.isError).toBeFalsy();
        // until alone reads no archive.
        expect(historyRequests()).toEqual([]);
        const structured = result.structuredContent as {
          incidents: { id: string; name: string; impact: string; scheduled_for: string | null }[];
          notice?: string;
        };
        const ids = structured.incidents.map((i) => i.id);
        expect(ids).toContain('lpslbfcw2czs');
        expect(structured.incidents.find((i) => i.id === 'lpslbfcw2czs')).toMatchObject({
          name: 'GitHub Importer Maintenance',
          impact: 'maintenance',
          scheduled_for: '2022-10-27T15:00:00.000Z',
        });
        // Nothing after the until: the 2023-02-08 window and every v2 incident are out.
        expect(ids).not.toContain('53t2nlxs8016');
        expect(
          structured.incidents.every(
            (i) => Date.parse(i.scheduled_for ?? '') < Date.parse('2023-01-02T00:00:00Z'),
          ),
        ).toBe(true);
        expect(structured.notice ?? '').not.toMatch(/months back|read back to/);
        // since cannot reach a range that ends before the floor, so the ceiling keeps the
        // status page as the way to older incidents (#97).
        expect(structured.notice?.endsWith(pageCeiling(GITHUB))).toBe(true);
        const content = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        expect(content).toContain('GitHub Importer Maintenance');
      });

      it('an until before since is rejected as sent, even when both are older than the floor', async () => {
        for (const [since, until] of [
          ['2026-09-01', '2023-01-01'],
          ['2023-06-01', '2022-01-01'],
        ]) {
          http.reset();
          const result = await runToolContract(devopsGetIncidents, {
            vendor: 'github',
            since,
            until,
          });

          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.ValidationError,
              data: { reason: 'invalid_until' },
              message: expect.stringContaining(`until ${until} is before since ${since}`),
            },
          });
          expect(http.calls).toHaveLength(0);
        }
      });

      it('a since older than the floor filters by that since and reads the archive to the floor', async () => {
        routeGithubBeyondFloor();
        const args = { vendor: 'github', filter: 'all' as const, since: '2022-01-01', limit: 50 };
        const pages = await followNextOffset(await call(args), args, call, (p) => p.structured);
        const all = pages.flatMap((p) => p.result.incidents);
        const ids = all.map((i) => i.id);

        // One walk per call, each stopping at the quarter that holds the 2024-09-25 floor.
        expect(historyRequests().slice(0, 9)).toEqual(
          [1, 2, 3, 4, 5, 6, 7, 8, 9].map((p) => historyPage(GITHUB, p)),
        );
        expect(historyRequests()).toHaveLength(9 * pages.length);
        // Maintenance windows from 2022 are kept; the ones before since are not.
        expect(ids).toContain('lpslbfcw2czs');
        expect(ids).toContain('flf8c4lvch31');
        expect(ids).not.toContain('6gpzw3mdnkwj');
        // Archive records past the v2 ceiling are merged in as before (page 5, July 2025).
        expect(ids).toContain('x7gtw6r3x2s1');
        expect(new Set(ids).size).toBe(ids.length);
        // The archive reached its floor, so the v2 ceiling no longer bounds the result.
        expect(pages[0]!.structured.upstreamCeiling).toBeUndefined();

        const notice =
          'since 2022-01-01 is past the 24-month history-archive floor; the archive was read back to 2024-07-01, so incidents that started before that appear only where the status API still returns them.';
        for (const { structured } of pages) expect(structured.notice).toContain(notice);
        const contract = await runToolContract(devopsGetIncidents, args);
        const content = contract.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        expect(content.split(notice)).toHaveLength(2);
      });

      it('names the floor and how far the walk got when it stops short of the floor', async () => {
        routeGithubBeyondFloor({ 3: () => Response.json({ months: 'unavailable' }) });
        const { structured } = await call({
          vendor: 'github',
          filter: 'resolved',
          since: '2022-01-01',
          limit: 1,
        });

        expect(historyRequests()).toEqual([1, 2, 3].map((p) => historyPage(GITHUB, p)));
        expect(structured.notice).toContain(
          'since 2022-01-01 is past the 24-month history-archive floor; the archive is read back to 2024-09-25 at most',
        );
        expect(structured.notice).toContain(
          'The GitHub history archive was read back to 2026-04-01, not to 2024-09-25',
        );
        // The archive stopped short, so the v2 ceiling still bounds the result.
        expect(structured.upstreamCeiling).toBe(50);
      });

      it('an empty range older than the floor says the archive does not reach it', async () => {
        routeGithubBeyondFloor();
        const until = await call({ vendor: 'github', filter: 'resolved', until: '2023-01-01' });
        expect(until.result.total_returned).toBe(0);
        expect(until.structured.notice).toContain(
          'No incidents matching filter "resolved" for GitHub started on or before 2023-01-01: all 50 matches started after it.',
        );
        expect(until.structured.notice).toContain(
          "The status page's history archive is read back 24 months at most, to 2024-09-25, so since cannot reach incidents that started on or before 2023-01-01.",
        );
        expect(until.structured.notice).not.toContain('Add since');

        http.reset();
        routeGithubBeyondFloor();
        const range = await call({
          vendor: 'github',
          filter: 'resolved',
          since: '2022-01-01',
          until: '2023-01-01',
        });
        expect(range.result.total_returned).toBe(0);
        expect(range.structured.notice).toContain('started between 2022-01-01 and 2023-01-01; ');
        expect(range.structured.notice).toContain(
          'The history archive is read back to 2024-09-25 at most, so before that date only records the status API still returns are reachable.',
        );
      });
    });

    describe('since validation', () => {
      it.each(['active', 'scheduled'] as const)(
        'rejects since with filter %s before any request',
        async (filter) => {
          const result = await runToolContract(devopsGetIncidents, {
            vendor: 'github',
            filter,
            since: '2026-01-01',
          });

          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.ValidationError,
              message: expect.stringContaining(`"${filter}"`),
              data: {
                reason: 'invalid_since',
                recovery: { hint: expect.stringContaining('24 months') },
              },
            },
          });
          expect(http.calls).toHaveLength(0);
        },
      );

      /** GCP incidents either side of the 24-month floor, which is 2024-09-25 on this clock. */
      function routeGcpAroundFloor() {
        const incident = (id: string, begin: string) => ({
          id,
          external_desc: `Cloud Run errors ${id}`,
          begin,
          end: begin.replace('T10', 'T11'),
          severity: 'medium',
          updates: [],
          affected_products: [],
        });
        http.route({
          match: 'https://status.cloud.google.com/incidents.json',
          respond: () =>
            Response.json([
              incident('recent', '2026-09-20T10:00:00+00:00'),
              incident('after-floor', '2024-10-01T10:00:00+00:00'),
              incident('before-floor', '2024-09-20T10:00:00+00:00'),
            ]),
        });
      }
      /** The notice for a since earlier than before-floor, the oldest record above (#88). */
      const GCP_REACH = (since: string) =>
        `since ${since} is earlier than the oldest record Google Cloud's status feed returned, which starts on 2024-09-20. ` +
        'This tool reads no history archive for Google Cloud, so it cannot return incidents that started before then. ' +
        'See https://status.cloud.google.com for earlier history.';

      it('keeps a record older than the floor when since reaches it, on a backend with no archive (#69)', async () => {
        routeGcpAroundFloor();
        const result = await runToolContract(devopsGetIncidents, {
          vendor: 'gcp',
          filter: 'all',
          since: '2024-03-25',
        });

        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as {
          incidents: { id: string }[];
          notice?: string;
        };
        // The floor bounds the archive walk only, and this backend has no archive.
        expect(structured.incidents.map((i) => i.id)).toEqual([
          'recent',
          'after-floor',
          'before-floor',
        ]);
        // since predates the feed's oldest record, so the notice names where it starts (#88).
        expect(structured.notice).toBe(GCP_REACH('2024-03-25'));
      });

      it('filters an until older than the floor like any until (#69)', async () => {
        routeGcpAroundFloor();
        const { result, structured } = await call({
          vendor: 'gcp',
          filter: 'all',
          since: '2024-03-25',
          until: '2024-09-21',
        });

        expect(result.incidents.map((i) => i.id)).toEqual(['before-floor']);
        expect(structured.notice).toBe(GCP_REACH('2024-03-25'));
      });

      it('explains a range older than the floor that left nothing, on a backend with no archive (#69)', async () => {
        routeGcpAroundFloor();
        const result = await runToolContract(devopsGetIncidents, {
          vendor: 'gcp',
          since: '2024-03-01',
          until: '2024-09-01',
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          incidents: [],
          total_returned: 0,
          // No wider range reaches what the feed does not hold, so there is no "Widen the range" (#88).
          notice: `No incidents matching filter "all" for Google Cloud started between 2024-03-01 and 2024-09-01; 3 later matches were left out by until. ${GCP_REACH('2024-03-01')}`,
        });
      });

      it('no longer declares a 24-month rejection for since (#69)', () => {
        const entry = devopsGetIncidents.errors?.find((e) => e.reason === 'invalid_since');
        expect(entry?.when).toContain('"active" or "scheduled"');
        expect(entry?.when).not.toContain('24 months');
      });

      it('accepts a since exactly 24 months back', async () => {
        http.route({
          match: 'https://status.cloud.google.com/incidents.json',
          respond: () => Response.json([]),
        });
        const { result } = await call({ vendor: 'gcp', filter: 'resolved', since: '2024-09-25' });
        expect(result.total_returned).toBe(0);
      });

      it.each(['2025-13-01', '09/25/2025', '2025-9-1', 'last year'])(
        'rejects the malformed date %s at the schema',
        (since) => {
          const parsed = devopsGetIncidents.input.safeParse({ vendor: 'github', since });
          expect(parsed.success).toBe(false);
          // Rejected as a malformed value of the field, not as an unknown key.
          expect(parsed.error?.issues.map((i) => i.code)).not.toContain('unrecognized_keys');
          expect(parsed.error?.issues.every((i) => i.path[0] === 'since')).toBe(true);
        },
      );
    });

    /**
     * match and until narrow the matches before offset/limit, so the paging fields and
     * the offset guidance count the narrowed set (#71). The term reading itself is
     * pinned in tests/utils/word-match.test.ts; these prove the wiring.
     */
    describe('match and until (#71)', () => {
      const text = (content: Array<{ type: string; text?: string }>) =>
        content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

      it('keeps only September incidents with "actions" in the title or components, paging the narrowed set', async () => {
        routeGithub();
        const args = {
          vendor: 'github',
          since: '2026-09-01',
          until: '2026-09-30',
          match: 'actions',
          limit: 1,
        };
        const first = await call(args);

        // kzh5j0mt7qwc matches on its title, 0rn90wk115q9 on its Actions component.
        expect(first.result.incidents.map((i) => i.id)).toEqual(['kzh5j0mt7qwc']);
        expect(first.structured).toMatchObject({
          truncated: true,
          shown: 1,
          cap: 1,
          totalCount: 2,
          nextOffset: 1,
        });
        const second = await call({ ...args, offset: first.structured.nextOffset });
        expect(second.result.incidents.map((i) => i.id)).toEqual(['0rn90wk115q9']);
        expect(second.result.incidents[0]!.affected_components).toContain('Actions');
        expect(second.structured.nextOffset).toBeUndefined();

        const past = await call({ ...args, offset: 2 });
        expect(past.result.total_returned).toBe(0);
        expect(past.structured.notice).toContain(
          'filter "all" (since 2026-09-01, until 2026-09-30) with match "actions" matched 2 incidents',
        );
        expect(past.structured.notice).toContain('0–1');
      });

      it('matches an update-level component name word by word', async () => {
        routeTwilio();
        const { result } = await call({
          vendor: 'twilio',
          filter: 'resolved',
          match: 'sms long code',
        });

        const component = result.incidents.find((i) => i.id === '5hgmnkdyd1pl');
        // The title carries "SMS" only; "long" and "code" come from the component.
        expect(component?.name).toBe('SMS Delivery Failures from Twilio to Multiple Countries');
        expect(component?.affected_components).toContain(
          'CARRIER NETWORK - SMS Long Code, North America',
        );
        expect(result.incidents.map((i) => i.id).sort()).toEqual(
          ['5hgmnkdyd1pl', 'krkfwmsqnf4q', 'pcgzl5svjhkv', 'tnhtkwkxbyst', 'z6d582w9kh93'].sort(),
        );
        // No history archive without since.
        expect(historyRequests()).toEqual([]);
      });

      it('matches a history-archive record on its title', async () => {
        routeGithub();
        const { result } = await call({
          vendor: 'github',
          filter: 'resolved',
          since: '2026-07-01',
          match: 'Hosted-Runners',
        });

        expect(result.incidents).toEqual([
          expect.objectContaining({
            id: '20frdtvv3yg6',
            name: 'Disruption with actions hosted runners',
            source: 'history',
            affected_components: [],
          }),
        ]);

        // The offset guidance reads match back as its terms, a joined phrase kept whole (#95).
        const past = await call({
          vendor: 'github',
          filter: 'resolved',
          since: '2026-07-01',
          match: 'Hosted-Runners',
          offset: 1,
        });
        expect(past.structured.notice).toContain(
          'with match "hosted-runners" matched 1 incident for GitHub',
        );
      });

      it('returns the one day when until equals since', async () => {
        routeGithub();
        const { result } = await call({
          vendor: 'github',
          since: '2026-09-15',
          until: '2026-09-15',
        });

        expect(result.incidents.map((i) => i.id)).toEqual(['bk7zgdcq7s9t', 'qwdwmtqghpk5']);
      });

      it('until alone reads no history archive and points at since, once, when it left nothing', async () => {
        routeGithub();
        const result = await runToolContract(devopsGetIncidents, {
          vendor: 'github',
          filter: 'resolved',
          until: '2026-07-01',
        });

        expect(historyRequests()).toEqual([]);
        expect(result.isError).toBeFalsy();
        // The feed's own 50-record ceiling bounds what until could see, and its notice is the
        // one that names since (#97), so the range sentence does not name it again.
        const notice = `No incidents matching filter "resolved" for GitHub started on or before 2026-07-01: all 50 matches started after it. ${SINCE_CEILING}`;
        expect(result.structuredContent).toMatchObject({ incidents: [], notice });
        expect(notice.match(/since/g)).toHaveLength(1);
        expect(text(result.content).split(notice)).toHaveLength(2);
      });

      it('until alone on a vendor with no archive names where its feed starts, on both surfaces (#94)', async () => {
        http.route({
          match: 'https://status.cloud.google.com/incidents.json',
          respond: () =>
            Response.json([
              {
                id: 'gcp-1',
                external_desc: 'Cloud Run errors',
                begin: '2026-09-20T10:00:00+00:00',
                end: '2026-09-20T11:00:00+00:00',
                severity: 'medium',
                updates: [],
                affected_products: [],
              },
            ]),
        });
        const result = await runToolContract(devopsGetIncidents, {
          vendor: 'gcp',
          until: '2026-09-01',
        });

        // gcp-1 is the one record the feed returned, so its start is where the feed starts.
        const notice =
          'No incidents matching filter "all" for Google Cloud started on or before 2026-09-01: all 1 match started after it. ' +
          "The oldest record Google Cloud's status feed returned starts on 2026-09-20. This tool reads no history archive for Google Cloud, so it cannot return incidents that started before then. " +
          'See https://status.cloud.google.com for earlier history.';
        expect(result.structuredContent).toMatchObject({
          incidents: [],
          total_returned: 0,
          notice,
        });
        expect(text(result.content).split(notice)).toHaveLength(2);
      });

      it('names since and until separately when the range left nothing', async () => {
        routeGithub();
        const { result, structured } = await call({
          vendor: 'github',
          filter: 'resolved',
          since: '2026-09-25',
          until: '2026-09-25',
        });

        expect(result.total_returned).toBe(0);
        expect(structured.notice).toMatch(
          /^No incidents matching filter "resolved" for GitHub started between 2026-09-25 and 2026-09-25; \d+ earlier matches were left out by since\. Widen the range/,
        );
      });

      it('says match emptied the result, with the count it removed, on both surfaces', async () => {
        routeGithub();
        const result = await runToolContract(devopsGetIncidents, {
          vendor: 'github',
          filter: 'resolved',
          since: '2026-09-01',
          match: 'Quantum Teleporter',
        });

        // 13 September v2 incidents start on or after the floor; no archive-only record does.
        const notice =
          '13 incidents for GitHub matched filter "resolved" (since 2026-09-01), but none has every term of "quantum teleporter" in its title or affected components. ' +
          'Use fewer or broader terms, or omit match. History-archive records, and vendors that publish no components, match on title only.';
        expect(result.structuredContent).toMatchObject({ incidents: [], notice });
        expect(text(result.content).split(notice)).toHaveLength(2);
      });

      it('reads a blank match and until as unset, and rejects a match with no letter or digit', async () => {
        routeGithub();
        const { result } = await call({
          vendor: 'github',
          filter: 'resolved',
          match: ' ',
          until: '',
        });
        // The default limit, 10, with nothing narrowed out.
        expect(result.total_returned).toBe(10);
        expect(historyRequests()).toEqual([]);

        const parsed = devopsGetIncidents.input.safeParse({ vendor: 'github', match: '--/--' });
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues.map((i) => i.path[0])).toEqual(['match']);
      });

      describe('until validation', () => {
        it.each(['active', 'scheduled'] as const)(
          'rejects until with filter %s before any request',
          async (filter) => {
            const result = await runToolContract(devopsGetIncidents, {
              vendor: 'github',
              filter,
              until: '2026-09-01',
            });

            expect(result.isError).toBe(true);
            expect(result.structuredContent).toMatchObject({
              error: {
                code: JsonRpcErrorCode.ValidationError,
                message: expect.stringContaining(`"${filter}"`),
                data: {
                  reason: 'invalid_until',
                  recovery: { hint: expect.stringContaining('on or after since') },
                },
              },
            });
            expect(http.calls).toHaveLength(0);
          },
        );

        it('rejects an until before since before any request', async () => {
          const result = await runToolContract(devopsGetIncidents, {
            vendor: 'github',
            since: '2026-09-02',
            until: '2026-09-01',
          });

          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              data: { reason: 'invalid_until' },
              message: expect.stringContaining('until 2026-09-01 is before since 2026-09-02'),
            },
          });
          expect(http.calls).toHaveLength(0);
        });

        it('reads the feeds for an until more than 24 months back, and names the floor when it left nothing', async () => {
          routeGithub();
          const result = await runToolContract(devopsGetIncidents, {
            vendor: 'github',
            until: '2024-09-24',
          });

          expect(result.isError).toBeFalsy();
          expect(historyRequests()).toEqual([]);
          // The recorded maintenance list starts in 2025, so nothing here started that early.
          // The 50-record ceiling follows and names the status page, so the floor sentence
          // leaves the page to it: the result names it once (#97).
          const notice =
            'No incidents matching filter "all" for GitHub started on or before 2024-09-24: all 53 matches started after it. ' +
            "The status page's history archive is read back 24 months at most, to 2024-09-25, so since cannot reach incidents that started on or before 2024-09-24. " +
            pageCeiling(GITHUB);
          expect(result.structuredContent).toMatchObject({
            incidents: [],
            total_returned: 0,
            upstreamCeiling: 50,
            notice,
          });
          expect(notice.split(GITHUB)).toHaveLength(2);
          expect(text(result.content)).toContain('No incidents matched this filter.');
          expect(text(result.content).split(notice)).toHaveLength(2);
        });

        it.each(['2025-13-01', '09/25/2025', '2025-9-1', '2026-09-01T00:00:00Z'])(
          'rejects the malformed date %s at the schema',
          (until) => {
            const parsed = devopsGetIncidents.input.safeParse({ vendor: 'github', until });
            expect(parsed.success).toBe(false);
            expect(parsed.error?.issues.map((i) => i.code)).not.toContain('unrecognized_keys');
            expect(parsed.error?.issues.every((i) => i.path[0] === 'until')).toBe(true);
          },
        );
      });
    });

    describe('start-date range: the start compared and the feed it reaches', () => {
      const md = new MarkdownIt();
      /** The text a reader sees in each blockquote of content[], read back through a CommonMark parse. */
      function quotedText(content: Array<{ type: string; text?: string }>): string[] {
        const source = content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        const quoted: string[] = [];
        let depth = 0;
        for (const token of md.parse(source, {})) {
          if (token.type === 'blockquote_open') depth++;
          else if (token.type === 'blockquote_close') depth--;
          else if (depth > 0 && token.type === 'inline') {
            quoted.push(
              (token.children ?? [])
                .map((c) => (c.type === 'softbreak' || c.type === 'hardbreak' ? '\n' : c.content))
                .join(''),
            );
          }
        }
        return quoted;
      }

      const GCP_FEED = 'https://status.cloud.google.com/incidents.json';
      /** The recorded Google Cloud feed: four incidents, each `begin` earlier than its `created`. */
      const routeGcpFixture = () =>
        http.route({
          match: GCP_FEED,
          respond: () =>
            Response.json(
              JSON.parse(
                readFileSync(
                  new URL(
                    '../../../services/status-adapters/fixtures/gcp-incidents.json',
                    import.meta.url,
                  ),
                  'utf-8',
                ),
              ),
            ),
        });

      const GITHUB_PAGE = (fixture('github-incidents.json') as StatuspageIncidentsResponse).page;
      /** A v2 record with no updates; only its dates matter here. */
      const v2 = (
        id: string,
        created_at: string,
        started_at?: string | null,
        extra: Record<string, unknown> = {},
      ) => ({
        id,
        name: `Incident ${id}`,
        impact: 'minor',
        status: 'resolved',
        created_at,
        ...(started_at === undefined ? {} : { started_at }),
        resolved_at: null,
        monitoring_at: null,
        components: [],
        incident_updates: [],
        ...extra,
      });
      /** GitHub serving these v2 records, and one empty archive quarter holding every since below. */
      function routeGithubRecords(incidents: unknown[], maintenances: unknown[] = []) {
        http.route(
          {
            match: `${GITHUB}/api/v2/incidents.json`,
            respond: () => Response.json({ page: GITHUB_PAGE, incidents }),
          },
          {
            match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
            respond: () =>
              Response.json({ page: GITHUB_PAGE, scheduled_maintenances: maintenances }),
          },
          {
            match: historyPage(GITHUB, 1),
            respond: () => Response.json({ start_time: '2026-07-01T00:00:00Z', months: [] }),
          },
        );
      }
      const ids = async (args: Record<string, unknown>) =>
        (await call(args)).result.incidents.map((i) => i.id);
      const day = (vendor: string, date: string) => ids({ vendor, since: date, until: date });

      /**
       * since and until compare each record's start: scheduled_for for a maintenance
       * window, else the earlier of started_at and created_at that parse (#77). A
       * backdated Statuspage post and every Google Cloud incident carry the event time in
       * started_at; a retroactive Statuspage post carries it in created_at.
       */
      describe('the start since and until compare (#77)', () => {
        it('files a Google Cloud incident under the day it began, not the day it was posted', async () => {
          routeGcpFixture();

          // 3BvH3LVGcupoYqV6F4Nw began 2026-07-15T23:57Z and was posted 2026-07-16T03:30Z.
          expect(await day('gcp', '2026-07-15')).toEqual(['3BvH3LVGcupoYqV6F4Nw']);
          expect(await day('gcp', '2026-07-16')).toEqual([]);
          // 5fGQt4VbkDnr3Yp8PXPr began 2026-06-05, five days before it was posted.
          expect(await day('gcp', '2026-06-05')).toEqual(['5fGQt4VbkDnr3Yp8PXPr']);
          expect(await day('gcp', '2026-06-10')).toEqual([]);
        });

        it('files a backdated Statuspage incident under the day it started', async () => {
          // cloudflare jajp50huvxtz's shape: entered as started late on D, posted on D+1.
          routeGithubRecords([
            v2('backdated', '2026-08-11T01:50:23.037Z', '2026-08-10T23:25:00.000Z'),
          ]);

          expect(await day('github', '2026-08-10')).toEqual(['backdated']);
          expect(await day('github', '2026-08-11')).toEqual([]);
        });

        it('keeps a retroactive post on the day it was created', async () => {
          // github wms44hv62t3p: created 2026-08-21T14:00Z, started 2026-08-24T07:19Z.
          routeGithubRecords([
            v2('retroactive', '2026-08-21T14:00:00.000Z', '2026-08-24T07:19:22.991Z'),
          ]);

          expect(await day('github', '2026-08-21')).toEqual(['retroactive']);
          expect(await day('github', '2026-08-24')).toEqual([]);
        });

        it('filters a record with no parseable started_at on created_at', async () => {
          // new Date(null) is the epoch and Math.min(NaN, x) is NaN: neither may decide the start.
          routeGithubRecords([
            v2('null-start', '2026-08-15T12:00:00Z', null),
            v2('no-start', '2026-08-15T11:00:00Z'),
            v2('blank-start', '2026-08-15T10:00:00Z', ''),
            v2('garbled-start', '2026-08-15T09:00:00Z', 'not a date'),
          ]);
          const all = ['null-start', 'no-start', 'blank-start', 'garbled-start'];

          expect(await day('github', '2026-08-15')).toEqual(all);
          expect(await ids({ vendor: 'github', since: '2026-08-16' })).toEqual([]);
          expect(await ids({ vendor: 'github', since: '2026-08-01', until: '2026-08-14' })).toEqual(
            [],
          );
        });

        it('keeps a maintenance window on its scheduled start, not the earlier dates it was posted on', async () => {
          routeGithubRecords(
            [],
            [
              v2('window', '2026-08-01T10:00:00Z', '2026-08-01T10:00:00Z', {
                impact: 'maintenance',
                status: 'completed',
                scheduled_for: '2026-08-20T02:00:00Z',
                scheduled_until: '2026-08-20T04:00:00Z',
              }),
            ],
          );

          expect(await day('github', '2026-08-20')).toEqual(['window']);
          expect(await day('github', '2026-08-01')).toEqual([]);
        });

        it('still sorts by created_at and pages the admitted records by it', async () => {
          routeGithubRecords([
            v2('plain', '2026-08-11T00:30:00Z', '2026-08-11T00:30:00Z'),
            v2('backdated', '2026-08-11T01:50:00Z', '2026-08-10T23:25:00Z'),
          ]);
          const args = { vendor: 'github', since: '2026-08-10', until: '2026-08-10', limit: 1 };

          // Only the backdated record started on the 10th.
          const first = await call(args);
          expect(first.result.incidents.map((i) => i.id)).toEqual(['backdated']);
          expect(first.structured.nextOffset).toBeUndefined();

          // Across both days, newest created_at first, though plain started later.
          const both = { ...args, until: '2026-08-11' };
          const page1 = await call(both);
          expect(page1.result.incidents.map((i) => i.id)).toEqual(['backdated']);
          expect(page1.structured).toMatchObject({ totalCount: 2, nextOffset: 1 });
          const page2 = await call({ ...both, offset: 1 });
          expect(page2.result.incidents.map((i) => i.id)).toEqual(['plain']);
          expect(page2.structured.nextOffset).toBeUndefined();
        });

        it('counts what since and until left out on the same start, on both surfaces', async () => {
          routeGithubRecords([v2('backdated', '2026-08-11T01:50:00Z', '2026-08-10T23:25:00Z')]);

          const result = await runToolContract(devopsGetIncidents, {
            vendor: 'github',
            since: '2026-08-11',
            until: '2026-08-11',
          });

          const notice =
            'No incidents matching filter "all" for GitHub started between 2026-08-11 and 2026-08-11; 1 earlier match was left out by since. ' +
            'Widen the range, or omit since and until for the most recent incidents regardless of date.';
          expect(result.structuredContent).toMatchObject({
            incidents: [],
            total_returned: 0,
            notice,
          });
          expect(quotedText(result.content)).toEqual([notice]);
        });
      });

      /**
       * A feed with no history archive behind it serves a recent window, so a since
       * earlier than its oldest record asks for incidents this tool cannot return (#88).
       * The date is that record's start, as since compares it.
       */
      describe('a since earlier than a windowed feed reaches (#88)', () => {
        const reach = (since: string, name: string, date: string, url?: string) =>
          `since ${since} is earlier than the oldest record ${name}'s status feed returned, which starts on ${date}. ` +
          `This tool reads no history archive for ${name}, so it cannot return incidents that started before then.` +
          (url === undefined ? '' : ` See ${url} for earlier history.`);
        const GCP_URL = 'https://status.cloud.google.com';

        it('names the oldest start on every page of a populated result', async () => {
          routeGcpFixture();
          const args = { vendor: 'gcp', since: '2026-01-01', limit: 3 };

          // The fixture's oldest record, 41E5S3mkTGDfkZuJZH5k, began 2026-02-27T12:37Z.
          const sentence = reach('2026-01-01', 'Google Cloud', '2026-02-27', GCP_URL);
          type Page = { incidents: { id: string }[]; nextOffset?: number; notice: string };
          const pages = await followNextOffset(
            await runToolContract(devopsGetIncidents, { ...args, offset: 0 }),
            args,
            (a) => runToolContract(devopsGetIncidents, a as never),
            (result) => result.structuredContent as Page,
          );
          const seen: string[] = [];
          for (const result of pages) {
            const structured = result.structuredContent as Page;
            seen.push(...structured.incidents.map((i) => i.id));
            expect(structured.notice.endsWith(sentence)).toBe(true);
            expect(quotedText(result.content).at(-1)).toBe(structured.notice);
          }
          // limit 3 splits these records across pages; each page says it.
          expect(pages.length).toBeGreaterThan(1);
          expect(seen).toHaveLength(4);
          expect(seen.at(-1)).toBe('41E5S3mkTGDfkZuJZH5k');

          const past = await call({ ...args, offset: 99 });
          expect(past.structured.notice).toBe(
            'offset 99 is past the end of this result: filter "all" (since 2026-01-01) matched 4 incidents for Google Cloud, so the valid offsets are 0–3. ' +
              `Call again with a lower offset. ${sentence}`,
          );
        });

        it('adds nothing when since is on or after that date', async () => {
          routeGcpFixture();
          const args = { vendor: 'gcp', since: '2026-02-27', limit: 50 };

          const pages = await followNextOffset(
            await call({ ...args, offset: 0 }),
            args,
            call,
            (p) => p.structured,
          );
          const notices = pages.map((p) => p.structured.notice);
          expect(notices.at(-1)).toBeUndefined();
          for (const notice of notices) expect(notice ?? '').not.toContain('is earlier than');
        });

        it('replaces "Widen the range" when the whole range is older than the feed, on both surfaces', async () => {
          http.route({
            match: 'https://status.slack.com/api/v2.0.0/history',
            respond: () =>
              Response.json(
                JSON.parse(
                  readFileSync(
                    new URL(
                      '../../../services/status-adapters/fixtures/slack-history.json',
                      import.meta.url,
                    ),
                    'utf-8',
                  ),
                ),
              ),
          });

          const result = await runToolContract(devopsGetIncidents, {
            vendor: 'slack',
            since: '2025-03-01',
            until: '2025-03-31',
          });

          // The fixture's oldest record was created 2026-06-16T08:50:09-07:00.
          const notice =
            'No incidents matching filter "all" for Slack started between 2025-03-01 and 2025-03-31; 3 later matches were left out by until. ' +
            reach('2025-03-01', 'Slack', '2026-06-16', 'https://status.slack.com');
          expect(result.structuredContent).toMatchObject({
            incidents: [],
            total_returned: 0,
            notice,
          });
          expect(quotedText(result.content)).toEqual([notice]);
        });

        it('reads the maintenance list under "all" only, and leaves the page pointer to the ceiling notice', async () => {
          const TWILIO_SUMMARY = JSON.parse(
            readFileSync(
              new URL(
                '../../../services/status-adapters/fixtures/statuspage-twilio-summary.json',
                import.meta.url,
              ),
              'utf-8',
            ),
          ) as { components: Array<{ id: string; name: string }> };
          const smtp = TWILIO_SUMMARY.components.find((c) => c.name === 'SMTP')!;
          type Records = Array<{ id: string; components: unknown[] }>;
          const feed = fixture('twilio-incidents.json') as { incidents: Records };
          // rn73nh540rz6 started 2026-09-23T12:34:37-07:00.
          feed.incidents[3] = { ...feed.incidents[3]!, components: [smtp] };
          const maintenances = fixture('twilio-scheduled-maintenances.json') as {
            scheduled_maintenances: Records;
          };
          // bn6yyz65wk75 is moved to 2026-09-09T18:00-07:00, 2026-09-10 in UTC — before the
          // oldest record of Twilio's whole feed, g88dj9p99bqh, which began 2026-09-16 in UTC.
          maintenances.scheduled_maintenances = maintenances.scheduled_maintenances.map((m) =>
            m.id === 'bn6yyz65wk75'
              ? { ...m, components: [smtp], scheduled_for: '2026-09-09T18:00:00.000-07:00' }
              : m,
          );
          const page = (fixture('twilio-incidents.json') as StatuspageIncidentsResponse).page;
          http.route(
            {
              match: `${TWILIO}/api/v2/summary.json`,
              respond: () => Response.json(TWILIO_SUMMARY),
            },
            { match: `${TWILIO}/api/v2/incidents.json`, respond: () => Response.json(feed) },
            {
              match: `${TWILIO}/api/v2/incidents/unresolved.json`,
              respond: () => Response.json({ page, incidents: [] }),
            },
            {
              match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
              respond: () => Response.json(maintenances),
            },
          );
          const ceiling =
            "The vendor's status API returns at most 50 incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable through this tool at any offset. " +
            'See https://status.twilio.com for the older history.';

          const all = await call({ vendor: 'sendgrid', filter: 'all', since: '2026-01-01' });
          expect(all.result.incidents.map((i) => i.id)).toEqual(['rn73nh540rz6', 'bn6yyz65wk75']);
          expect(all.structured.notice).toBe(
            `${ceiling} ${reach('2026-01-01', 'SendGrid', '2026-09-10')}`,
          );

          // The reach is the shared feed's, not the oldest SendGrid record's (2026-09-23):
          // a SendGrid incident from 2026-09-16 on would have been in what Twilio returned.
          const resolved = await call({
            vendor: 'sendgrid',
            filter: 'resolved',
            since: '2026-01-01',
          });
          expect(
            resolved.structured.notice?.endsWith(reach('2026-01-01', 'SendGrid', '2026-09-16')),
          ).toBe(true);
          expect(historyRequests()).toEqual([]);
        });

        it('says nothing on redis-cloud, whose payload is its whole history', async () => {
          http.route({
            match: 'https://status.redis.io/data/payload.json',
            respond: () =>
              Response.json(
                JSON.parse(
                  readFileSync(
                    new URL(
                      '../../../services/status-adapters/fixtures/firehydrant-redis.json',
                      import.meta.url,
                    ),
                    'utf-8',
                  ),
                ),
              ),
          });

          // The payload's oldest incident started 2026-01-08, after since.
          const { result, structured } = await call({ vendor: 'redis-cloud', since: '2025-01-01' });
          expect(result.total_returned).toBeGreaterThan(0);
          expect(structured.notice).toBeUndefined();
        });

        it('names no date when the feed returned no record', async () => {
          http.route({ match: GCP_FEED, respond: () => Response.json([]) });

          const { structured } = await call({ vendor: 'gcp', since: '2025-01-01' });
          expect(structured.notice).toBe(
            'Google Cloud currently lists no incidents and no maintenance windows at all. Filter "all" already spans everything its status feed publishes, so the narrower filters have nothing to return either. ' +
              `See ${GCP_URL} to confirm on the vendor's own status page.`,
          );
        });
      });

      /**
       * until with no since leaves the range open below, so on a recent-window feed with no
       * history archive it always reaches past the oldest record the feed returned: the
       * notice names that record's start, on populated and empty results alike (#94). A feed
       * that carries its page's whole history names where that history starts only when an
       * empty range ends before it, since set or not.
       */
      describe('an until with no since, and where a whole-history feed starts (#94)', () => {
        const GCP_URL = 'https://status.cloud.google.com';
        const REDIS_URL = 'https://status.redis.io';
        const start = (name: string, date: string, url?: string) =>
          `The oldest record ${name}'s status feed returned starts on ${date}. This tool reads no history archive for ${name}, so it cannot return incidents that started before then.${url === undefined ? '' : ` See ${url} for earlier history.`}`;
        const whole = (name: string, date: string) =>
          `${name}'s status feed carries its status page's whole history, which starts on ${date}; the page publishes nothing older.`;

        type RedisPayload = {
          incidents: Array<{ id: string; timestamps: Record<string, string> }>;
        };
        /** The recorded Redis Cloud payload: three incidents and one maintenance window, the oldest begun 2026-01-08. */
        function routeRedis(edit: (payload: RedisPayload) => void = () => {}) {
          const payload = JSON.parse(
            readFileSync(
              new URL(
                '../../../services/status-adapters/fixtures/firehydrant-redis.json',
                import.meta.url,
              ),
              'utf-8',
            ),
          ) as RedisPayload;
          edit(payload);
          http.route({
            match: `${REDIS_URL}/data/payload.json`,
            respond: () => Response.json(payload),
          });
        }
        const OLDEST_REDIS = 'c41455be-535b-4bdf-8194-97305b6a03d5';

        it('names the oldest start on a populated result, on both surfaces', async () => {
          routeGcpFixture();
          const result = await runToolContract(devopsGetIncidents, {
            vendor: 'gcp',
            until: '2026-03-01',
          });

          const structured = result.structuredContent as {
            incidents: { id: string }[];
            notice?: string;
          };
          // 41E5S3mkTGDfkZuJZH5k, begun 2026-02-27T12:37Z, is the one record on or before until.
          expect(structured.incidents.map((i) => i.id)).toEqual(['41E5S3mkTGDfkZuJZH5k']);
          expect(structured.notice).toBe(start('Google Cloud', '2026-02-27', GCP_URL));
          expect(quotedText(result.content).at(-1)).toBe(structured.notice);
        });

        it('names the status page once where the ceiling notice already does (sendgrid)', async () => {
          const summary = JSON.parse(
            readFileSync(
              new URL(
                '../../../services/status-adapters/fixtures/statuspage-twilio-summary.json',
                import.meta.url,
              ),
              'utf-8',
            ),
          ) as { components: Array<{ id: string; name: string }> };
          const smtp = summary.components.find((c) => c.name === 'SMTP')!;
          const feed = fixture('twilio-incidents.json') as {
            incidents: Array<{ id: string; components: unknown[] }>;
          };
          // rn73nh540rz6 started 2026-09-23; Twilio's whole feed starts at g88dj9p99bqh, 2026-09-16.
          feed.incidents[3] = { ...feed.incidents[3]!, components: [smtp] };
          const page = (fixture('twilio-incidents.json') as StatuspageIncidentsResponse).page;
          const route = () =>
            http.route(
              { match: `${TWILIO}/api/v2/summary.json`, respond: () => Response.json(summary) },
              { match: `${TWILIO}/api/v2/incidents.json`, respond: () => Response.json(feed) },
              {
                match: `${TWILIO}/api/v2/incidents/unresolved.json`,
                respond: () => Response.json({ page, incidents: [] }),
              },
              {
                match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
                respond: json('twilio-scheduled-maintenances.json'),
              },
            );

          route();
          const empty = await runToolContract(devopsGetIncidents, {
            vendor: 'sendgrid',
            until: '2000-01-01',
          });
          const notice = `No incidents matching filter "all" for SendGrid started on or before 2000-01-01: all 1 match started after it. ${pageCeiling(TWILIO)} ${start('SendGrid', '2026-09-16')}`;
          expect(empty.structuredContent).toMatchObject({
            incidents: [],
            upstreamCeiling: 50,
            notice,
          });
          expect(notice.split(TWILIO)).toHaveLength(2);
          expect(quotedText(empty.content)).toEqual([notice]);

          http.reset();
          route();
          const populated = await call({ vendor: 'sendgrid', until: '2026-10-01' });
          expect(populated.result.incidents.map((i) => i.id)).toEqual(['rn73nh540rz6']);
          expect(populated.structured.notice).toBe(
            `${pageCeiling(TWILIO)} ${start('SendGrid', '2026-09-16')}`,
          );
        });

        it('names where a whole-history feed starts when an empty range ends before it, since set or not', async () => {
          routeRedis();
          const untilOnly = await runToolContract(devopsGetIncidents, {
            vendor: 'redis-cloud',
            until: '2026-01-07',
          });
          const notice = `No incidents matching filter "all" for Redis Cloud started on or before 2026-01-07: all 4 matches started after it. ${whole('Redis Cloud', '2026-01-08')}`;
          expect(untilOnly.structuredContent).toMatchObject({ incidents: [], notice });
          expect(quotedText(untilOnly.content)).toEqual([notice]);
          expect(notice).not.toContain(REDIS_URL);

          // Nothing older than the history exists, so there is no "Widen the range" either.
          const range = await call({
            vendor: 'redis-cloud',
            since: '2025-01-01',
            until: '2025-06-30',
          });
          expect(range.structured.notice).toBe(
            `No incidents matching filter "all" for Redis Cloud started between 2025-01-01 and 2025-06-30; 4 later matches were left out by until. ${whole('Redis Cloud', '2026-01-08')}`,
          );
        });

        it('adds nothing on a whole-history feed when the range reaches where it starts', async () => {
          routeRedis();
          // A populated result: until on the day the history starts.
          const populated = await call({ vendor: 'redis-cloud', until: '2026-01-08' });
          expect(populated.result.incidents.map((i) => i.id)).toEqual([OLDEST_REDIS]);
          expect(populated.structured.notice).toBeUndefined();

          // An empty range inside the history keeps its advice to widen it.
          const gap = await call({
            vendor: 'redis-cloud',
            since: '2026-01-09',
            until: '2026-01-10',
          });
          expect(gap.structured.notice).toBe(
            'No incidents matching filter "all" for Redis Cloud started between 2026-01-09 and 2026-01-10; 1 earlier match was left out by since and 3 later matches were left out by until. ' +
              'Widen the range, or omit since and until for the most recent incidents regardless of date.',
          );

          // An until-only range that the filter, not the history, emptied: the records on or
          // before it are open, so filter "resolved" left them out. The page shows nothing more.
          http.reset();
          routeRedis((payload) => {
            const oldest = payload.incidents.find((i) => i.id === OLDEST_REDIS)!;
            delete oldest.timestamps.resolved;
          });
          const filtered = await call({
            vendor: 'redis-cloud',
            filter: 'resolved',
            until: '2026-02-01',
          });
          expect(filtered.structured.notice).toBe(
            'No incidents matching filter "resolved" for Redis Cloud started on or before 2026-02-01: all 2 matches started after it.',
          );
        });

        /**
         * The wording follows the feed's wholeHistory capability, never the vendor or its
         * api_type: a recent-window backend answered as whole-history gets the whole-history
         * wording, and a whole-history backend answered as a recent window gets the window's.
         */
        it("keys the wording on the feed's wholeHistory capability, not on the vendor", async () => {
          const answerWith = (wholeHistory: boolean) =>
            vi.mocked(vendorHistory).mockImplementationOnce((vendor) => ({
              ...backendHistory(vendor.api_type),
              wholeHistory,
            }));

          routeGcpFixture();
          answerWith(true);
          const gcpEmpty = await call({ vendor: 'gcp', until: '2026-01-15' });
          expect(gcpEmpty.structured.notice).toBe(
            `No incidents matching filter "all" for Google Cloud started on or before 2026-01-15: all 4 matches started after it. ${whole('Google Cloud', '2026-02-27')}`,
          );
          answerWith(true);
          const gcpPopulated = await call({ vendor: 'gcp', until: '2026-03-01' });
          expect(gcpPopulated.result.total_returned).toBe(1);
          expect(gcpPopulated.structured.notice).toBeUndefined();

          routeRedis();
          answerWith(false);
          const redis = await call({ vendor: 'redis-cloud', until: '2026-01-07' });
          expect(redis.structured.notice).toBe(
            `No incidents matching filter "all" for Redis Cloud started on or before 2026-01-07: all 4 matches started after it. ${start('Redis Cloud', '2026-01-08', REDIS_URL)}`,
          );
        });
      });
    });
  });

  /**
   * After an empty `active`, a wider filter can only return more when the backend's
   * feed can carry something `active` excludes — a resolved incident or a maintenance
   * window. Each row runs that backend's real adapter down to the fetch fake, serving
   * a feed with nothing open (#57).
   */
  describe('empty filter: "active" on every backend (#57)', () => {
    const http = createFetchMock();
    const AZURE_FEED = 'https://rssfeed.azure.status.microsoft/en-us/status/feed/';
    const emptyAzureFeed = readFileSync(
      new URL('../../../services/status-adapters/fixtures/azure-feed-empty.xml', import.meta.url),
      'utf-8',
    );

    beforeEach(async () => {
      http.reset();
      http.install();
      await useRealStatuspageService();
      const aws = await import('@/services/status-adapters/aws-adapter.js');
      const actual = await vi.importActual<typeof aws>('@/services/status-adapters/aws-adapter.js');
      vi.mocked(aws.fetchAwsIncidents).mockImplementation(actual.fetchAwsIncidents);
    });

    afterEach(async () => {
      http.restore();
      const aws = await import('@/services/status-adapters/aws-adapter.js');
      vi.mocked(aws.fetchAwsIncidents).mockReset();
    });

    /**
     * Every feed here lists no incident at all, so neither `all` nor `resolved` can return
     * more than `active` did; only `scheduled`, which reads the maintenance feed, can (#101).
     */
    const scheduledOnly = (name: string) =>
      `${name} currently lists no incidents. Try filter: "scheduled" for its maintenance windows.`;
    const noFilter = (name: string, url: string) =>
      `${name} currently lists no incidents. See ${url} to confirm on the vendor's own status page.`;

    it.each([
      {
        backend: 'statuspage',
        vendor: 'github',
        feed: 'https://www.githubstatus.com/api/v2/incidents/unresolved.json',
        body: () => Response.json({ ...RESOLVED_INCIDENT, incidents: [] }),
        notice:
          'No incidents matched filter "active" for GitHub. Try filter: "all" or "resolved" or "scheduled".',
      },
      {
        backend: 'statusio',
        vendor: 'gitlab',
        feed: 'https://status-api.hostedstatus.com/1.0/status/5b36dc6502d06804c08349f7',
        body: () => Response.json({ result: { status_overall: {}, status: [] } }),
        notice: scheduledOnly('GitLab'),
      },
      {
        backend: 'gcp',
        vendor: 'gcp',
        feed: 'https://status.cloud.google.com/incidents.json',
        body: () => Response.json([]),
        notice: noFilter('Google Cloud', 'https://status.cloud.google.com'),
      },
      {
        backend: 'aws',
        vendor: 'aws',
        feed: 'https://health.aws.amazon.com/public/currentevents',
        body: () => new Response(Buffer.from('[]', 'utf16le')),
        notice: noFilter('Amazon Web Services', 'https://health.aws.amazon.com'),
      },
      {
        backend: 'slack',
        vendor: 'slack',
        feed: 'https://status.slack.com/api/v2.0.0/history',
        body: () => Response.json([]),
        notice: noFilter('Slack', 'https://status.slack.com'),
      },
      {
        backend: 'firehydrant',
        vendor: 'redis-cloud',
        feed: 'https://status.redis.io/data/payload.json',
        body: () => Response.json({ incidents: [], components: [] }),
        notice: scheduledOnly('Redis Cloud'),
      },
      {
        backend: 'datadog',
        vendor: 'datadog',
        feed: 'https://status.datadoghq.com/config.json',
        body: () => Response.json({ components: [], incidents: [], maintenances: null }),
        notice: scheduledOnly('Datadog US1'),
      },
      {
        backend: 'azure',
        vendor: 'azure',
        feed: AZURE_FEED,
        body: () => new Response(emptyAzureFeed),
        notice:
          "Microsoft Azure currently lists no open incidents. Its status feed publishes only currently-open events and keeps no resolved history or maintenance windows, so no other filter can return more. See https://azure.status.microsoft/en-us/status/ to confirm on the vendor's own status page.",
      },
    ])('$backend ($vendor)', async ({ vendor, feed, body, notice }) => {
      http.route({ match: feed, respond: body });

      const result = await runToolContract(devopsGetIncidents, { vendor, filter: 'active' });

      expect(result.isError).toBeFalsy();
      // The incident feed is the only request: filter "active" never reads maintenance.
      expect(http.calls.map((c) => c.request.url)).toEqual([feed]);
      expect(result.structuredContent).toMatchObject({
        vendor,
        incidents: [],
        total_returned: 0,
        notice,
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('No incidents matched this filter.');
      expect(text.split(notice)).toHaveLength(2);
    });

    it('offers no retry on a backend where no other filter can hold more than "active"', async () => {
      http.route({ match: AZURE_FEED, respond: () => new Response(emptyAzureFeed) });

      const result = await runToolContract(devopsGetIncidents, {
        vendor: 'azure',
        filter: 'active',
      });

      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      const { notice } = result.structuredContent as { notice: string };
      for (const surface of [notice, text]) {
        expect(surface).not.toContain('Try filter');
        expect(surface).not.toMatch(/"all"|"resolved"|"scheduled"|"active"/);
      }
    });
  });

  /**
   * limit is the only page boundary, and updates selects how much of each incident's
   * timeline a page carries (#83, which retires the byte budget of #58). The heavy pages
   * are the circleci, gcp, and aws captures from 2026-10-14, re-expressed as the
   * Statuspage feed shape every adapter normalizes to.
   */
  describe('update selector and paging (#83)', () => {
    type Feed = StatuspageIncidentsResponse & {
      scheduled_maintenances?: StatuspageIncidentsResponse['incidents'];
    };
    type Incident = StatuspageIncidentsResponse['incidents'][number];
    type Payload = {
      incidents: Array<{
        id: string;
        updates: { status: string; body: string; created_at: string }[];
        update_count: number;
        affected_components: string[];
        source: string;
      }>;
      total_returned: number;
      truncated?: boolean;
      shown?: number;
      cap?: number;
      totalCount?: number;
      nextOffset?: number;
      upstreamCeiling?: number;
      notice?: string;
    };

    const heavy = (vendor: string) =>
      JSON.parse(
        readFileSync(
          new URL(`./fixtures/incidents-heavy-${vendor}.json`, import.meta.url),
          'utf-8',
        ),
      ) as Feed;

    async function serve(feed: Feed) {
      const {
        _mockFetchIncidents,
        _mockFetchUnresolvedIncidents,
        _mockFetchScheduledMaintenances,
        _mockFetchUpcomingScheduledMaintenances,
        _mockFetchActiveScheduledMaintenances,
      } = (await import('@/services/statuspage/statuspage-service.js')) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchUnresolvedIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
        _mockFetchUpcomingScheduledMaintenances: ReturnType<typeof vi.fn>;
        _mockFetchActiveScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({
        data: { page: feed.page, incidents: feed.incidents },
        cached: false,
      });
      _mockFetchUnresolvedIncidents.mockResolvedValue({
        data: { page: feed.page, incidents: [] },
        cached: false,
      });
      _mockFetchScheduledMaintenances.mockResolvedValue({
        data: { page: feed.page, scheduled_maintenances: feed.scheduled_maintenances ?? [] },
        cached: false,
      });
      _mockFetchUpcomingScheduledMaintenances.mockResolvedValue({
        data: { page: feed.page, scheduled_maintenances: [] },
        cached: false,
      });
      _mockFetchActiveScheduledMaintenances.mockResolvedValue({
        data: { page: feed.page, scheduled_maintenances: [] },
        cached: false,
      });
    }

    /** One call through the production contract, with each surface's size as received. */
    async function call(args: Record<string, unknown>) {
      const result = await runToolContract(devopsGetIncidents, args as never);
      expect(result.isError).toBeFalsy();
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      return {
        payload: result.structuredContent as Payload,
        text,
        structuredBytes: Buffer.byteLength(JSON.stringify(result.structuredContent)),
        contentBytes: Buffer.byteLength(text),
      };
    }

    /** Every page from `offset` 0 on, walked by nextOffset. */
    async function walk(args: { limit: number } & Record<string, unknown>) {
      return followNextOffset(await call(args), args, call, (p) => p.payload);
    }

    /** The order the tool lists a feed in at filter "all": newest first across both lists. */
    const listed = (feed: Feed) =>
      [...feed.incidents, ...(feed.scheduled_maintenances ?? [])]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
        .map((i) => i.id);

    /** Each record's update times, oldest first, by id. */
    const timelines = (feed: Feed) =>
      new Map(
        [...feed.incidents, ...(feed.scheduled_maintenances ?? [])].map((i) => [
          i.id,
          i.incident_updates.map((u) => u.created_at).sort((a, b) => Date.parse(a) - Date.parse(b)),
        ]),
      );

    /**
     * The circleci capture twice over, the copy two years older under its own ids: 100
     * matches, as the live feed lists (50 incidents and 50 maintenance windows).
     */
    function doubled(feed: Feed): Feed {
      const older = (i: Incident): Incident => ({
        ...i,
        id: `${i.id}-older`,
        created_at: new Date(Date.parse(i.created_at) - 730 * 86_400_000).toISOString(),
      });
      const maintenances = feed.scheduled_maintenances ?? [];
      return {
        ...feed,
        incidents: [...feed.incidents, ...feed.incidents.map(older)],
        scheduled_maintenances: [...maintenances, ...maintenances.map(older)],
      };
    }

    /** The paging sentence, byte for byte as the notice opens with it. */
    const paging = (from: number, to: number, of: number) =>
      `Showing incidents ${from}–${to} of ${of}. Call again with offset: ${to} for the next page, or narrow with filter, since, until, or match.`;

    it('returns the recorded gcp page whole at limit 50, each incident with its newest update', async () => {
      const feed = heavy('gcp');
      await serve(feed);
      const { payload } = await call({ vendor: 'circleci', limit: 50 });

      expect(payload.incidents.map((i) => i.id)).toEqual(listed(feed));
      expect(payload.total_returned).toBe(7);
      for (const field of ['truncated', 'shown', 'cap', 'totalCount', 'nextOffset', 'notice']) {
        expect(payload).not.toHaveProperty(field);
      }
      const times = timelines(feed);
      for (const inc of payload.incidents) {
        const timeline = times.get(inc.id)!;
        expect(timeline.length).toBeGreaterThan(1);
        expect(inc.update_count).toBe(timeline.length);
        expect(inc.updates.map((u) => u.created_at)).toEqual([timeline.at(-1)]);
      }
    });

    it('serves 50 whole incidents of a 100-match feed at limit 50, the paging fields counting them', async () => {
      const feed = doubled(heavy('circleci'));
      await serve(feed);
      const page = await call({ vendor: 'circleci', limit: 50 });
      const { payload } = page;

      expect(payload.incidents.map((i) => i.id)).toEqual(listed(feed).slice(0, 50));
      expect(payload).toMatchObject({
        total_returned: 50,
        truncated: true,
        shown: 50,
        cap: 50,
        totalCount: 100,
        nextOffset: 50,
        upstreamCeiling: 50,
      });
      const opening = `${paging(1, 50, 100)} The vendor's status API`;
      expect(payload.notice!.startsWith(opening)).toBe(true);
      // No byte bound ends the page early: it holds all 50, past the 64,000 bytes #58 stopped at.
      expect(page.structuredBytes).toBeGreaterThan(64_000);
      expect(page.contentBytes).toBeGreaterThan(64_000);
    });

    it.each([
      [50, [50, 50]],
      [30, [30, 30, 30, 10]],
    ])('walks a 100-match feed at limit %i, each match once', async (limit, sizes) => {
      const feed = doubled(heavy('circleci'));
      await serve(feed);
      const pages = await walk({ vendor: 'circleci', limit });

      expect(pages.map((p) => p.payload.total_returned)).toEqual(sizes);
      expect(pages.map((p) => p.payload.nextOffset)).toEqual([
        ...sizes.slice(0, -1).map((_, n) => (n + 1) * limit),
        undefined,
      ]);
      expect(pages.flatMap((p) => p.payload.incidents.map((i) => i.id))).toEqual(listed(feed));
    });

    it.each(['circleci', 'gcp'])(
      'returns every update of the recorded %s page oldest first under updates "all"',
      async (capture) => {
        const feed = heavy(capture);
        await serve(feed);
        const page = await call({ vendor: 'circleci', limit: 50, updates: 'all' });

        expect(page.payload.incidents.map((i) => i.id)).toEqual(listed(feed));
        expect(page.payload).not.toHaveProperty('truncated');
        const times = timelines(feed);
        for (const inc of page.payload.incidents) {
          expect(inc.update_count).toBe(inc.updates.length);
          expect(inc.updates.map((u) => u.created_at)).toEqual(times.get(inc.id));
        }
        // Whole at limit 50: well past the 64,000 bytes #58 cut these captures to.
        expect(page.structuredBytes).toBeGreaterThan(128_000);
      },
    );

    it('keeps the recorded aws components, named on each oldest update, under updates "latest"', async () => {
      const { fetchAwsIncidents } = await import('@/services/status-adapters/aws-adapter.js');
      const feed = heavy('aws');
      vi.mocked(fetchAwsIncidents).mockResolvedValue({ data: feed, cached: false });
      try {
        const { payload } = await call({ vendor: 'aws', limit: 50 });

        // Each event lists its 140-odd services on its first update only.
        const byId = new Map(feed.incidents.map((i) => [i.id, i]));
        expect(
          payload.incidents.map((i) => [i.update_count, i.affected_components.length]),
        ).toEqual([
          [14, 149],
          [24, 140],
        ]);
        for (const inc of payload.incidents) {
          const source = byId.get(inc.id)!;
          const first = source.incident_updates[0]!;
          expect(inc.affected_components).toEqual(first.affected_components!.map((c) => c.name));
          expect(inc.updates.map((u) => u.created_at)).toEqual([
            source.incident_updates.at(-1)!.created_at,
          ]);
        }
      } finally {
        vi.mocked(fetchAwsIncidents).mockReset();
      }
    });

    it('renders in content[] the incidents and updates structuredContent carries, under either mode', async () => {
      const feed = heavy('circleci');
      await serve(feed);
      const times = timelines(feed);
      // The capture holds single-update incidents too, which head their list "(1)" in both modes.
      expect([...times.values()].filter((t) => t.length === 1)).toHaveLength(4);

      for (const updates of ['latest', 'all'] as const) {
        const { payload, text } = await call({ vendor: 'circleci', limit: 50, updates });
        const lines = text.split('\n');
        const ids = listed(feed);

        expect(payload.incidents.map((i) => i.id)).toEqual(ids);
        const headings = ids.map((id) => {
          const count = times.get(id)!.length;
          return updates === 'latest' && count > 1
            ? `**Updates (1 of ${count}):**`
            : `**Updates (${count}):**`;
        });
        expect(lines.filter((l) => l.startsWith('**Updates ('))).toEqual(headings);
        // Every update line, in order, is an update structuredContent carries.
        const rendered = lines
          .filter((l) => l.startsWith('- ['))
          .map((l) => l.slice(3, l.indexOf(']')));
        const expected = ids.flatMap((id) => {
          const timeline = times.get(id)!;
          return updates === 'latest' ? timeline.slice(-1) : timeline;
        });
        expect(rendered).toEqual(expected);
        expect(rendered).toEqual(
          payload.incidents.flatMap((i) => i.updates.map((u) => u.created_at)),
        );
      }
    });

    it('reads match, totals, components, and source the same under latest and all', async () => {
      const base = RESOLVED_INCIDENT.incidents[0]!;
      const [investigating, resolved] = base.incident_updates as [
        Incident['incident_updates'][number],
        Incident['incident_updates'][number],
      ];
      const at = (hour: number) => new Date(Date.UTC(2026, 8, 30, hour)).toISOString();
      // Its one component is named on its oldest update, which updates "latest" does not return.
      const delayed: Incident = {
        ...base,
        id: 'webhooks-delay',
        name: 'Delayed deliveries',
        created_at: at(3),
        incident_updates: [
          {
            ...investigating,
            id: 'w1',
            created_at: at(3),
            affected_components: [{ ...investigating.affected_components![0]!, name: 'Webhooks' }],
          },
          {
            ...investigating,
            id: 'w2',
            status: 'monitoring',
            created_at: at(4),
            affected_components: null,
          },
          { ...resolved, id: 'w3', created_at: at(5) },
        ],
      };
      // Matched on its title, with no update at all.
      const silent: Incident = {
        ...base,
        id: 'webhooks-silent',
        name: 'Webhooks paused',
        created_at: at(2),
        incident_updates: [],
      };
      const unrelated: Incident = { ...base, id: 'api', created_at: at(6) };
      await serve({
        ...RESOLVED_INCIDENT,
        incidents: [unrelated, delayed, silent],
        scheduled_maintenances: [],
      });

      const read = async (updates: 'latest' | 'all') => ({
        whole: await call({ vendor: 'circleci', match: 'webhooks', updates }),
        first: await call({ vendor: 'circleci', match: 'webhooks', limit: 1, updates }),
      });
      const latest = await read('latest');
      const all = await read('all');

      const shape = (p: Payload) =>
        p.incidents.map(({ id, affected_components, update_count, source }) => ({
          id,
          affected_components,
          update_count,
          source,
        }));
      expect(shape(latest.whole.payload)).toEqual([
        { id: 'webhooks-delay', affected_components: ['Webhooks'], update_count: 3, source: 'api' },
        { id: 'webhooks-silent', affected_components: [], update_count: 0, source: 'api' },
      ]);
      expect(shape(all.whole.payload)).toEqual(shape(latest.whole.payload));
      for (const { first } of [latest, all]) {
        expect(first.payload).toMatchObject({
          truncated: true,
          shown: 1,
          cap: 1,
          totalCount: 2,
          nextOffset: 1,
          notice: paging(1, 1, 2),
        });
      }

      // Only the updates differ: the newest one, or the whole timeline.
      const statuses = (p: Payload) => p.incidents.map((i) => i.updates.map((u) => u.status));
      expect(statuses(latest.whole.payload)).toEqual([['resolved'], []]);
      expect(statuses(all.whole.payload)).toEqual([
        ['investigating', 'monitoring', 'resolved'],
        [],
      ]);
      expect(latest.whole.text).toContain('**Updates (1 of 3):**');
      expect(all.whole.text).toContain('**Updates (3):**');
      for (const { whole } of [latest, all]) {
        expect(whole.text).toContain('**Components:** Webhooks');
        expect(whole.text).toContain('**Updates (0):**');
      }
    });

    it('defaults to limit 10 and updates "latest", paging from them', async () => {
      await serve(doubled(heavy('circleci')));
      const { payload } = await call({ vendor: 'circleci' });

      expect(payload).toMatchObject({
        total_returned: 10,
        truncated: true,
        shown: 10,
        cap: 10,
        totalCount: 100,
        nextOffset: 10,
      });
      expect(payload.incidents.every((i) => i.updates.length === 1)).toBe(true);
      const opening = `${paging(1, 10, 100)} The vendor's status API`;
      expect(payload.notice!.startsWith(opening)).toBe(true);
    });

    it('discloses the feed ceiling the same way at any limit and under either mode', async () => {
      await serve(doubled(heavy('circleci')));
      const ceilings = new Set<string>();
      for (const limit of [1, 10, 50]) {
        for (const updates of ['latest', 'all'] as const) {
          const { payload } = await call({ vendor: 'circleci', limit, updates });
          expect(payload.upstreamCeiling).toBe(50);
          // 20 maintenance windows, under that feed's ceiling at every limit (#106).
          expect(payload).not.toHaveProperty('maintenanceCeiling');
          const opening = `${paging(1, limit, 100)} `;
          expect(payload.notice!.startsWith(opening)).toBe(true);
          ceilings.add(payload.notice!.slice(opening.length));
        }
      }
      expect([...ceilings]).toEqual([
        expect.stringMatching(/^The vendor's status API returns at most 50 incidents per fetch/),
      ]);
    });

    it('serves a limit over 50 as 50: the paging sentence, then the clamp, then the ceiling (#69)', async () => {
      await serve(doubled(heavy('circleci')));
      const page = await call({ vendor: 'circleci', limit: 500 });
      const { payload } = page;

      expect(payload).toMatchObject({ total_returned: 50, shown: 50, cap: 50, nextOffset: 50 });
      const clamp = 'limit 500 is past the maximum of 50; 50 was used.';
      expect(
        payload.notice!.startsWith(`${paging(1, 50, 100)} ${clamp} The vendor's status API`),
      ).toBe(true);
      expect(page.text.split(payload.notice!)).toHaveLength(2);
    });

    it('composes the paging sentence with the ceiling and history-gap notices, in that order', async () => {
      const feed = fixture('github-incidents.json') as Feed & { page: { time_zone?: string } };
      delete feed.page.time_zone;
      await serve(feed);

      const { payload, text } = await call({
        vendor: 'github',
        filter: 'resolved',
        since: '2026-01-01',
        limit: 20,
      });

      expect(payload).toMatchObject({ shown: 20, totalCount: 50, nextOffset: 20 });
      const opening = paging(1, 20, 50);
      expect(payload.notice!.startsWith(opening)).toBe(true);
      expect(payload.notice!.slice(opening.length)).toMatch(
        /^ .*returns at most 50 incidents per fetch.*names no page time zone/,
      );
      expect(text.split(payload.notice!)).toHaveLength(2);
    });

    it('returns an empty page past the end with the same notice under either mode', async () => {
      await serve(heavy('gcp'));
      const notice =
        'offset 7 is past the end of this result: filter "all" matched 7 incidents for CircleCI, so the valid offsets are 0–6. Call again with a lower offset.';
      for (const updates of ['latest', 'all'] as const) {
        const { payload, text } = await call({ vendor: 'circleci', offset: 7, updates });
        expect(payload).toMatchObject({ incidents: [], total_returned: 0, notice });
        expect(text).toContain('No incidents matched this filter.');
        expect(text.split(notice)).toHaveLength(2);
      }
    });

    it('rejects full_updates by name, and an updates mode it does not define', async () => {
      const { _mockFetchIncidents } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchIncidents: ReturnType<typeof vi.fn> };
      _mockFetchIncidents.mockClear();

      const removed = await runToolContract(devopsGetIncidents, {
        vendor: 'circleci',
        full_updates: true,
      } as never);
      expect(removed.isError).toBe(true);
      expect(removed.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'invalid_arguments',
            issues: [{ code: 'unrecognized_keys', keys: ['full_updates'] }],
          },
        },
      });
      const text = removed.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('Unrecognized key: "full_updates"');
      expect(text).toContain(
        'This tool accepts: vendor, filter, limit, offset, since, until, match, updates.',
      );

      const mode = await runToolContract(devopsGetIncidents, {
        vendor: 'circleci',
        updates: 'none',
      } as never);
      expect(mode.isError).toBe(true);
      expect(mode.structuredContent).toMatchObject({
        error: { data: { issues: [{ code: 'invalid_value', path: ['updates'] }] } },
      });
      expect(_mockFetchIncidents).not.toHaveBeenCalled();
    });

    /**
     * A page that mixes v2 and history-archive records, read through since by the real
     * Statuspage service down to the fetch fake.
     */
    describe('with history-archive records', () => {
      const http = createFetchMock();
      const GITHUB = 'https://www.githubstatus.com';

      beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-09-25T05:00:00Z'));
        http.reset();
        http.install();
        await useRealStatuspageService();
        http.route(
          {
            match: `${GITHUB}/api/v2/incidents.json`,
            respond: () => Response.json(fixture('github-incidents.json')),
          },
          {
            match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
            respond: () => Response.json(fixture('github-scheduled-maintenances.json')),
          },
        );
        for (let page = 1; page <= 5; page++) {
          http.route({
            match: `${GITHUB}/history.json?page=${page}`,
            respond: () => Response.json(fixture(`github-history-p${page}.json`)),
          });
        }
      });

      afterEach(() => {
        http.restore();
        vi.useRealTimers();
      });

      it('gives each history record update_count 1 under either mode, the result otherwise the same', async () => {
        const read = async (updates: 'latest' | 'all') =>
          (
            await walk({
              vendor: 'github',
              filter: 'resolved',
              since: '2025-09-25',
              limit: 50,
              updates,
            })
          ).map((p) => p.payload);
        const latest = await read('latest');
        const all = await read('all');
        const records = (pages: Payload[]) => pages.flatMap((p) => p.incidents);

        expect(latest.length).toBeGreaterThan(1);
        for (const pages of [latest, all]) {
          const history = records(pages).filter((i) => i.source === 'history');
          expect(history.length).toBeGreaterThan(0);
          for (const inc of history) {
            expect(inc.update_count).toBe(1);
            expect(inc.updates).toHaveLength(1);
          }
        }
        const shape = (pages: Payload[]) => ({
          paging: pages.map((p) => [p.totalCount, p.nextOffset, p.notice]),
          incidents: records(pages).map(({ id, source, affected_components, update_count }) => ({
            id,
            source,
            affected_components,
            update_count,
          })),
        });
        expect(shape(all)).toEqual(shape(latest));
        expect(records(latest).every((i) => i.updates.length <= 1)).toBe(true);
        expect(records(all).some((i) => i.updates.length > 1)).toBe(true);
      });
    });
  });

  describe('limit clamp (#69)', () => {
    /**
     * 60 small records, newest first as `inc-1`…`inc-60`: 45 incidents (under the feed's
     * own 50-incident ceiling, so no ceiling notice) and 15 older maintenance windows,
     * merged under filter "all".
     */
    const record = (n: number) => ({
      ...RESOLVED_INCIDENT.incidents[0]!,
      id: `inc-${n}`,
      created_at: new Date(Date.UTC(2026, 8, 1) - n * 3_600_000).toISOString(),
    });
    const items = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => record(from + i));

    async function call(args: Record<string, unknown>) {
      const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({
        data: { ...RESOLVED_INCIDENT, incidents: items(1, 45) },
        cached: false,
      });
      _mockFetchScheduledMaintenances.mockResolvedValue({
        data: { ...EMPTY_SCHEDULED, scheduled_maintenances: items(46, 60) },
        cached: false,
      });
      const result = await runToolContract(devopsGetIncidents, {
        vendor: 'github',
        filter: 'all',
        ...args,
      } as never);
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return {
        result,
        text,
        payload: result.structuredContent as {
          incidents: { id: string }[];
          total_returned: number;
          truncated?: boolean;
          cap?: number;
          totalCount?: number;
          nextOffset?: number;
          notice?: string;
        },
      };
    }

    const LIMIT_NOTICE = 'limit 51 is past the maximum of 50; 50 was used.';

    it('serves limit 51 as 50, paging from the effective value', async () => {
      const { result, payload, text } = await call({ limit: 51 });

      expect(result.isError).toBeFalsy();
      expect(payload.total_returned).toBe(50);
      expect(payload.incidents.at(-1)!.id).toBe('inc-50');
      expect(payload).toMatchObject({ truncated: true, cap: 50, totalCount: 60, nextOffset: 50 });
      expect(payload.notice).toBe(
        `Showing incidents 1–50 of 60. Call again with offset: 50 for the next page, or narrow with filter, since, until, or match. ${LIMIT_NOTICE}`,
      );
      expect(text.split(LIMIT_NOTICE)).toHaveLength(2);
    });

    it('serves the last page at the effective limit with only the clamp to explain', async () => {
      const { payload } = await call({ limit: 51, offset: 50 });

      expect(payload.incidents.map((i) => i.id)).toEqual(
        Array.from({ length: 10 }, (_, i) => `inc-${51 + i}`),
      );
      expect(payload.truncated).toBeUndefined();
      expect(payload.notice).toBe(LIMIT_NOTICE);
    });

    it('serves limit 50 unchanged, with no clamp notice', async () => {
      const { payload } = await call({ limit: 50 });

      expect(payload.total_returned).toBe(50);
      expect(payload).toMatchObject({ truncated: true, cap: 50, totalCount: 60, nextOffset: 50 });
      expect(payload.notice).toBe(
        'Showing incidents 1–50 of 60. Call again with offset: 50 for the next page, or narrow with filter, since, until, or match.',
      );
    });

    it('keeps rejecting a limit under 1', async () => {
      const { result } = await call({ limit: 0 });
      expect(result.isError).toBe(true);
    });

    it('states the clamp in the limit description', () => {
      const description = devopsGetIncidents.input.shape.limit.description ?? '';
      expect(description).toContain('A value over 50 is served as 50,');
    });
  });

  /**
   * `atlassian` reads an umbrella page that publishes no components; a response serving it
   * closes its notice with the product slugs to check instead (#74). The sentence is pinned
   * where it is built; these cases prove where this tool puts it, on each notice path.
   */
  describe('atlassian umbrella pointer (#74)', () => {
    const pointer = productSlugsNotice(VENDOR_REGISTRY.find((v) => v.slug === 'atlassian')!)!;
    const base = RESOLVED_INCIDENT.incidents[0]!;
    const incidents = [
      { ...base, id: 'inc-new', created_at: '2025-03-04T07:31:46Z' },
      { ...base, id: 'inc-old', created_at: '2024-01-01T00:00:00Z' },
    ];

    async function serve(feed: StatuspageIncidentsResponse['incidents']) {
      const { _mockFetchIncidents, _mockFetchScheduledMaintenances } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as {
        _mockFetchIncidents: ReturnType<typeof vi.fn>;
        _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      };
      _mockFetchIncidents.mockResolvedValue({
        data: { page: RESOLVED_INCIDENT.page, incidents: feed },
        cached: false,
      });
      _mockFetchScheduledMaintenances.mockResolvedValue({ data: EMPTY_SCHEDULED, cached: false });
    }

    async function call(args: Record<string, unknown>) {
      const result = await runToolContract(devopsGetIncidents, args as never);
      expect(result.isError).toBeFalsy();
      return {
        structured: result.structuredContent as { incidents: { id: string }[]; notice?: string },
        text: result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
      };
    }

    it('names the product slugs', () => {
      expect(pointer).toContain('jira');
      expect(pointer).toContain('bitbucket');
    });

    it('returns the umbrella incidents with the pointer as the whole notice', async () => {
      await serve(incidents);
      const { structured, text } = await call({ vendor: 'atlassian' });

      expect(structured.incidents.map((i) => i.id)).toEqual(['inc-new', 'inc-old']);
      expect(structured.notice).toBe(pointer);
      expect(text.split(pointer)).toHaveLength(2);
    });

    it('closes a truncated page notice, after the paging sentence', async () => {
      await serve(incidents);
      const { structured } = await call({ vendor: 'atlassian', limit: 1 });

      expect(structured.notice).toBe(
        `Showing incidents 1–1 of 2. Call again with offset: 1 for the next page, or narrow with filter, since, until, or match. ${pointer}`,
      );
    });

    it('closes an empty result notice, after the match-miss sentence', async () => {
      await serve(incidents);
      const { structured } = await call({ vendor: 'atlassian', match: 'bitbucket' });

      expect(structured.incidents).toEqual([]);
      expect(structured.notice).toBe(
        '2 incidents for Atlassian (cross-product incidents) matched filter "all", but none has every term of "bitbucket" in its title or affected components. ' +
          'Use fewer or broader terms, or omit match. History-archive records, and vendors that publish no components, match on title only. ' +
          pointer,
      );
    });

    it('adds no pointer for a vendor without product slugs', async () => {
      await serve(incidents);
      const { structured } = await call({ vendor: 'github' });
      expect(structured.notice).toBeUndefined();
    });
  });

  it('names the backends whose scheduled filter lists completed maintenance windows (#85, #98)', () => {
    const filter = devopsGetIncidents.input.shape.filter.description ?? '';
    // Statuspage's list holds the 50 most recent windows by start and merges upcoming/active when full (#106, #109).
    expect(filter).toContain(
      'scheduled: only maintenance windows — upcoming and in-progress ones, plus completed ones on Atlassian Statuspage (the 50 most recent windows by start, with upcoming and active feeds merged and ordered active first, then upcoming soonest-first, then completed newest-first when the list hits 50; maintenanceCeiling marks a list at that cap), incident.io ("fly-io", "supabase"), Firehydrant ("redis-cloud"), and Datadog ("datadog", "datadog-eu1") vendors; Status.io vendors ("gitlab", "neon") list upcoming and in-progress windows only.',
    );
    expect(devopsGetIncidents.description).toContain(
      'maintenanceCeiling does the same for maintenance windows, which Atlassian Statuspage vendors list 50 at most, the most recent by start; when that list hits 50, this tool also merges the upcoming and active maintenance feeds (ordered active first, then upcoming soonest-first, then completed newest-first under filter "scheduled").',
    );
    expect(devopsGetIncidents.description).toContain(
      'or maintenance windows: upcoming and in-progress ones, plus completed ones on Atlassian Statuspage, incident.io, Firehydrant, and Datadog vendors (Status.io vendors list upcoming and in-progress only).',
    );
    expect(devopsGetIncidents.description).not.toContain('upcoming maintenance windows');
  });

  it('says how since reaches past the default window on incident.io vendors (#98)', () => {
    const { since } = devopsGetIncidents.input.shape;
    const reach =
      'On incident.io vendors ("openai", "supabase") it reads the status page\'s incident list one calendar quarter per request back to this date, 24 months back at most, past the last 90 days that list covers without since; those are full records, marked source: "api".';
    expect(since.description).toContain(reach);
    expect(devopsGetIncidents.description).toContain(
      'On incident.io vendors (such as "openai"), whose feed lists the last 90 days by default, since reads the page\'s incident list one calendar quarter at a time back to that date, 24 months back at most, and returns full records (source: "api").',
    );
  });

  it('says where a whole-history feed gets its start date, in the since and until descriptions alike (#94)', () => {
    const { since, until } = devopsGetIncidents.input.shape;
    const whole =
      'A feed that carries its page\'s whole history (such as "redis-cloud" or "datadog")';
    expect(since.description).toContain(
      `${whole} holds nothing older, so it gets that date only on an empty result whose until is earlier than it.`,
    );
    expect(until.description).toContain(
      `${whole} gets that date only on an empty result whose until is earlier than it.`,
    );
    for (const description of [since.description, until.description]) {
      expect(description).not.toContain('on most is a recent window');
    }
  });
});

/**
 * The eight incident.io-hosted entries read the page's own feed (#98): the summary at
 * {page}/proxy/{host}, the default incident list (the last 90 days) beside it, and, for
 * since, the same list one calendar quarter per request. Every case runs the real adapter
 * down to a strict fetch fake serving the captures from 2026-11-16, on that day's clock.
 */
describe('devops_get_incidents on incident.io vendors (#98)', () => {
  const http = createFetchMock();
  const NOW = '2026-11-16T08:00:00Z';

  const CLERK = 'https://status.clerk.com';
  const CLERK_SUMMARY = `${CLERK}/proxy/status.clerk.com`;
  const CLERK_LIST = `${CLERK_SUMMARY}/incidents`;
  const SUPABASE = 'https://status.supabase.com';
  const SUPABASE_SUMMARY = `${SUPABASE}/proxy/status.supabase.com`;

  // Captured records.
  const SMS_ID = '01M64BZ539EBV61Y908QHE84C4'; // incident, resolved, 2026-10-29
  const CLERK_WINDOW_ID = '01M39R8WAV5ZXHKQPK3HSV6FEK'; // maintenance, completed, 2026-09-26
  const REOPENED_ID = '01M2N3706GY2Z4BNNZYFGXP4Y7'; // incident, resolved, 2026-09-16
  const SUPABASE_WINDOW_ID = '01M7AHYK73ZAAYG8CSRJBMDTWH'; // maintenance, scheduled, 2026-11-30
  const MIGRATION_ID = '01M3T5X0M7MY87TX29CFN1HCJS'; // maintenance, completed, no window

  type Record = {
    id?: string;
    type?: string;
    published_at?: string;
    status_summaries?: unknown[];
    updates?: Array<{ id?: string; published_at?: string }>;
  };
  type Summary = { summary: { data_available_since?: string } };

  const capture = <T>(name: string): T =>
    JSON.parse(
      readFileSync(
        new URL(
          `../../../services/status-adapters/fixtures/incidentio-${name}.json`,
          import.meta.url,
        ),
        'utf-8',
      ),
    ) as T;
  const clerkRecord = (id: string) =>
    capture<{ incidents: Record[] }>('clerk-incidents').incidents.find((r) => r.id === id)!;

  /** A captured record moved to another id and start, its spans and updates moved with it. */
  function moved(record: Record, id: string, startIso: string): Record {
    const start = Date.parse(startIso);
    const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
    return {
      ...record,
      id,
      published_at: at(0),
      status_summaries: [
        {
          start_at: at(0),
          end_at: at(30),
          worst_component_status:
            record.type === 'maintenance' ? 'under_maintenance' : 'partial_outage',
        },
      ],
      ...(record.updates && {
        updates: record.updates.map((u, i) => ({ ...u, id: `${id}-u${i}`, published_at: at(i) })),
      }),
    };
  }

  const quarterUrl = (start: string, end: string) =>
    `${CLERK_LIST}?start_at=${start}T00:00:00.000Z&end_at=${end}T00:00:00.000Z`;
  const requested = () => http.calls.map((c) => c.request.url);
  const windowRequests = () => requested().filter((u) => u.startsWith(`${CLERK_LIST}?`));

  /** The notice a call without since gets on a page publishing records older than its default window. */
  const windowNotice = (name: string) =>
    `${name}'s status feed lists the last 90 days by default, back to 2026-08-18; its status page publishes older incidents, which since reaches up to 24 months back.`;

  function serveClerk(
    summary: unknown = capture('clerk-summary'),
    list: unknown = capture('clerk-incidents'),
  ) {
    http.route(
      { match: CLERK_SUMMARY, respond: () => Response.json(summary) },
      { match: CLERK_LIST, respond: () => Response.json(list) },
    );
  }

  /** Serves each quarter window its records, keyed by the window's start date. */
  function serveWindows(
    byStart: { [start: string]: Record[] },
    respond?: (request: Request, body: unknown) => Response,
  ) {
    http.route({
      match: (request) => request.url.startsWith(`${CLERK_LIST}?`),
      respond: (request) => {
        const start = new URL(request.url).searchParams.get('start_at')?.slice(0, 10) ?? '';
        const body = { incidents: byStart[start] ?? [] };
        return respond ? respond(request, body) : Response.json(body);
      },
    });
  }

  async function call(args: { [key: string]: unknown }) {
    const contract = await runToolContract(devopsGetIncidents, args as never);
    const text = contract.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    const structured = contract.structuredContent as {
      incidents: Array<{ [key: string]: unknown; id: string; source: string; status: string }>;
      notice?: string;
      upstreamCeiling?: number;
      truncated?: boolean;
    };
    return { contract, structured, text };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('pages the default window with full records, no ceiling, and names the window start and since', async () => {
    serveClerk();
    const { contract, structured, text } = await call({ vendor: 'clerk' });

    expect(contract.isError).toBeFalsy();
    // The summary and the default list, each read once: the maintenance read and the
    // coverage read join the requests already in flight.
    expect(requested()).toEqual([CLERK_SUMMARY, CLERK_LIST]);
    expect(structured.incidents.map((i) => [i.id, i.impact, i.status, i.source])).toEqual([
      [SMS_ID, 'major', 'resolved', 'api'],
      [CLERK_WINDOW_ID, 'maintenance', 'completed', 'api'],
      [REOPENED_ID, 'minor', 'resolved', 'api'],
    ]);
    expect(structured.incidents[0]).toMatchObject({
      started_at: '2026-10-29T17:40:19.176Z',
      shortlink: `${CLERK}/incidents/${SMS_ID}`,
      affected_components: ['Authentication & User'],
    });
    expect(structured.incidents[1]).toMatchObject({
      scheduled_for: '2026-09-26T14:00:00Z',
      scheduled_until: '2026-09-26T14:30:00Z',
    });
    expect(structured.upstreamCeiling).toBeUndefined();
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBe(windowNotice('Clerk'));
    expect(text.split(windowNotice('Clerk'))).toHaveLength(2);
    expect(text).toContain(`[Incident page](${CLERK}/incidents/${SMS_ID})`);
    expect(requested().some((u) => u.includes('/api/v2/'))).toBe(false);
  });

  it('names the default window only where the page publishes older records and the call reads history', async () => {
    serveClerk();
    const active = await call({ vendor: 'clerk', filter: 'active' });
    // The default list holds records, so the empty active keeps its wording, and since
    // is not accepted with active, so the window notice is left out.
    expect(active.structured.notice).toBe(
      'No incidents matched filter "active" for Clerk. Try filter: "all" or "resolved" or "scheduled".',
    );
    const scheduled = await call({ vendor: 'clerk', filter: 'scheduled' });
    expect(scheduled.structured.incidents.map((i) => i.id)).toEqual([CLERK_WINDOW_ID]);
    expect(scheduled.structured.notice).toBeUndefined();

    http.reset();
    const recent = capture<Summary>('clerk-summary');
    recent.summary.data_available_since = '2026-10-01T00:00:00Z';
    serveClerk(recent);
    expect((await call({ vendor: 'clerk', filter: 'resolved' })).structured.notice).toBeUndefined();

    http.reset();
    const unstated = capture<Summary>('clerk-summary');
    delete unstated.summary.data_available_since;
    serveClerk(unstated);
    // With no stated start, older records may exist, so the window is named without claiming them.
    const unstatedCall = await call({ vendor: 'clerk' });
    const unstatedNotice =
      "Clerk's status feed lists the last 90 days by default, back to 2026-08-18; since reaches up to 24 months back.";
    expect(unstatedCall.structured.notice).toBe(unstatedNotice);
    expect(unstatedCall.text).toContain(unstatedNotice);

    // A stated start that does not parse states no more than an absent one, so it reads the same.
    http.reset();
    const unreadable = capture<Summary>('clerk-summary');
    unreadable.summary.data_available_since = 'not-a-date';
    serveClerk(unreadable);
    const unreadableCall = await call({ vendor: 'clerk' });
    expect(unreadableCall.structured.notice).toBe(unstatedNotice);
    expect(unreadableCall.text).toContain(unstatedNotice);

    // A parent page's placeholder date predates the window too.
    http.reset();
    http.route(
      { match: SUPABASE_SUMMARY, respond: () => Response.json(capture('supabase-summary')) },
      {
        match: `${SUPABASE_SUMMARY}/incidents`,
        respond: () => Response.json(capture('supabase-incidents')),
      },
    );
    const supabase = await call({ vendor: 'supabase', filter: 'resolved', limit: 1 });
    expect(supabase.structured.notice).toBe(
      `Showing incidents 1–1 of 2. Call again with offset: 1 for the next page, or narrow with filter, since, until, or match. ${windowNotice('Supabase')}`,
    );
  });

  it('names the default window only for a stated start before the window start, to the millisecond', async () => {
    // The window starts at NOW less 90 days: 2026-08-18T08:00:00.000Z.
    const atStart = capture<Summary>('clerk-summary');
    atStart.summary.data_available_since = '2026-08-18T08:00:00.000Z';
    serveClerk(atStart);
    expect((await call({ vendor: 'clerk', filter: 'resolved' })).structured.notice).toBeUndefined();

    http.reset();
    const justBefore = capture<Summary>('clerk-summary');
    justBefore.summary.data_available_since = '2026-08-18T07:59:59.999Z';
    serveClerk(justBefore);
    expect((await call({ vendor: 'clerk', filter: 'resolved' })).structured.notice).toBe(
      windowNotice('Clerk'),
    );
  });

  it('filter "scheduled" lists the maintenance records, upcoming and completed, from the summary and the list', async () => {
    http.route(
      { match: SUPABASE_SUMMARY, respond: () => Response.json(capture('supabase-summary')) },
      {
        match: `${SUPABASE_SUMMARY}/incidents`,
        respond: () => Response.json(capture('supabase-incidents')),
      },
    );
    const { structured, text } = await call({ vendor: 'supabase', filter: 'scheduled' });

    expect(requested()).toEqual([SUPABASE_SUMMARY, `${SUPABASE_SUMMARY}/incidents`]);
    expect(structured.incidents.map((i) => [i.id, i.impact, i.status])).toEqual([
      [SUPABASE_WINDOW_ID, 'maintenance', 'scheduled'],
      [MIGRATION_ID, 'maintenance', 'completed'],
    ]);
    expect(structured.incidents[0]).toMatchObject({
      scheduled_for: '2026-11-30T13:00:00Z',
      scheduled_until: '2026-11-30T15:00:00Z',
    });
    expect(structured.incidents[1]).toMatchObject({ scheduled_for: null, scheduled_until: null });
    expect(structured.notice).toBeUndefined();
    expect(text).toContain('**Scheduled:** 2026-11-30T13:00:00Z → 2026-11-30T15:00:00Z');
  });

  describe('since', () => {
    const OLDER_Q3 = 'older-incident-q3';
    const OLDER_Q2 = 'older-incident-q2';
    const WINDOW_Q2 = 'older-window-q2';
    const quarters = () => ({
      // The capture's incident overlaps the current quarter; the window list repeats it.
      '2026-10-01': [clerkRecord(SMS_ID)],
      '2026-07-01': [
        clerkRecord(REOPENED_ID),
        clerkRecord(CLERK_WINDOW_ID),
        moved(clerkRecord(SMS_ID), OLDER_Q3, '2026-07-20T10:00:00.000Z'),
      ],
      '2026-04-01': [
        moved(clerkRecord(SMS_ID), OLDER_Q2, '2026-05-10T10:00:00.000Z'),
        moved(clerkRecord(CLERK_WINDOW_ID), WINDOW_Q2, '2026-05-02T14:00:00.000Z'),
      ],
    });

    it('merges the quarter windows with the default window by id, full records marked api', async () => {
      serveClerk();
      serveWindows(quarters());
      const { structured, text } = await call({ vendor: 'clerk', since: '2026-04-01', limit: 50 });

      expect(windowRequests()).toEqual([
        quarterUrl('2026-10-01', '2027-01-01'),
        quarterUrl('2026-07-01', '2026-10-01'),
        quarterUrl('2026-04-01', '2026-07-01'),
      ]);
      // No window the endpoint would refuse: each spans one calendar quarter.
      for (const url of windowRequests()) {
        const params = new URL(url).searchParams;
        const span = Date.parse(params.get('end_at')!) - Date.parse(params.get('start_at')!);
        expect(span).toBeLessThanOrEqual(92 * 86_400_000);
      }
      expect(requested().some((u) => u.includes('history.json') || u.includes('/api/v2/'))).toBe(
        false,
      );
      expect(structured.incidents.map((i) => [i.id, i.source])).toEqual([
        [SMS_ID, 'api'],
        [CLERK_WINDOW_ID, 'api'],
        [REOPENED_ID, 'api'],
        [OLDER_Q3, 'api'],
        [OLDER_Q2, 'api'],
        [WINDOW_Q2, 'api'],
      ]);
      const sms = structured.incidents[0]!;
      expect(structured.incidents.find((i) => i.id === OLDER_Q3)).toMatchObject({
        status: 'resolved',
        started_at: '2026-07-20T10:00:00.000Z',
        shortlink: `${CLERK}/incidents/${OLDER_Q3}`,
        affected_components: sms.affected_components,
      });
      expect(structured.incidents.find((i) => i.id === WINDOW_Q2)).toMatchObject({
        impact: 'maintenance',
        status: 'completed',
        scheduled_for: '2026-05-02T14:00:00.000Z',
      });
      expect(structured.notice).toBeUndefined();
      expect(structured.upstreamCeiling).toBeUndefined();
      expect(text).toContain(`\`${OLDER_Q2}\``);
      expect(text).not.toContain('**Source:** history');
    });

    it('under "resolved", keeps the resolved incidents and leaves the maintenance records out', async () => {
      serveClerk();
      serveWindows(quarters());
      const { structured } = await call({
        vendor: 'clerk',
        filter: 'resolved',
        since: '2026-04-01',
        limit: 50,
      });

      expect(windowRequests()).toHaveLength(3);
      expect(structured.incidents.map((i) => i.id)).toEqual([
        SMS_ID,
        REOPENED_ID,
        OLDER_Q3,
        OLDER_Q2,
      ]);
      expect(structured.notice).toBeUndefined();
    });

    it('keeps the default window and says how far back it read when a quarter fails', async () => {
      serveClerk();
      serveWindows(quarters(), (request, body) =>
        request.url.includes('start_at=2026-07-01')
          ? new Response('upstream down', { status: 503 })
          : Response.json(body),
      );
      const { contract, structured, text } = await call({ vendor: 'clerk', since: '2026-04-01' });

      expect(contract.isError).toBeFalsy();
      expect(windowRequests()).toHaveLength(2);
      expect(structured.incidents.map((i) => i.id)).toEqual([SMS_ID, CLERK_WINDOW_ID, REOPENED_ID]);
      const notice = `Clerk's incident history was read back to 2026-10-01, not to 2026-04-01: the quarter starting 2026-07-01 failed: HTTP 503 from ${quarterUrl('2026-07-01', '2026-10-01')}. Incidents between those two dates may be missing.`;
      expect(structured.notice).toBe(notice);
      expect(text.split(notice)).toHaveLength(2);
      expect(notice).not.toContain('archive');
    });

    it('says the page summary failed when no quarter could be read', async () => {
      let summaryReads = 0;
      http.route(
        {
          match: CLERK_SUMMARY,
          // The default read's summary serves; the history read's own summary read fails.
          respond: () =>
            ++summaryReads === 1
              ? Response.json(capture('clerk-summary'))
              : new Response(null, { status: 502 }),
        },
        { match: CLERK_LIST, respond: () => Response.json(capture('clerk-incidents')) },
      );
      serveWindows({});
      const { structured } = await call({
        vendor: 'clerk',
        filter: 'resolved',
        since: '2026-04-01',
      });

      expect(windowRequests()).toEqual([]);
      expect(structured.incidents.map((i) => i.id)).toEqual([SMS_ID, REOPENED_ID]);
      expect(structured.notice).toBe(
        `Clerk's incident history past its default 90-day window could not be read: the page summary failed: HTTP 502 from ${CLERK_SUMMARY}. Incidents between 2026-04-01 and the start of that window may be missing.`,
      );
    });

    it('reads back to the 24-month floor for an older since, in nine windows, and says so', async () => {
      serveClerk();
      serveWindows({});
      const { structured } = await call({ vendor: 'clerk', since: '2023-01-01' });

      expect(windowRequests()).toHaveLength(9);
      expect(windowRequests().at(-1)).toBe(quarterUrl('2024-10-01', '2025-01-01'));
      expect(structured.incidents.map((i) => i.id)).toEqual([SMS_ID, CLERK_WINDOW_ID, REOPENED_ID]);
      expect(structured.notice).toBe(
        'since 2023-01-01 is past the 24-month floor incident history is read back to; it was read back to 2024-10-01, so incidents that started before that are not returned.',
      );
    });

    it('leaves the way past the default window to the window notice on an until with no since', async () => {
      serveClerk();
      const recent = await call({ vendor: 'clerk', until: '2026-01-01' });
      expect(windowRequests()).toEqual([]);
      expect(recent.structured.notice).toBe(
        `No incidents matching filter "all" for Clerk started on or before 2026-01-01: all 3 matches started after it. ${windowNotice('Clerk')}`,
      );

      const old = await call({ vendor: 'clerk', until: '2024-01-01' });
      expect(old.structured.notice).toBe(
        `No incidents matching filter "all" for Clerk started on or before 2024-01-01: all 3 matches started after it. Incident history is read back 24 months at most, to 2024-11-16, so since cannot reach incidents that started on or before 2024-01-01. See ${CLERK} for earlier history. ${windowNotice('Clerk')}`,
      );
      expect(old.structured.notice).not.toContain('archive');
    });

    it('names the 24-month floor once, where the read stopped, on an empty range reaching back past it', async () => {
      serveClerk();
      serveWindows({});
      const { structured, text } = await call({
        vendor: 'clerk',
        since: '2023-01-01',
        until: '2023-06-30',
      });

      expect(windowRequests()).toHaveLength(9);
      expect(structured.incidents).toEqual([]);
      const notice =
        'No incidents matching filter "all" for Clerk started between 2023-01-01 and 2023-06-30; 3 later matches were left out by until. Widen the range, or omit since and until for the most recent incidents regardless of date. since 2023-01-01 is past the 24-month floor incident history is read back to; it was read back to 2024-10-01, so incidents that started before that are not returned.';
      expect(structured.notice).toBe(notice);
      expect(text.split(notice)).toHaveLength(2);
    });

    it('counts a record the windows added, so an empty resolved still points at all (#101)', async () => {
      const WINDOW_Q4 = 'older-window-q4';
      serveClerk(capture('clerk-summary'), { incidents: [] });
      serveWindows({
        '2026-10-01': [moved(clerkRecord(CLERK_WINDOW_ID), WINDOW_Q4, '2026-10-20T14:00:00.000Z')],
      });

      const resolved = await call({ vendor: 'clerk', filter: 'resolved', since: '2026-10-01' });
      expect(windowRequests()).toEqual([quarterUrl('2026-10-01', '2027-01-01')]);
      expect(resolved.structured.incidents).toEqual([]);
      expect(resolved.structured.notice).toBe(
        'No incidents matched filter "resolved" for Clerk. Try filter: "all" or "active" or "scheduled". Drop since and until for "active" or "scheduled", which accept neither.',
      );
      // The suggestion is one hop: all returns the window record.
      const all = await call({ vendor: 'clerk', since: '2026-10-01' });
      expect(all.structured.incidents.map((i) => [i.id, i.status, i.source])).toEqual([
        [WINDOW_Q4, 'completed', 'api'],
      ]);
    });

    it('reads no maintenance list under "resolved", so a window the quarters repeat still counts (#101)', async () => {
      serveClerk(capture('clerk-summary'), { incidents: [clerkRecord(CLERK_WINDOW_ID)] });
      serveWindows({ '2026-07-01': [clerkRecord(CLERK_WINDOW_ID)] });

      const { structured } = await call({
        vendor: 'clerk',
        filter: 'resolved',
        since: '2026-07-01',
      });
      expect(structured.incidents).toEqual([]);
      expect(structured.notice).toBe(
        'No incidents matched filter "resolved" for Clerk. Try filter: "all" or "active" or "scheduled". Drop since and until for "active" or "scheduled", which accept neither.',
      );
    });
  });
});

/**
 * An empty `active` or `resolved` from a call that read no incident record — none left
 * after the entry's component scope, and none from a history read — can be widened only by
 * `scheduled`, which reads the maintenance feed instead; `all` adds nothing but that feed,
 * and the other incident filter reads the same empty list (#101).
 */
describe('empty active or resolved when the call read no incident (#101)', () => {
  const http = createFetchMock();

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-16T08:00:00Z'));
    http.reset();
    http.install();
    await useRealStatuspageService();
    const aws = await import('@/services/status-adapters/aws-adapter.js');
    const actual = await vi.importActual<typeof aws>('@/services/status-adapters/aws-adapter.js');
    vi.mocked(aws.fetchAwsIncidents).mockImplementation(actual.fetchAwsIncidents);
  });

  afterEach(async () => {
    http.restore();
    vi.useRealTimers();
    const aws = await import('@/services/status-adapters/aws-adapter.js');
    vi.mocked(aws.fetchAwsIncidents).mockReset();
  });

  async function call(args: { [key: string]: unknown }) {
    const contract = await runToolContract(devopsGetIncidents, args as never);
    const text = contract.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    const structured = contract.structuredContent as {
      incidents: Array<{ id: string }>;
      notice?: string;
      upstreamCeiling?: number;
    };
    return { contract, structured, text };
  }

  const scheduledOnly = ' Try filter: "scheduled" for its maintenance windows.';
  const scheduledWithoutRange =
    ' Try filter: "scheduled" without since or until for its maintenance windows.';
  const confirm = (url: string) => ` See ${url} to confirm on the vendor's own status page.`;
  const current =
    ' It publishes only the incidents its status page currently lists, so older resolved history is not retrievable from it.';

  describe('sendgrid at the Twilio feed ceiling, nothing in its scope', () => {
    const TWILIO = 'https://status.twilio.com';
    const ceiling = `The vendor's status API returns at most 50 incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable through this tool at any offset. See ${TWILIO} for the older history.`;
    const summary = () =>
      JSON.parse(
        readFileSync(
          new URL(
            '../../../services/status-adapters/fixtures/statuspage-twilio-summary.json',
            import.meta.url,
          ),
          'utf-8',
        ),
      ) as { components: Array<{ id: string; name: string }> };
    type Maintenances = { scheduled_maintenances: Array<{ id: string; components: unknown[] }> };

    function route(maintenances: Maintenances, unresolved404 = false) {
      const page = (fixture('twilio-incidents.json') as StatuspageIncidentsResponse).page;
      http.route(
        { match: `${TWILIO}/api/v2/summary.json`, respond: () => Response.json(summary()) },
        {
          match: `${TWILIO}/api/v2/incidents.json`,
          respond: () => Response.json(fixture('twilio-incidents.json')),
        },
        {
          match: `${TWILIO}/api/v2/incidents/unresolved.json`,
          respond: () =>
            unresolved404
              ? new Response(null, { status: 404 })
              : Response.json({ page, incidents: [] }),
        },
        {
          match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json(maintenances),
        },
      );
    }

    const notice = `None of the incidents SendGrid's status feed returned touch SendGrid's components.${scheduledOnly} ${ceiling}`;

    it.each([
      ['with', true],
      ['without', false],
    ])(
      'resolved (and active on 404 fallback) point at scheduled alone, %s an in-scope window',
      async (_l, inScope) => {
        const maintenances = fixture('twilio-scheduled-maintenances.json') as Maintenances;
        if (inScope) {
          const smtp = summary().components.find((c) => c.name === 'SMTP')!;
          maintenances.scheduled_maintenances[0] = {
            ...maintenances.scheduled_maintenances[0]!,
            components: [smtp],
          };
        }
        route(maintenances);

        // Normal active reads unresolved.json (no ceiling, still suggests all/resolved/scheduled).
        const activeDirect = await call({ vendor: 'sendgrid', filter: 'active' });
        expect(activeDirect.structured.incidents).toEqual([]);
        expect(activeDirect.structured.upstreamCeiling).toBeUndefined();
        expect(activeDirect.structured.notice).toBe(
          'No incidents matched filter "active" for SendGrid. Try filter: "all" or "resolved" or "scheduled".',
        );

        // Resolved reads incidents.json (at Twilio's 50-record ceiling, none in SendGrid scope).
        const resolved = await call({ vendor: 'sendgrid', filter: 'resolved' });
        expect(resolved.structured.incidents).toEqual([]);
        expect(resolved.structured.upstreamCeiling).toBe(50);
        expect(resolved.structured.notice).toBe(notice);
        expect(resolved.text.split(notice)).toHaveLength(2);
        for (const named of ['"all"', '"active"', '"resolved"']) {
          expect(resolved.structured.notice).not.toContain(named);
        }

        // Active when unresolved.json is 404 falls back to incidents.json and keeps the same notice.
        http.reset();
        route(maintenances, true);
        const activeFallback = await call({ vendor: 'sendgrid', filter: 'active' });
        expect(activeFallback.structured.incidents).toEqual([]);
        expect(activeFallback.structured.upstreamCeiling).toBe(50);
        expect(activeFallback.structured.notice).toBe(notice);

        // The suggestion is one hop: scheduled returns the in-scope window where there is one.
        const scheduled = await call({ vendor: 'sendgrid', filter: 'scheduled' });
        expect(scheduled.structured.incidents.map((i) => i.id)).toEqual(
          inScope ? [maintenances.scheduled_maintenances[0]!.id] : [],
        );
        // An empty scheduled reads no incident feed, so it keeps its wording.
        expect(scheduled.structured.notice).toBe(
          inScope
            ? undefined
            : 'No incidents matched filter "scheduled" for SendGrid. Try filter: "all" or "active" or "resolved".',
        );
      },
    );
  });

  const AZURE_DEVOPS_RSS =
    '<rss version="2.0"><channel><title>Azure DevOps Status</title></channel></rss>';
  const emptyAzureFeed = () =>
    readFileSync(
      new URL('../../../services/status-adapters/fixtures/azure-feed-empty.xml', import.meta.url),
      'utf-8',
    );

  it.each([
    {
      vendor: 'gitlab',
      name: 'GitLab',
      feed: 'https://status-api.hostedstatus.com/1.0/status/5b36dc6502d06804c08349f7',
      body: () => Response.json({ result: { status_overall: {}, status: [] } }),
      active: scheduledOnly,
      resolved: `${current}${scheduledOnly}`,
      resolvedSince: `${current}${scheduledWithoutRange}`,
    },
    {
      vendor: 'neon',
      name: 'Neon',
      feed: 'https://status-api.hostedstatus.com/1.0/status/6878fc85709daa75be6c7e3c',
      body: () => Response.json({ result: { status_overall: {}, status: [] } }),
      active: scheduledOnly,
      resolved: `${current}${scheduledOnly}`,
      resolvedSince: `${current}${scheduledWithoutRange}`,
    },
    {
      vendor: 'aws',
      name: 'Amazon Web Services',
      feed: 'https://health.aws.amazon.com/public/currentevents',
      body: () => new Response(Buffer.from('[]', 'utf16le')),
      active: confirm('https://health.aws.amazon.com'),
      resolved: `${current}${confirm('https://health.aws.amazon.com')}`,
      resolvedSince: `${current}${confirm('https://health.aws.amazon.com')}`,
    },
    {
      vendor: 'gcp',
      name: 'Google Cloud',
      feed: 'https://status.cloud.google.com/incidents.json',
      body: () => Response.json([]),
      active: confirm('https://status.cloud.google.com'),
      resolved: confirm('https://status.cloud.google.com'),
      resolvedSince: confirm('https://status.cloud.google.com'),
    },
    {
      vendor: 'slack',
      name: 'Slack',
      feed: 'https://status.slack.com/api/v2.0.0/history',
      body: () => Response.json([]),
      active: confirm('https://status.slack.com'),
      resolved: confirm('https://status.slack.com'),
      resolvedSince: confirm('https://status.slack.com'),
    },
    {
      vendor: 'azure-devops',
      name: 'Azure DevOps',
      feed: 'https://status.dev.azure.com/_rss',
      body: () => new Response(AZURE_DEVOPS_RSS),
      active: confirm('https://status.dev.azure.com'),
      resolved: confirm('https://status.dev.azure.com'),
      resolvedSince: confirm('https://status.dev.azure.com'),
    },
  ])('$vendor: an empty incident list suggests only what can hold more', async (row) => {
    http.route({ match: row.feed, respond: row.body });

    // "scheduled" rejects since, so the resolved call that set it is told to drop it.
    for (const [label, args, tail] of [
      ['active', { filter: 'active' }, row.active],
      ['resolved', { filter: 'resolved' }, row.resolved],
      ['resolved with since', { filter: 'resolved', since: '2026-10-01' }, row.resolvedSince],
    ] as const) {
      const { structured, text } = await call({ vendor: row.vendor, ...args });
      const notice = `${row.name} currently lists no incidents.${tail}`;
      expect(structured.notice, label).toBe(notice);
      expect(text.split(notice), label).toHaveLength(2);
      expect(text, label).toContain('No incidents matched this filter.');
      expect(structured.notice, label).not.toMatch(/"all"|"active"|"resolved"/);
    }
    // Each call read the incident feed and nothing else.
    expect(http.calls.map((c) => c.request.url)).toEqual([row.feed, row.feed, row.feed]);
  });

  it('azure: an empty feed under resolved keeps the lifecycle caveat and names no filter', async () => {
    const feed = 'https://rssfeed.azure.status.microsoft/en-us/status/feed/';
    http.route({ match: feed, respond: () => new Response(emptyAzureFeed()) });

    const { structured } = await call({ vendor: 'azure', filter: 'resolved' });
    expect(structured.notice).toBe(
      `Microsoft Azure currently lists no incidents. It publishes currently-open events with no resolution lifecycle, so filter: "resolved" can never return incidents for it.${confirm('https://azure.status.microsoft/en-us/status/')}`,
    );
  });

  it('github: a history-archive record counts as read, so an empty resolved still points at all', async () => {
    const GITHUB = 'https://www.githubstatus.com';
    const OPEN = 'open-archive-record';
    http.route(
      {
        match: `${GITHUB}/api/v2/incidents.json`,
        respond: () => Response.json({ ...RESOLVED_INCIDENT, incidents: [] }),
      },
      {
        match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
        respond: () => Response.json(EMPTY_SCHEDULED),
      },
      {
        match: `${GITHUB}/history.json?page=1`,
        // A record with no end: its lifecycle stage is unknown, so resolved leaves it out.
        respond: () =>
          Response.json({
            start_time: '2026-10-01T00:00:00Z',
            months: [
              {
                name: 'November',
                year: 2026,
                incidents: [
                  {
                    code: OPEN,
                    name: 'Degraded API requests',
                    message: 'We are investigating.',
                    impact: 'minor',
                    timestamp:
                      "Nov <var data-var='date'>10</var>, <var data-var='time'>16:51</var> UTC",
                  },
                ],
              },
            ],
          }),
      },
    );

    const resolved = await call({ vendor: 'github', filter: 'resolved', since: '2026-10-01' });
    expect(resolved.structured.incidents).toEqual([]);
    expect(resolved.structured.notice).toBe(
      'No incidents matched filter "resolved" for GitHub. Try filter: "all" or "active" or "scheduled". Drop since and until for "active" or "scheduled", which accept neither.',
    );
    expect(http.calls.map((c) => c.request.url)).toContain(`${GITHUB}/history.json?page=1`);
    // The suggestion is one hop: all returns the archive record.
    const all = await call({ vendor: 'github', since: '2026-10-01' });
    expect(all.structured.incidents.map((i) => i.id)).toEqual([OPEN]);
  });

  it('incident.io: an empty default window points at scheduled, then at since for older records', async () => {
    const CLERK_SUMMARY = 'https://status.clerk.com/proxy/status.clerk.com';
    http.route(
      {
        match: CLERK_SUMMARY,
        respond: () =>
          Response.json(
            JSON.parse(
              readFileSync(
                new URL(
                  '../../../services/status-adapters/fixtures/incidentio-clerk-summary.json',
                  import.meta.url,
                ),
                'utf-8',
              ),
            ),
          ),
      },
      { match: `${CLERK_SUMMARY}/incidents`, respond: () => Response.json({ incidents: [] }) },
    );

    const active = await call({ vendor: 'clerk', filter: 'active' });
    expect(active.structured.notice).toBe(`Clerk currently lists no incidents.${scheduledOnly}`);
    const resolved = await call({ vendor: 'clerk', filter: 'resolved' });
    expect(resolved.structured.notice).toBe(
      `Clerk currently lists no incidents.${scheduledOnly} Clerk's status feed lists the last 90 days by default, back to 2026-08-18; its status page publishes older incidents, which since reaches up to 24 months back.`,
    );
  });
});

/**
 * since and until are accepted only with "all" and "resolved", so an empty resolved that set
 * either says to drop them for each suggested filter that takes neither: "active", and
 * "scheduled" only where the backend publishes maintenance windows. Each feed lists an open
 * record inside the range, so the call read an incident and the suggestions stand.
 */
describe('an empty resolved with a date range names the suggested filters that take none', () => {
  const http = createFetchMock();
  const adapterFixture = (name: string) =>
    readFileSync(
      new URL(`../../../services/status-adapters/fixtures/${name}`, import.meta.url),
      'utf-8',
    );
  const OPEN_AWS_EVENT = {
    arn: 'open-arn',
    status: '3',
    service_name: 'Amazon S3',
    region_name: 'N. Virginia',
    date: '1772050000', // 2026-02-25T20:06:40Z
    summary: 'Increased Error Rates',
    event_log: [{ status: 3, message: 'Investigating.', timestamp: 1772050000 }],
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-16T08:00:00Z'));
    http.reset();
    http.install();
    const aws = await import('@/services/status-adapters/aws-adapter.js');
    const actual = await vi.importActual<typeof aws>('@/services/status-adapters/aws-adapter.js');
    vi.mocked(aws.fetchAwsIncidents).mockImplementation(actual.fetchAwsIncidents);
  });

  afterEach(async () => {
    http.restore();
    vi.useRealTimers();
    const aws = await import('@/services/status-adapters/aws-adapter.js');
    vi.mocked(aws.fetchAwsIncidents).mockReset();
  });

  it.each([
    {
      // No resolution lifecycle, no maintenance windows; the feed's one item is 2026-07-23.
      vendor: 'azure',
      range: { since: '2026-07-23' },
      feed: 'https://rssfeed.azure.status.microsoft/en-us/status/feed/',
      body: () => new Response(adapterFixture('azure-feed-20260723.xml')),
      notice:
        'Microsoft Azure publishes currently-open events with no resolution lifecycle, so filter: "resolved" can never return incidents for it. Try filter: "all" or "active". Drop since and until for "active", which accepts neither.',
    },
    {
      // Resolved events only while the feed still lists them, no maintenance windows.
      vendor: 'aws',
      range: { since: '2026-02-25', until: '2026-11-15' },
      feed: 'https://health.aws.amazon.com/public/currentevents',
      body: () => new Response(Buffer.from(JSON.stringify([OPEN_AWS_EVENT]), 'utf16le')),
      notice:
        'Amazon Web Services publishes only the incidents its status page currently lists, and it lists no resolved one now; older resolved history is not retrievable from it. Try filter: "all" or "active". Drop since and until for "active", which accepts neither.',
    },
    {
      // Status.io: current incidents only, with maintenance windows; the incident is 2021-12-06.
      vendor: 'gitlab',
      range: { since: '2021-12-06' },
      feed: 'https://status-api.hostedstatus.com/1.0/status/5b36dc6502d06804c08349f7',
      body: () => new Response(adapterFixture('statusio-incident-doc-derived.json')),
      notice:
        'GitLab publishes only the incidents its status page currently lists, and it lists no resolved one now; older resolved history is not retrievable from it. Try filter: "all" or "active" or "scheduled". Drop since and until for "active" or "scheduled", which accept neither.',
    },
  ])('$vendor', async ({ vendor, range, feed, body, notice }) => {
    http.route({ match: feed, respond: body });

    const result = await runToolContract(devopsGetIncidents, {
      vendor,
      filter: 'resolved',
      ...range,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ vendor, incidents: [], total_returned: 0 });
    expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text.split(notice)).toHaveLength(2);
    expect(http.calls.map((c) => c.request.url)).toEqual([feed]);
  });
});

/**
 * The caller's cancellation (#105): a cancelled call sends no further request, the one in
 * flight is aborted with the caller's reason, and the handler rejects with that reason —
 * no history gap, no maintenance-list gap. The mocked Statuspage service is routed to a
 * real one that forwards every argument, so the signal runs down to the fetch fake.
 */
describe('devops_get_incidents: caller cancellation (#105)', () => {
  const http = createFetchMock();
  const GITHUB = 'https://www.githubstatus.com';
  const SUPABASE_SUMMARY = 'https://status.supabase.com/proxy/status.supabase.com';
  const reason = new Error('caller cancelled');
  let caller: AbortController;
  let abortedWith: unknown[];

  const requested = () => http.calls.map((c) => c.request.url);
  const historyRequests = () => requested().filter((url) => url.includes('/history.json'));
  const windowRequests = () => requested().filter((url) => url.includes('/incidents?start_at='));
  const adapterCapture = (name: string): unknown =>
    JSON.parse(
      readFileSync(
        new URL(
          `../../../services/status-adapters/fixtures/incidentio-${name}.json`,
          import.meta.url,
        ),
        'utf-8',
      ),
    );

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-09-25T05:00:00Z'));
    caller = new AbortController();
    abortedWith = [];
    http.reset();
    http.install();
    const actual = await vi.importActual<
      typeof import('@/services/statuspage/statuspage-service.js')
    >('@/services/statuspage/statuspage-service.js');
    const real = new actual.StatuspageService();
    const mocks = (await import('@/services/statuspage/statuspage-service.js')) as unknown as {
      _mockFetchIncidents: ReturnType<typeof vi.fn>;
      _mockFetchUnresolvedIncidents: ReturnType<typeof vi.fn>;
      _mockFetchScheduledMaintenances: ReturnType<typeof vi.fn>;
      _mockFetchUpcomingScheduledMaintenances: ReturnType<typeof vi.fn>;
      _mockFetchActiveScheduledMaintenances: ReturnType<typeof vi.fn>;
      _mockFetchHistory: ReturnType<typeof vi.fn>;
    };
    mocks._mockFetchIncidents.mockImplementation(
      (...args: Parameters<typeof real.fetchIncidents>) => real.fetchIncidents(...args),
    );
    mocks._mockFetchUnresolvedIncidents.mockImplementation(
      (...args: Parameters<typeof real.fetchUnresolvedIncidents>) =>
        real.fetchUnresolvedIncidents(...args),
    );
    mocks._mockFetchScheduledMaintenances.mockImplementation(
      (...args: Parameters<typeof real.fetchScheduledMaintenances>) =>
        real.fetchScheduledMaintenances(...args),
    );
    mocks._mockFetchUpcomingScheduledMaintenances.mockImplementation(
      (...args: Parameters<typeof real.fetchUpcomingScheduledMaintenances>) =>
        real.fetchUpcomingScheduledMaintenances(...args),
    );
    mocks._mockFetchActiveScheduledMaintenances.mockImplementation(
      (...args: Parameters<typeof real.fetchActiveScheduledMaintenances>) =>
        real.fetchActiveScheduledMaintenances(...args),
    );
    mocks._mockFetchHistory.mockImplementation((...args: Parameters<typeof real.fetchHistory>) =>
      real.fetchHistory(...args),
    );
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  /**
   * Answer `body`, unless `abortHere`: then abort the caller from inside the fake and hold
   * the request, which rejects on its own abort, recording that abort's reason, or answers
   * after 500 ms — inside the 1 s fetch timeout — so a call that never sees the caller's
   * abort still finishes.
   */
  function answer(request: Request, body: unknown, abortHere: boolean) {
    if (!abortHere) return Response.json(body);
    caller.abort(reason);
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json(body)), 500);
      request.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          abortedWith.push(request.signal.reason);
          reject(request.signal.reason);
        },
        { once: true },
      );
    });
  }

  /** History page N is the quarter N−1 before the clock's, with no records. */
  function historyPage(page: number) {
    const quarter = 2026 * 4 + 2 - (page - 1);
    const month = String((quarter % 4) * 3 + 1).padStart(2, '0');
    return { start_time: `${Math.floor(quarter / 4)}-${month}-01T00:00:00Z`, months: [] };
  }

  function routeGithub(abortAt: (url: string) => boolean) {
    const ghInc = fixture('github-incidents.json') as StatuspageIncidentsResponse;
    http.route(
      {
        match: `${GITHUB}/api/v2/incidents.json`,
        respond: (request) => answer(request, ghInc, abortAt(request.url)),
      },
      {
        match: `${GITHUB}/api/v2/incidents/unresolved.json`,
        respond: (request) =>
          answer(request, { page: ghInc.page, incidents: [] }, abortAt(request.url)),
      },
      {
        match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
        respond: (request) =>
          answer(request, fixture('github-scheduled-maintenances.json'), abortAt(request.url)),
      },
      {
        match: (request) => request.url.startsWith(`${GITHUB}/history.json?page=`),
        respond: (request) => {
          const page = Number(new URL(request.url).searchParams.get('page'));
          return answer(request, historyPage(page), abortAt(request.url));
        },
      },
    );
  }

  function routeSupabase(abortAt: (url: string) => boolean) {
    http.route({
      match: (request) => request.url.startsWith(SUPABASE_SUMMARY),
      respond: (request) => {
        const body =
          request.url === SUPABASE_SUMMARY
            ? adapterCapture('supabase-summary')
            : request.url === `${SUPABASE_SUMMARY}/incidents`
              ? adapterCapture('supabase-incidents')
              : { incidents: [] };
        return answer(request, body, abortAt(request.url));
      },
    });
  }

  /** The handler's value or rejection, called directly on the caller's signal. */
  async function call(args: Record<string, unknown>): Promise<unknown> {
    const ctx = createMockContext({ errors: devopsGetIncidents.errors, signal: caller.signal });
    const settled = Promise.resolve(
      devopsGetIncidents.handler(devopsGetIncidents.input.parse(args), ctx),
    ).then(
      (result) => result,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(500);
    return settled;
  }

  function expectCancelled(outcome: unknown) {
    expect(outcome).toBe(reason);
    expect(abortedWith).toHaveLength(1);
    expect(abortedWith[0]).toBe(reason);
  }

  it('requests no history page after an abort while page 2 is in flight', async () => {
    routeGithub((url) => url === `${GITHUB}/history.json?page=2`);
    expectCancelled(await call({ vendor: 'github', since: '2025-01-01', filter: 'all' }));
    expect(historyRequests()).toEqual([
      `${GITHUB}/history.json?page=1`,
      `${GITHUB}/history.json?page=2`,
    ]);
  });

  it('requests no quarter window after an abort while the second is in flight', async () => {
    let windows = 0;
    routeSupabase((url) => url.includes('/incidents?start_at=') && ++windows === 2);
    expectCancelled(await call({ vendor: 'supabase', since: '2025-01-01', filter: 'all' }));
    expect(windowRequests()).toHaveLength(2);
  });

  /**
   * Under `resolved` a failed maintenance read costs only the archive, so the incident read
   * here answers without a request, before the abort, and the maintenance read is the one
   * the abort reaches: a cancellation folded in as that failure would answer with a gap.
   */
  it('rejects rather than read an aborted maintenance list as a gap under resolved', async () => {
    const { _mockFetchIncidents } = (await import(
      '@/services/statuspage/statuspage-service.js'
    )) as unknown as { _mockFetchIncidents: ReturnType<typeof vi.fn> };
    _mockFetchIncidents.mockResolvedValue({
      data: fixture('github-incidents.json'),
      cached: false,
    });
    routeGithub((url) => url === `${GITHUB}/api/v2/scheduled-maintenances.json`);

    expectCancelled(await call({ vendor: 'github', since: '2025-01-01', filter: 'resolved' }));
    expect(requested()).toEqual([`${GITHUB}/api/v2/scheduled-maintenances.json`]);
  });

  /**
   * A caller's reason shaped like a 404 is still the caller's abort, never the page saying
   * it publishes no maintenance feed: once the incident read has answered, a reading by the
   * error's shape would return a result with no maintenance windows instead of rejecting.
   */
  it.each(['all', 'scheduled'])(
    'rejects on a 404-shaped reason during the maintenance read under %s',
    async (filter) => {
      const notServed = new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        `HTTP 404 from ${GITHUB}/api/v2/scheduled-maintenances.json`,
        { reason: 'statuspage_unavailable', status: 404 },
      );
      const { _mockFetchIncidents } = (await import(
        '@/services/statuspage/statuspage-service.js'
      )) as unknown as { _mockFetchIncidents: ReturnType<typeof vi.fn> };
      _mockFetchIncidents.mockResolvedValue({
        data: fixture('github-incidents.json'),
        cached: false,
      });
      http.route({
        match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
        respond: async (request) => {
          // The incident read has answered by the next macrotask; then the caller aborts.
          await new Promise((resolve) => setImmediate(resolve));
          caller.abort(notServed);
          return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
            if (request.signal.aborted) reject(request.signal.reason);
          });
        },
      });

      expect(await call({ vendor: 'github', filter })).toBe(notServed);
    },
  );

  it.each([
    ['github', { since: '2025-01-01', filter: 'all' }],
    ['github', { since: '2025-01-01', filter: 'resolved' }],
    ['github', { filter: 'scheduled' }],
    // No since, so the call also reads the page's data_available_since.
    ['supabase', { filter: 'all' }],
  ])('%s %j sends no request on an already-aborted signal', async (vendor, args) => {
    routeGithub(() => false);
    routeSupabase(() => false);
    caller.abort(reason);

    expect(await call({ vendor, ...args })).toBe(reason);
    expect(requested()).toEqual([]);
  });

  it('answers RequestCancelled through the contract', async () => {
    routeGithub((url) => url === `${GITHUB}/history.json?page=2`);
    const result = await runToolContract(
      devopsGetIncidents,
      { vendor: 'github', since: '2025-01-01', filter: 'all' },
      { context: { signal: caller.signal } },
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled, message: 'caller cancelled' },
    });
    expect(historyRequests()).toHaveLength(2);
  });
});

/**
 * Statuspage secondary reads (#109, #113):
 * - #113: `filter: "active"` reads `/api/v2/incidents/unresolved.json` directly (falling back
 *   to `incidents.json` only on 404/410); `filter: "all"` merges `unresolved.json` when
 *   unscoped `incidents.json` hits 50.
 * - #109: `filter: "scheduled"` and `filter: "all"` fetch `upcoming.json` and `active.json`
 *   in parallel when unscoped `scheduled-maintenances.json` hits 50 windows, merge by id,
 *   and reconcile `maintenanceCeiling` via `upcomingCovered`.
 *
 * Every case runs the real StatuspageService and status-dispatch layer down to a strict
 * fetch mock, using live captures from Cloudflare, Twilio, GitHub, and raw incident.io URLs.
 */
describe('Statuspage unresolved incidents (#113) and full maintenance lists (#109)', () => {
  const http = createFetchMock();
  const CLOUDFLARE = 'https://www.cloudflarestatus.com';
  const GITHUB = 'https://www.githubstatus.com';
  const TWILIO = 'https://status.twilio.com';

  const twilioSummary = () =>
    JSON.parse(
      readFileSync(
        new URL(
          '../../../services/status-adapters/fixtures/statuspage-twilio-summary.json',
          import.meta.url,
        ),
        'utf-8',
      ),
    ) as {
      page: StatuspageIncidentsResponse['page'];
      components: Array<{ id: string; name: string; status: string; group_id?: string | null }>;
    };

  /** Live capture from https://www.cloudflarestatus.com/api/v2/incidents/unresolved.json (2026-12-13). */
  const CLOUDFLARE_UNRESOLVED_CAPTURE: StatuspageIncidentsResponse = {
    page: {
      id: 'yh6f0r4529hb',
      name: 'Cloudflare Status',
      url: CLOUDFLARE,
      time_zone: 'Etc/UTC',
      updated_at: '2026-12-13T17:15:20.444Z',
    },
    incidents: [
      {
        id: '0ocqieaifg7h',
        name: 'Changes to Cloudflare Workers are not producing Event Subscription events',
        status: 'identified',
        created_at: '2026-11-10T01:53:58.905Z',
        monitoring_at: null,
        resolved_at: null,
        impact: 'minor',
        shortlink: 'https://www.cloudflarestatus.com/incidents/0ocqieaifg7h',
        started_at: '2026-11-10T01:53:58.905Z',
        page_id: 'yh6f0r4529hb',
        incident_updates: [
          {
            id: 'tsd2wb2nx1mq',
            status: 'identified',
            body: 'The issue has been identified and a fix is being implemented.',
            created_at: '2026-11-11T05:05:06.331Z',
            display_at: '2026-11-11T05:05:06.331Z',
            affected_components: null,
          },
          {
            id: 'rxfxlvk6bnk3',
            status: 'investigating',
            body: 'Changes to Cloudflare Workers are temporarily not producing Event Subscription events.',
            created_at: '2026-11-10T01:53:58.905Z',
            display_at: '2026-11-10T01:53:58.905Z',
            affected_components: [
              {
                code: '57srcl8zcn7c',
                name: 'Developer Services - Workers',
                old_status: 'operational',
                new_status: 'degraded_performance',
              },
            ],
          },
        ],
        components: [
          {
            id: '57srcl8zcn7c',
            name: 'Workers',
            status: 'degraded_performance',
            created_at: '2019-01-24T16:49:08.000Z',
            updated_at: '2026-12-09T21:29:43.041Z',
            position: 1,
            description: null,
            showcase: false,
            group_id: '1km35smx8p41',
            group: false,
            only_show_if_degraded: false,
          },
        ],
      },
    ],
  };

  /** Live capture from https://www.cloudflarestatus.com/api/v2/scheduled-maintenances/active.json (2026-12-13). */
  const CLOUDFLARE_ACTIVE_MAINTENANCE_CAPTURE: StatuspageScheduledMaintenancesResponse = {
    page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
    scheduled_maintenances: [
      {
        id: 'yfe6p1scre3y',
        name: 'BBI (Bhubaneswar) on 2026-12-11',
        status: 'in_progress',
        created_at: '2026-12-09T19:33:21.023Z',
        monitoring_at: null,
        resolved_at: null,
        impact: 'maintenance',
        shortlink: 'https://www.cloudflarestatus.com/incidents/yfe6p1scre3y',
        started_at: '2026-12-11T06:30:00.000Z',
        page_id: 'yh6f0r4529hb',
        scheduled_for: '2026-12-11T06:30:00.000Z',
        scheduled_until: '2026-12-14T07:30:00.000Z',
        incident_updates: [
          {
            id: '6p8iizpwkhfi',
            status: 'in_progress',
            body: 'Scheduled maintenance is currently in progress. We will provide updates as necessary.',
            created_at: '2026-12-11T06:30:22.800Z',
            display_at: '2026-12-11T06:30:22.800Z',
            affected_components: [
              {
                code: 'cy2hswvcdlb8',
                name: 'Asia - Bhubaneswar, India - (BBI)',
                old_status: 'partial_outage',
                new_status: 'under_maintenance',
              },
            ],
          },
        ],
        components: [],
      },
    ],
  };

  /** Live capture from https://www.githubstatus.com/api/v2/incidents/unresolved.json (2026-12-13). */
  const GITHUB_UNRESOLVED_EMPTY: StatuspageIncidentsResponse = {
    page: {
      id: 'kctbh9vrtdwd',
      name: 'GitHub',
      url: GITHUB,
      time_zone: 'Etc/UTC',
      updated_at: '2026-12-13T16:44:19.407Z',
    },
    incidents: [],
  };

  function makeFutureWindow(
    index: number,
    scheduledFor: string,
    createdAt: string,
  ): StatuspageScheduledMaintenancesResponse['scheduled_maintenances'][number] {
    return {
      id: `cf-win-${index}`,
      name: `Datacenter maintenance #${index}`,
      status: 'scheduled',
      created_at: createdAt,
      monitoring_at: null,
      resolved_at: null,
      impact: 'maintenance',
      shortlink: `${CLOUDFLARE}/incidents/cf-win-${index}`,
      started_at: scheduledFor,
      page_id: 'yh6f0r4529hb',
      scheduled_for: scheduledFor,
      scheduled_until: scheduledFor,
      incident_updates: [
        {
          id: `cf-win-u-${index}`,
          status: 'scheduled',
          body: `Planned window ${index}.`,
          created_at: createdAt,
          display_at: createdAt,
          affected_components: null,
        },
      ],
      components: [],
    };
  }

  /** 50 all-future primary windows: 2026-12-16 .. 2026-12-25 (furthest-out first). */
  function future50() {
    return Array.from({ length: 50 }, (_, idx) => {
      const day = 16 + Math.floor(idx / 5);
      const hour = String((idx % 5) * 4).padStart(2, '0');
      const start = `2026-12-${String(day).padStart(2, '0')}T${hour}:00:00.000Z`;
      return makeFutureWindow(50 - idx, start, '2026-12-05T00:00:00.000Z');
    });
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T17:15:00Z'));
    http.reset();
    http.install();
    await useRealStatuspageService();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  const requested = () => http.calls.map((c) => c.request.url);

  async function call(args: Record<string, unknown>) {
    const result = await runToolContract(devopsGetIncidents, args as never);
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    return {
      result,
      payload: result.structuredContent as {
        incidents: Array<{
          id: string;
          status: string;
          impact: string;
          source: string;
          scheduled_for: string | null;
        }>;
        total_returned: number;
        upstreamCeiling?: number;
        maintenanceCeiling?: number;
        notice?: string;
        nextOffset?: number;
      },
      text,
    };
  }

  it('characterization: filter "resolved" and < 50 maintenances never call secondary endpoints', async () => {
    const githubMaint = fixture(
      'github-scheduled-maintenances-20261014.json',
    ) as StatuspageScheduledMaintenancesResponse;
    expect(githubMaint.scheduled_maintenances).toHaveLength(34);
    const routeGithub = () =>
      http.route(
        {
          match: `${GITHUB}/api/v2/incidents.json`,
          respond: () => Response.json(fixture('github-incidents.json')),
        },
        {
          match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json(githubMaint),
        },
        {
          match: `${GITHUB}/history.json?page=1`,
          respond: () => Response.json({ start_time: '2026-10-01T00:00:00Z', months: [] }),
        },
      );

    routeGithub();
    const resolved = await call({ vendor: 'github', filter: 'resolved' });
    expect(resolved.result.isError).toBeFalsy();
    expect(requested()).toEqual([`${GITHUB}/api/v2/incidents.json`]);

    http.reset();
    routeGithub();
    const resolvedSince = await call({
      vendor: 'github',
      filter: 'resolved',
      since: '2026-12-01',
    });
    expect(resolvedSince.result.isError).toBeFalsy();
    expect(requested().some((u) => /unresolved|upcoming|active\.json/.test(u))).toBe(false);

    http.reset();
    http.route({
      match: `${GITHUB}/api/v2/scheduled-maintenances.json`,
      respond: () => Response.json(githubMaint),
    });
    const scheduledShort = await call({ vendor: 'github', filter: 'scheduled', limit: 50 });
    expect(scheduledShort.result.isError).toBeFalsy();
    expect(scheduledShort.payload.total_returned).toBe(34);
    expect(requested()).toEqual([`${GITHUB}/api/v2/scheduled-maintenances.json`]);
  });

  it('repro #113: returns open Cloudflare incident older than the 50-incident window under active and all', async () => {
    const cfInc = fixture('cloudflare-incidents.json') as StatuspageIncidentsResponse;
    expect(cfInc.incidents).toHaveLength(50);
    expect(cfInc.incidents.some((i) => i.id === '0ocqieaifg7h')).toBe(false);
    const routeCf = () =>
      http.route(
        {
          match: `${CLOUDFLARE}/api/v2/incidents.json`,
          respond: () => Response.json(cfInc),
        },
        {
          match: `${CLOUDFLARE}/api/v2/incidents/unresolved.json`,
          respond: () => Response.json(CLOUDFLARE_UNRESOLVED_CAPTURE),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () =>
            Response.json({ page: CLOUDFLARE_UNRESOLVED_CAPTURE.page, scheduled_maintenances: [] }),
        },
      );

    routeCf();
    const active = await call({ vendor: 'cloudflare', filter: 'active', limit: 50 });
    expect(active.result.isError).toBeFalsy();
    expect(active.payload.incidents.map((i) => i.id)).toEqual(['0ocqieaifg7h']);
    expect(active.payload).not.toHaveProperty('upstreamCeiling');
    expect(requested()).toEqual([`${CLOUDFLARE}/api/v2/incidents/unresolved.json`]);

    http.reset();
    routeCf();
    const all = await call({ vendor: 'cloudflare', filter: 'all', limit: 50 });
    expect(all.result.isError).toBeFalsy();
    expect(all.payload.incidents.some((i) => i.id === '0ocqieaifg7h')).toBe(true);
    expect(all.payload.upstreamCeiling).toBe(50);
  });

  it('repro #113: empty unresolved.json under active suggests all, resolved, and scheduled without upstreamCeiling', async () => {
    http.route({
      match: `${GITHUB}/api/v2/incidents/unresolved.json`,
      respond: () => Response.json(GITHUB_UNRESOLVED_EMPTY),
    });

    const active = await call({ vendor: 'github', filter: 'active' });
    expect(active.result.isError).toBeFalsy();
    expect(active.payload.incidents).toEqual([]);
    expect(active.payload).not.toHaveProperty('upstreamCeiling');
    expect(active.payload.notice).toBe(
      'No incidents matched filter "active" for GitHub. Try filter: "all" or "resolved" or "scheduled".',
    );
    expect(active.payload.notice).not.toContain('currently lists no incidents');
  });

  it('repro #109: merges active and soonest upcoming windows when 50-window primary list drops them', async () => {
    const primaryWindows = future50();
    const soonest = makeFutureWindow(0, '2026-12-14T07:00:00.000Z', '2026-12-13T17:00:00.000Z');
    // upcoming.json contains the dropped soonest window plus an overlap with primary[0].
    const upcomingWindows = [soonest, primaryWindows[0]!];

    http.route(
      {
        match: `${CLOUDFLARE}/api/v2/incidents.json`,
        respond: () => Response.json({ page: CLOUDFLARE_UNRESOLVED_CAPTURE.page, incidents: [] }),
      },
      {
        match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
        respond: () =>
          Response.json({
            page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
            scheduled_maintenances: primaryWindows,
          }),
      },
      {
        match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/upcoming.json`,
        respond: () =>
          Response.json({
            page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
            scheduled_maintenances: upcomingWindows,
          }),
      },
      {
        match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/active.json`,
        respond: () => Response.json(CLOUDFLARE_ACTIVE_MAINTENANCE_CAPTURE),
      },
    );

    const scheduled10 = await call({ vendor: 'cloudflare', filter: 'scheduled', limit: 10 });
    expect(scheduled10.result.isError).toBeFalsy();
    expect(scheduled10.payload.incidents[0]!.id).toBe('yfe6p1scre3y');
    expect(scheduled10.payload.incidents[1]!.id).toBe('cf-win-0');
    expect(scheduled10.payload.maintenanceCeiling).toBe(50);
    expect(scheduled10.payload.notice).not.toContain('upcoming ones included');

    const all50 = await call({ vendor: 'cloudflare', filter: 'all', limit: 50 });
    expect(all50.result.isError).toBeFalsy();
    const allIds = all50.payload.incidents.map((i) => i.id);
    expect(allIds).toContain('yfe6p1scre3y');
    expect(allIds).toContain('cf-win-0');
    expect(all50.text).toContain('yfe6p1scre3y');
    expect(all50.text).toContain('cf-win-0');
  });

  describe('#113 unresolved-incidents edge cases, fallback, dedup, scoping, and failures', () => {
    const OPENAI_RAW = 'https://status.openai.com';

    it('deduplicates overlapping unresolved incidents and renders both surfaces on Twilio capture', async () => {
      const twInc = fixture('twilio-incidents.json') as StatuspageIncidentsResponse;
      expect(twInc.incidents).toHaveLength(50);
      const alreadyInPrimary = { ...twInc.incidents[0]!, status: 'monitoring', resolved_at: null };
      twInc.incidents[0] = alreadyInPrimary;
      const droppedOpen = {
        ...CLOUDFLARE_UNRESOLVED_CAPTURE.incidents[0]!,
        id: 'kr49sgynyhk2',
        name: 'Twilio Voice Middle East & Africa degraded',
        status: 'monitoring',
        created_at: '2026-11-30T05:45:49.962-08:00',
        started_at: '2026-11-30T05:45:49.953-08:00',
      };
      const routeTwilio = () =>
        http.route(
          { match: `${TWILIO}/api/v2/incidents.json`, respond: () => Response.json(twInc) },
          {
            match: `${TWILIO}/api/v2/incidents/unresolved.json`,
            respond: () =>
              Response.json({ page: twInc.page, incidents: [droppedOpen, alreadyInPrimary] }),
          },
          {
            match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
            respond: () => Response.json({ page: twInc.page, scheduled_maintenances: [] }),
          },
        );

      routeTwilio();
      const active = await call({ vendor: 'twilio', filter: 'active', limit: 50 });
      expect(active.payload.incidents.map((i) => i.id)).toEqual([
        'kr49sgynyhk2',
        alreadyInPrimary.id,
      ]);
      expect(active.payload).not.toHaveProperty('upstreamCeiling');
      expect(active.text).toContain('kr49sgynyhk2');
      expect(requested()).toEqual([`${TWILIO}/api/v2/incidents/unresolved.json`]);

      http.reset();
      routeTwilio();
      const all = await call({ vendor: 'twilio', filter: 'all', limit: 50 });
      expect(all.payload.total_returned).toBe(50);
      expect(all.payload.nextOffset).toBe(50);
      expect(all.payload.upstreamCeiling).toBe(50);
      const page2 = await call({ vendor: 'twilio', filter: 'all', limit: 50, offset: 50 });
      expect(page2.payload.total_returned).toBe(1);
      const combinedIds = [
        ...all.payload.incidents.map((i) => i.id),
        ...page2.payload.incidents.map((i) => i.id),
      ];
      expect(combinedIds).toHaveLength(51);
      expect(new Set(combinedIds).size).toBe(51);
      expect(combinedIds).toContain('kr49sgynyhk2');
    });

    it('falls back to incidents.json on 404/410 for active (raw OpenAI 404 HTML + raw non-Statuspage 404)', async () => {
      // Raw incident.io URL: unresolved.json answers 404 HTML, incidents.json answers 200 (25 records).
      const openaiInc = {
        page: {
          id: 'openai',
          name: 'OpenAI',
          url: OPENAI_RAW,
          time_zone: 'Etc/UTC',
          updated_at: '2026-12-13T17:00:00Z',
        },
        incidents: Array.from({ length: 25 }, (_, i) => ({
          ...CLOUDFLARE_UNRESOLVED_CAPTURE.incidents[0]!,
          id: `oai-${i}`,
          status: i === 0 ? 'investigating' : 'resolved',
          resolved_at: i === 0 ? null : '2026-12-12T00:00:00Z',
        })),
      };
      http.route(
        {
          match: `${OPENAI_RAW}/api/v2/incidents/unresolved.json`,
          respond: () => new Response('<!DOCTYPE html><html>404</html>', { status: 404 }),
        },
        {
          match: `${OPENAI_RAW}/api/v2/incidents.json`,
          respond: () => Response.json(openaiInc),
        },
      );

      const rawOk = await call({ vendor: OPENAI_RAW, filter: 'active' });
      expect(rawOk.result.isError).toBeFalsy();
      expect(rawOk.payload.incidents.map((i) => i.id)).toEqual(['oai-0']);
      expect(rawOk.payload).not.toHaveProperty('upstreamCeiling');
      expect(requested()).toEqual([
        `${OPENAI_RAW}/api/v2/incidents/unresolved.json`,
        `${OPENAI_RAW}/api/v2/incidents.json`,
      ]);

      // Raw non-Statuspage URL: both unresolved.json and incidents.json return 404 -> statuspage_not_found.
      http.reset();
      const deadRaw = 'https://no-statuspage.example';
      http.route({
        match: /no-statuspage\.example\/api\/v2\//,
        respond: () => new Response('Not Found', { status: 404 }),
      });
      const rawNotFound = await runToolContract(devopsGetIncidents, {
        vendor: deadRaw,
        filter: 'active',
      });
      expect(rawNotFound.isError).toBe(true);
      expect(rawNotFound.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'statuspage_not_found' },
        },
      });

      // Registry vendor answering 410 on unresolved.json falls back to 50-record incidents.json with ceiling.
      http.reset();
      http.route(
        {
          match: `${GITHUB}/api/v2/incidents/unresolved.json`,
          respond: () => new Response(null, { status: 410 }),
        },
        {
          match: `${GITHUB}/api/v2/incidents.json`,
          respond: () => Response.json(fixture('github-incidents.json')),
        },
      );
      const goneFallback = await call({ vendor: 'github', filter: 'active' });
      expect(goneFallback.payload.incidents).toEqual([]);
      expect(goneFallback.payload.upstreamCeiling).toBe(50);
      expect(goneFallback.payload.notice).toContain('at most 50 incidents');
    });

    it('throws statuspage_unavailable without fallback on 5xx, timeout, or bad JSON under active', async () => {
      const cases: Array<[string, () => Response]> = [
        ['503', () => new Response(null, { status: 503 })],
        ['non-JSON HTML', () => new Response('<html>bad gateway</html>', { status: 200 })],
      ];
      for (const [label, respond] of cases) {
        http.reset();
        http.route({ match: `${GITHUB}/api/v2/incidents/unresolved.json`, respond });
        const res = await runToolContract(devopsGetIncidents, {
          vendor: 'github',
          filter: 'active',
        });
        expect(res.isError, label).toBe(true);
        expect(res.structuredContent, label).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'statuspage_unavailable' },
          },
        });
        expect(requested(), label).toEqual([`${GITHUB}/api/v2/incidents/unresolved.json`]);
      }
    });

    it('aborts on caller cancellation under active even with a 404-shaped abort reason', async () => {
      const caller = new AbortController();
      const abort404 = new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        `HTTP 404 from ${GITHUB}/api/v2/incidents/unresolved.json`,
        { reason: 'statuspage_unavailable', status: 404 },
      );
      http.route({
        match: `${GITHUB}/api/v2/incidents/unresolved.json`,
        respond: (req) => {
          caller.abort(abort404);
          return new Promise<Response>((_resolve, reject) => {
            if (req.signal.aborted) reject(req.signal.reason);
            else
              req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
          });
        },
      });
      const ctx = createMockContext({ errors: devopsGetIncidents.errors, signal: caller.signal });
      const err = await Promise.resolve(
        devopsGetIncidents.handler(
          devopsGetIncidents.input.parse({ vendor: 'github', filter: 'active' }),
          ctx,
        ),
      ).catch((e: unknown) => e);
      expect(err).toBe(abort404);
      expect(requested()).toEqual([`${GITHUB}/api/v2/incidents/unresolved.json`]);
    });

    it('filter "all" with < 50 incidents skips unresolved.json; at 50 incidents degrades on failure', async () => {
      const cfInc = fixture('cloudflare-incidents.json') as StatuspageIncidentsResponse;
      http.route(
        {
          match: `${CLOUDFLARE}/api/v2/incidents.json`,
          respond: () => Response.json({ ...cfInc, incidents: cfInc.incidents.slice(0, 49) }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json({ page: cfInc.page, scheduled_maintenances: [] }),
        },
      );
      const short = await call({ vendor: 'cloudflare', filter: 'all', limit: 50 });
      expect(short.payload.total_returned).toBe(49);
      expect(requested().sort()).toEqual([
        `${CLOUDFLARE}/api/v2/incidents.json`,
        `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
      ]);

      // At 50 incidents: 404 degrades silently (existing ceiling notice only).
      http.reset();
      http.route(
        { match: `${CLOUDFLARE}/api/v2/incidents.json`, respond: () => Response.json(cfInc) },
        {
          match: `${CLOUDFLARE}/api/v2/incidents/unresolved.json`,
          respond: () => new Response(null, { status: 404 }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json({ page: cfInc.page, scheduled_maintenances: [] }),
        },
      );
      const degrade404 = await call({ vendor: 'cloudflare', filter: 'all', limit: 50 });
      expect(degrade404.payload.total_returned).toBe(50);
      expect(degrade404.payload.upstreamCeiling).toBe(50);
      expect(degrade404.payload.notice).not.toContain('unresolved-incidents feed');

      // At 50 incidents: 503 degrades to the 50 incidents AND discloses the unreadable feed on both surfaces.
      http.reset();
      http.route(
        { match: `${CLOUDFLARE}/api/v2/incidents.json`, respond: () => Response.json(cfInc) },
        {
          match: `${CLOUDFLARE}/api/v2/incidents/unresolved.json`,
          respond: () => new Response(null, { status: 503 }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json({ page: cfInc.page, scheduled_maintenances: [] }),
        },
      );
      const degrade503 = await call({ vendor: 'cloudflare', filter: 'all', limit: 50 });
      expect(degrade503.payload.total_returned).toBe(50);
      expect(degrade503.payload.upstreamCeiling).toBe(50);
      expect(degrade503.payload.notice).toContain(
        "The vendor's unresolved-incidents feed could not be read",
      );
      expect(degrade503.payload.notice).toContain('HTTP 503');
      expect(degrade503.text).toContain(degrade503.payload.notice!);
    });

    it('filter "all" with since/until/match dedups merged unresolved IDs against history.json and filters them', async () => {
      const cfInc = fixture('cloudflare-incidents.json') as StatuspageIncidentsResponse;
      // Put 0ocqieaifg7h in history.json too: live unresolved record must win (source: "api", no duplicate).
      http.route(
        { match: `${CLOUDFLARE}/api/v2/incidents.json`, respond: () => Response.json(cfInc) },
        {
          match: `${CLOUDFLARE}/api/v2/incidents/unresolved.json`,
          respond: () => Response.json(CLOUDFLARE_UNRESOLVED_CAPTURE),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json({ page: cfInc.page, scheduled_maintenances: [] }),
        },
        {
          match: `${CLOUDFLARE}/history.json?page=1`,
          respond: () =>
            Response.json({
              start_time: '2026-10-01T00:00:00Z',
              months: [
                {
                  name: 'November',
                  year: 2026,
                  incidents: [
                    {
                      code: '0ocqieaifg7h',
                      name: 'Duplicate archive row for Workers Event Subscription',
                      message: 'Archive summary.',
                      impact: 'minor',
                      timestamp:
                        "Nov <var data-var='date'>10</var>, <var data-var='time'>01:53</var> UTC",
                    },
                    {
                      code: 'histonly1234',
                      name: 'Workers archive-only incident',
                      message: 'Resolved archive incident.',
                      impact: 'minor',
                      timestamp:
                        "Nov <var data-var='date'>08</var>, <var data-var='time'>10:00</var> - <var data-var='time'>10:30</var> UTC",
                    },
                  ],
                },
              ],
            }),
        },
      );

      // Included by since/until and match: live unresolved wins over archive row, while archive-only row survives.
      const included = await call({
        vendor: 'cloudflare',
        filter: 'all',
        since: '2026-11-01',
        until: '2026-11-15',
        match: 'workers',
        limit: 50,
      });
      const matching = included.payload.incidents.filter((i) => i.id === '0ocqieaifg7h');
      expect(matching).toHaveLength(1);
      expect(matching[0]!.source).toBe('api');
      expect(matching[0]!.status).toBe('identified');
      expect(included.payload.incidents.find((i) => i.id === 'histonly1234')).toMatchObject({
        source: 'history',
        status: 'resolved',
      });

      // Excluded when since is after 2026-11-10.
      const excluded = await call({
        vendor: 'cloudflare',
        filter: 'all',
        since: '2026-11-12',
        match: 'event subscription',
        limit: 50,
      });
      expect(excluded.payload.incidents.some((i) => i.id === '0ocqieaifg7h')).toBe(false);
    });

    it('sendgrid scopes unresolved.json to SendGrid components and reuses summary.json under all', async () => {
      const summary = twilioSummary();
      const smtp = summary.components.find((c) => c.name === 'SMTP')!;
      const sms = summary.components.find((c) => c.name === 'SMS, Latin America')!;
      const twInc = fixture('twilio-incidents.json') as StatuspageIncidentsResponse;
      const sgUnresolved = {
        ...CLOUDFLARE_UNRESOLVED_CAPTURE.incidents[0]!,
        id: 'z7l0d6syzdkq',
        name: 'SendGrid SMTP delays',
        status: 'monitoring',
        components: [smtp as never],
      };
      const carrierUnresolved = {
        ...CLOUDFLARE_UNRESOLVED_CAPTURE.incidents[0]!,
        id: 'kr49sgynyhk2',
        name: 'Twilio Carrier SMS delays',
        status: 'monitoring',
        components: [sms as never],
      };

      const routeSg = () =>
        http.route(
          { match: `${TWILIO}/api/v2/summary.json`, respond: () => Response.json(summary) },
          { match: `${TWILIO}/api/v2/incidents.json`, respond: () => Response.json(twInc) },
          {
            match: `${TWILIO}/api/v2/incidents/unresolved.json`,
            respond: () =>
              Response.json({ page: twInc.page, incidents: [carrierUnresolved, sgUnresolved] }),
          },
          {
            match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
            respond: () => Response.json({ page: twInc.page, scheduled_maintenances: [] }),
          },
        );

      routeSg();
      const active = await call({ vendor: 'sendgrid', filter: 'active' });
      expect(active.payload.incidents.map((i) => i.id)).toEqual(['z7l0d6syzdkq']);
      expect(active.payload).not.toHaveProperty('upstreamCeiling');
      expect(requested().filter((u) => u.endsWith('/summary.json'))).toHaveLength(1);

      http.reset();
      routeSg();
      const all = await call({ vendor: 'sendgrid', filter: 'all', limit: 50 });
      expect(all.payload.incidents.map((i) => i.id)).toEqual(['z7l0d6syzdkq']);
      expect(all.payload.upstreamCeiling).toBe(50);
      // Secondary unresolved read reuses scopeIds from primary — still only 1 summary.json request.
      expect(requested().filter((u) => u.endsWith('/summary.json'))).toHaveLength(1);
    });
  });

  describe('#109 full maintenance lists: ordering, request counts, upcomingCovered, failures, scoping, and history dedup', () => {
    it('orders active (in_progress/verifying) first, upcoming soonest-first, completed/postmortem newest-first, and pages past 50', async () => {
      const primary = future50();
      // Replace the last 2 primary windows with completed + postmortem to test all 3 rank tiers.
      primary[48] = {
        ...makeFutureWindow(2, '2026-12-10T08:00:00.000Z', '2026-12-01T00:00:00.000Z'),
        id: 'comp-older',
        status: 'completed',
      };
      primary[49] = {
        ...makeFutureWindow(1, '2026-12-12T10:00:00.000Z', '2026-12-02T00:00:00.000Z'),
        id: 'comp-newer',
        status: 'postmortem',
      };
      const soonest1 = makeFutureWindow(
        101,
        '2026-12-14T06:00:00.000Z',
        '2026-12-10T00:00:00.000Z',
      );
      const soonest2 = makeFutureWindow(
        102,
        '2026-12-14T09:00:00.000Z',
        '2026-12-10T00:00:00.000Z',
      );
      const verifyingWin = {
        ...CLOUDFLARE_ACTIVE_MAINTENANCE_CAPTURE.scheduled_maintenances[0]!,
        id: 'verifying-win',
        status: 'verifying',
        scheduled_for: '2026-12-12T06:30:00.000Z',
      };

      http.route(
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () =>
            Response.json({
              page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
              scheduled_maintenances: primary,
            }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/upcoming.json`,
          respond: () =>
            Response.json({
              page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
              // Include primary[0] to confirm id dedup.
              scheduled_maintenances: [soonest2, soonest1, primary[0]!],
            }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/active.json`,
          respond: () =>
            Response.json({
              page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
              scheduled_maintenances: [
                verifyingWin,
                CLOUDFLARE_ACTIVE_MAINTENANCE_CAPTURE.scheduled_maintenances[0]!,
              ],
            }),
        },
      );

      // Total unique windows = 50 primary + 2 new upcoming + 2 active = 54.
      const page1 = await call({ vendor: 'cloudflare', filter: 'scheduled', limit: 50 });
      expect(requested().sort()).toEqual([
        `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
        `${CLOUDFLARE}/api/v2/scheduled-maintenances/active.json`,
        `${CLOUDFLARE}/api/v2/scheduled-maintenances/upcoming.json`,
      ]);
      expect(page1.payload.total_returned).toBe(50);
      expect(page1.payload.nextOffset).toBe(50);
      // Active first (earliest scheduled_for first): yfe6p1scre3y (Dec 11) before verifying-win (Dec 12).
      expect(page1.payload.incidents.slice(0, 4).map((i) => i.id)).toEqual([
        'yfe6p1scre3y',
        'verifying-win',
        'cf-win-101',
        'cf-win-102',
      ]);

      const page2 = await call({
        vendor: 'cloudflare',
        filter: 'scheduled',
        limit: 50,
        offset: 50,
      });
      expect(page2.payload.total_returned).toBe(4);
      // Completed/postmortem last, newest first: comp-newer (Dec 12) before comp-older (Dec 10).
      expect(page2.payload.incidents.slice(-2).map((i) => i.id)).toEqual([
        'comp-newer',
        'comp-older',
      ]);
    });

    it('filter "all" runs primary wave then one parallel secondary wave (5 requests total) and dedups against history.json', async () => {
      const cfInc = fixture('cloudflare-incidents.json') as StatuspageIncidentsResponse;
      const primary = future50();
      const soonest = makeFutureWindow(99, '2026-12-14T07:00:00.000Z', '2026-12-13T12:00:00.000Z');
      http.route(
        { match: `${CLOUDFLARE}/api/v2/incidents.json`, respond: () => Response.json(cfInc) },
        {
          match: `${CLOUDFLARE}/api/v2/incidents/unresolved.json`,
          respond: () => Response.json(CLOUDFLARE_UNRESOLVED_CAPTURE),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json({ page: cfInc.page, scheduled_maintenances: primary }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/upcoming.json`,
          respond: () =>
            Response.json({ page: cfInc.page, scheduled_maintenances: [soonest, primary[0]!] }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/active.json`,
          respond: () => Response.json(CLOUDFLARE_ACTIVE_MAINTENANCE_CAPTURE),
        },
        {
          match: `${CLOUDFLARE}/history.json?page=1`,
          respond: () =>
            Response.json({
              start_time: '2026-10-01T00:00:00Z',
              months: [
                {
                  name: 'December',
                  year: 2026,
                  incidents: [
                    {
                      code: 'yfe6p1scre3y',
                      name: 'Duplicate history row for active maintenance',
                      message: 'Duplicate.',
                      impact: 'maintenance',
                      timestamp:
                        "Dec <var data-var='date'>11</var>, <var data-var='time'>06:30</var> UTC",
                    },
                    {
                      code: 'histmaint999',
                      name: 'Completed history maintenance',
                      message: 'Done.',
                      impact: 'maintenance',
                      timestamp:
                        "Dec <var data-var='date'>02</var>, <var data-var='time'>04:00</var> - <var data-var='time'>05:00</var> UTC",
                    },
                  ],
                },
              ],
            }),
        },
      );

      const noSince = await call({ vendor: 'cloudflare', filter: 'all', limit: 50 });
      expect(requested().sort()).toEqual([
        `${CLOUDFLARE}/api/v2/incidents.json`,
        `${CLOUDFLARE}/api/v2/incidents/unresolved.json`,
        `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
        `${CLOUDFLARE}/api/v2/scheduled-maintenances/active.json`,
        `${CLOUDFLARE}/api/v2/scheduled-maintenances/upcoming.json`,
      ]);
      expect(noSince.payload.upstreamCeiling).toBe(50);
      expect(noSince.payload.maintenanceCeiling).toBe(50);

      // With since: merged active maintenance enters history dedup AND upcomingCovered lifts maintenanceCeiling.
      const withSince = await call({
        vendor: 'cloudflare',
        filter: 'all',
        since: '2026-12-01',
        limit: 50,
      });
      expect(withSince.payload).not.toHaveProperty('upstreamCeiling');
      expect(withSince.payload).not.toHaveProperty('maintenanceCeiling');
      const activeRows = withSince.payload.incidents.filter((i) => i.id === 'yfe6p1scre3y');
      expect(activeRows).toHaveLength(1);
      expect(activeRows[0]!.source).toBe('api');
      // Verify the archive page was parsed cleanly and non-duplicate archive records survived.
      const withSinceAll = await call({
        vendor: 'cloudflare',
        filter: 'all',
        since: '2026-12-01',
        match: 'histmaint999',
        limit: 50,
      });
      expect(withSinceAll.payload.incidents).toEqual([]);
      const withSinceHist = await call({
        vendor: 'cloudflare',
        filter: 'all',
        since: '2026-12-01',
        match: 'Completed history maintenance',
        limit: 50,
      });
      expect(withSinceHist.payload.incidents.map((i) => [i.id, i.source])).toEqual([
        ['histmaint999', 'history'],
      ]);
    });

    it('filter "resolved" with since skips upcoming.json and active.json even when scheduled-maintenances.json hits 50', async () => {
      const cfInc = fixture('cloudflare-incidents.json') as StatuspageIncidentsResponse;
      http.route(
        { match: `${CLOUDFLARE}/api/v2/incidents.json`, respond: () => Response.json(cfInc) },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () => Response.json({ page: cfInc.page, scheduled_maintenances: future50() }),
        },
        {
          match: `${CLOUDFLARE}/history.json?page=1`,
          respond: () => Response.json({ start_time: '2026-10-01T00:00:00Z', months: [] }),
        },
      );

      const resolved = await call({
        vendor: 'cloudflare',
        filter: 'resolved',
        since: '2026-12-01',
        limit: 50,
      });
      expect(resolved.result.isError).toBeFalsy();
      expect(requested().some((u) => /unresolved|upcoming|active\.json/.test(u))).toBe(false);
    });

    it('upcomingCovered truth table: empty/overlapping upcoming lifts ceiling with since; zero-overlap or secondary failure keeps warning and never lifts', async () => {
      const primary = future50(); // starts 2026-12-16 (> now 2026-12-13)
      const cfInc = fixture('cloudflare-incidents.json') as StatuspageIncidentsResponse;
      const nonOverlapping = makeFutureWindow(
        900,
        '2026-12-14T07:00:00.000Z',
        '2026-12-13T00:00:00.000Z',
      );
      const setup = (
        upcomingRespond: () => Response,
        activeRespond: () => Response = () =>
          Response.json({ page: cfInc.page, scheduled_maintenances: [] }),
        primaryList = primary,
      ) => {
        http.reset();
        http.route(
          { match: `${CLOUDFLARE}/api/v2/incidents.json`, respond: () => Response.json(cfInc) },
          {
            match: `${CLOUDFLARE}/api/v2/incidents/unresolved.json`,
            respond: () => Response.json({ page: cfInc.page, incidents: [] }),
          },
          {
            match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
            respond: () => Response.json({ page: cfInc.page, scheduled_maintenances: primaryList }),
          },
          {
            match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/upcoming.json`,
            respond: upcomingRespond,
          },
          {
            match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/active.json`,
            respond: activeRespond,
          },
          {
            match: `${CLOUDFLARE}/history.json?page=1`,
            respond: () => Response.json({ start_time: '2026-10-01T00:00:00Z', months: [] }),
          },
        );
      };

      // 1. All-future primary + empty upcoming.json + healthy active.json -> upcomingCovered = true.
      setup(() => Response.json({ page: cfInc.page, scheduled_maintenances: [] }));
      const emptySched = await call({ vendor: 'cloudflare', filter: 'scheduled', limit: 50 });
      expect(emptySched.payload.maintenanceCeiling).toBe(50);
      expect(emptySched.payload.notice).not.toContain('upcoming ones included');
      const emptySince = await call({
        vendor: 'cloudflare',
        filter: 'all',
        since: '2026-12-01',
        limit: 50,
      });
      expect(emptySince.payload).not.toHaveProperty('maintenanceCeiling');

      // 2. All-future primary + non-overlapping upcoming.json -> upcomingCovered = false.
      setup(() => Response.json({ page: cfInc.page, scheduled_maintenances: [nonOverlapping] }));
      const gapSched = await call({ vendor: 'cloudflare', filter: 'scheduled', limit: 50 });
      expect(gapSched.payload.maintenanceCeiling).toBe(50);
      expect(gapSched.payload.notice).toContain('upcoming ones included');
      const gapSince = await call({
        vendor: 'cloudflare',
        filter: 'all',
        since: '2026-12-01',
        limit: 50,
      });
      expect(gapSince.payload.maintenanceCeiling).toBe(50);
      expect(gapSince.payload.notice).toContain('upcoming windows starting before');

      // 3. Primary starting <= now + active.json fails (503) -> upcomingCovered = false (never lifts!).
      const startedPrimary = [...primary];
      startedPrimary[49] = makeFutureWindow(
        1,
        '2026-12-10T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z',
      );
      setup(
        () => Response.json({ page: cfInc.page, scheduled_maintenances: [] }),
        () => new Response(null, { status: 503 }),
        startedPrimary,
      );
      const actFailSched = await call({ vendor: 'cloudflare', filter: 'scheduled', limit: 50 });
      expect(actFailSched.payload.maintenanceCeiling).toBe(50);
      expect(actFailSched.payload.notice).toContain('upcoming ones included');
      expect(actFailSched.payload.notice).toContain(
        "The vendor's active-maintenance feed could not be read",
      );
      expect(actFailSched.text).toContain(actFailSched.payload.notice!);
      const actFailSince = await call({
        vendor: 'cloudflare',
        filter: 'all',
        since: '2026-12-01',
        limit: 50,
      });
      expect(actFailSince.payload.maintenanceCeiling).toBe(50);
    });

    it('degrades on 404/5xx/bad-JSON secondary maintenance failures (raw URL 404 never throws statuspage_not_found) and aborts on cancel', async () => {
      const rawUrl = 'https://status.custom-sp.example';
      const primary = future50();

      // Raw URL: primary 200 (50 windows), upcoming 404, active 404 -> succeeds, discloses both failed feeds.
      http.route(
        {
          match: `${rawUrl}/api/v2/scheduled-maintenances.json`,
          respond: () =>
            Response.json({
              page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
              scheduled_maintenances: primary,
            }),
        },
        {
          match: `${rawUrl}/api/v2/scheduled-maintenances/upcoming.json`,
          respond: () => new Response('Not Found', { status: 404 }),
        },
        {
          match: `${rawUrl}/api/v2/scheduled-maintenances/active.json`,
          respond: () => new Response('Not Found', { status: 404 }),
        },
      );
      const rawDegraded = await call({ vendor: rawUrl, filter: 'scheduled', limit: 50 });
      expect(rawDegraded.result.isError).toBeFalsy();
      expect(rawDegraded.payload.total_returned).toBe(50);
      expect(rawDegraded.payload.maintenanceCeiling).toBe(50);
      expect(rawDegraded.payload.notice).toContain(
        "The vendor's upcoming and active maintenance feeds could not be read",
      );

      // Registry vendor: upcoming bad shape, active survives -> active window still returned + upcoming failure disclosed.
      http.reset();
      http.route(
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () =>
            Response.json({
              page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
              scheduled_maintenances: primary,
            }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/upcoming.json`,
          respond: () => Response.json({ unexpected: true }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/active.json`,
          respond: () => Response.json(CLOUDFLARE_ACTIVE_MAINTENANCE_CAPTURE),
        },
      );
      const partialSurvive = await call({ vendor: 'cloudflare', filter: 'scheduled', limit: 10 });
      expect(partialSurvive.payload.incidents[0]!.id).toBe('yfe6p1scre3y');
      expect(partialSurvive.payload.notice).toContain(
        "The vendor's upcoming-maintenance feed could not be read",
      );

      // Caller cancellation while secondary upcoming.json is in flight aborts immediately.
      http.reset();
      const caller = new AbortController();
      const cancelReason = new Error('cancelled during upcoming');
      http.route(
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances.json`,
          respond: () =>
            Response.json({
              page: CLOUDFLARE_UNRESOLVED_CAPTURE.page,
              scheduled_maintenances: primary,
            }),
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/upcoming.json`,
          respond: (req) => {
            caller.abort(cancelReason);
            return new Promise<Response>((_resolve, reject) => {
              if (req.signal.aborted) reject(req.signal.reason);
              else
                req.signal.addEventListener('abort', () => reject(req.signal.reason), {
                  once: true,
                });
            });
          },
        },
        {
          match: `${CLOUDFLARE}/api/v2/scheduled-maintenances/active.json`,
          respond: () => Response.json(CLOUDFLARE_ACTIVE_MAINTENANCE_CAPTURE),
        },
      );
      const ctx = createMockContext({ errors: devopsGetIncidents.errors, signal: caller.signal });
      const err = await Promise.resolve(
        devopsGetIncidents.handler(
          devopsGetIncidents.input.parse({ vendor: 'cloudflare', filter: 'scheduled' }),
          ctx,
        ),
      ).catch((e: unknown) => e);
      expect(err).toBe(cancelReason);
    });

    it('sendgrid uses Twilio unscoped lists for ceiling/overlap, scopes merged windows, and makes 1 summary.json request', async () => {
      const summary = twilioSummary();
      const smtp = summary.components.find((c) => c.name === 'SMTP')!;
      const sms = summary.components.find((c) => c.name === 'SMS, Latin America')!;
      // 50 all-future Twilio primary windows, NONE touching SendGrid.
      const twilioPrimary = future50().map((w) => ({ ...w, components: [sms as never] }));
      // upcoming.json has 1 SendGrid window + 1 overlapping Twilio carrier window (bridges primary!).
      const sgUpcoming = {
        ...makeFutureWindow(700, '2026-12-14T08:00:00.000Z', '2026-12-12T00:00:00.000Z'),
        id: 'sg-soonest',
        components: [smtp as never],
      };
      const sgActive = {
        ...CLOUDFLARE_ACTIVE_MAINTENANCE_CAPTURE.scheduled_maintenances[0]!,
        id: 'sg-active',
        components: [smtp as never],
      };
      http.route(
        { match: `${TWILIO}/api/v2/summary.json`, respond: () => Response.json(summary) },
        {
          match: `${TWILIO}/api/v2/scheduled-maintenances.json`,
          respond: () =>
            Response.json({ page: summary.page, scheduled_maintenances: twilioPrimary }),
        },
        {
          match: `${TWILIO}/api/v2/scheduled-maintenances/upcoming.json`,
          respond: () =>
            Response.json({
              page: summary.page,
              scheduled_maintenances: [sgUpcoming, twilioPrimary[0]!],
            }),
        },
        {
          match: `${TWILIO}/api/v2/scheduled-maintenances/active.json`,
          respond: () => Response.json({ page: summary.page, scheduled_maintenances: [sgActive] }),
        },
      );

      const sg = await call({ vendor: 'sendgrid', filter: 'scheduled', limit: 50 });
      expect(sg.payload.incidents.map((i) => i.id)).toEqual(['sg-active', 'sg-soonest']);
      expect(sg.payload.maintenanceCeiling).toBe(50);
      // Unscoped primary + upcoming overlap covered upcoming windows; sendgrid reads no archive so reach is 'page'.
      expect(sg.payload.notice).not.toContain('upcoming ones included');
      expect(requested().filter((u) => u.endsWith('/summary.json'))).toHaveLength(1);
    });

    it('non-Statuspage backends remain unchanged (Slack 50-record cap still uses /history only)', async () => {
      const slack50 = Array.from({ length: 50 }, (_, i) => ({
        id: i + 1,
        date_created: '2026-12-10T00:00:00Z',
        date_updated: '2026-12-10T01:00:00Z',
        title: `Slack issue ${i + 1}`,
        type: 'incident',
        status: 'resolved',
        url: `https://status.slack.com/2026-12/${i + 1}`,
        services: ['Messaging'],
        notes: [],
      }));
      http.route({
        match: 'https://status.slack.com/api/v2.0.0/history',
        respond: () => Response.json(slack50),
      });

      const slackActive = await call({ vendor: 'slack', filter: 'active' });
      expect(slackActive.payload.incidents).toEqual([]);
      expect(slackActive.payload.upstreamCeiling).toBe(50);
      expect(requested()).toEqual(['https://status.slack.com/api/v2.0.0/history']);
    });
  });

  describe('display-name and spaced-spelling resolution, slug output, and format heading (#112)', () => {
    it('resolves "Amazon Web Services" and "Cloud Flare", exposes canonical slug, and renders slug in heading', async () => {
      const awsMod = await import('@/services/status-adapters/aws-adapter.js');
      const actualAws = await vi.importActual<
        typeof import('@/services/status-adapters/aws-adapter.js')
      >('@/services/status-adapters/aws-adapter.js');
      vi.mocked(awsMod.fetchAwsIncidents).mockImplementation(actualAws.fetchAwsIncidents);

      http.route(
        {
          match: 'https://health.aws.amazon.com/public/currentevents',
          respond: () => new Response(Buffer.from('[]', 'utf16le')),
        },
        {
          match: `${CLOUDFLARE}/api/v2/incidents/unresolved.json`,
          respond: () =>
            Response.json({
              page: {
                id: 'cf',
                name: 'Cloudflare',
                time_zone: 'UTC',
                updated_at: '2026-12-13T17:00:00Z',
                url: CLOUDFLARE,
              },
              incidents: [],
            }),
        },
      );

      const aws = await call({ vendor: 'Amazon Web Services', filter: 'active' });
      expect(aws.result.isError).toBeFalsy();
      const awsOut = devopsGetIncidents.output.parse(aws.result.structuredContent);
      expect(awsOut.vendor).toBe('Amazon Web Services');
      expect(awsOut.slug).toBe('aws');
      expect(aws.text.split('\n')[0]).toBe(
        '## Amazon Web Services (Amazon Web Services → aws) — 0 incidents',
      );

      const cf = await call({ vendor: 'Cloud Flare', filter: 'active' });
      expect(cf.result.isError).toBeFalsy();
      const cfOut = devopsGetIncidents.output.parse(cf.result.structuredContent);
      expect(cfOut.vendor).toBe('Cloud Flare');
      expect(cfOut.slug).toBe('cloudflare');
      expect(cf.text.split('\n')[0]).toBe('## Cloudflare (Cloud Flare → cloudflare) — 0 incidents');
    });

    it('reports slug: null on a raw URL and escapes vendor/name in the heading via vendorInline', async () => {
      const RAW = 'https://status.raw-112.test';
      http.route({
        match: `${RAW}/api/v2/incidents/unresolved.json`,
        respond: () =>
          Response.json({
            page: {
              id: 'r1',
              name: 'Raw <Page>\n# Forged',
              time_zone: 'UTC',
              updated_at: '2026-12-13T17:00:00Z',
              url: RAW,
            },
            incidents: [],
          }),
      });

      const raw = await call({ vendor: `${RAW}/?secret=1`, filter: 'active' });
      expect(raw.result.isError).toBeFalsy();
      const rawOut = devopsGetIncidents.output.parse(raw.result.structuredContent);
      expect(rawOut.vendor).toBe(`${RAW}/`);
      expect(rawOut.slug).toBeNull();
      expect(raw.text.split('\n')[0]).toBe(`## ${RAW}/ (${RAW}/) — 0 incidents`);

      const formatted = (
        devopsGetIncidents.format!({
          vendor: 'aws\n# Injected',
          slug: null,
          name: 'Raw <Page>\n# Forged',
          incidents: [],
          total_returned: 0,
          statuspage_url: RAW,
        })[0] as { text: string }
      ).text;
      const lines = formatted.split('\n');
      expect(lines[0]).toBe('## Raw &lt;Page> # Forged (aws # Injected) — 0 incidents');
      expect(lines.filter((l) => /^# /.test(l))).toEqual([]);
    });

    it.each(['cloud', 'Sendinblue', '---', '   ', 'github\n---', 'aws日本語'])(
      'rejects %j with vendor_not_found',
      async (bad) => {
        const res = await call({ vendor: bad });
        expect(res.result.isError).toBe(true);
        expect(res.result.structuredContent).toMatchObject({
          error: {
            data: { reason: 'vendor_not_found' },
          },
        });
      },
    );
  });
});
