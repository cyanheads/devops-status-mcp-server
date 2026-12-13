/**
 * @fileoverview Status dispatch — routes a resolved vendor to the adapter for
 * its api_type and returns data normalized into the Statuspage shapes, so
 * every tool consumes one shape regardless of the vendor's backend.
 * @module services/status-adapters/status-dispatch
 */

import { McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import {
  getStatuspageService,
  lacksStatuspageFields,
  type StatuspageService,
} from '@/services/statuspage/statuspage-service.js';
import type {
  StatuspageIncident,
  StatuspageIncidentsResponse,
  StatuspageScheduledMaintenancesResponse,
  StatuspageSummaryResponse,
} from '@/services/statuspage/types.js';
import {
  getVendorRegistryService,
  pageServesStatuspageApi,
  type ResolvedVendor,
} from '@/services/vendor-registry/vendor-registry-service.js';
import {
  fetchAwsIncidents,
  fetchAwsScheduledMaintenances,
  fetchAwsSummary,
} from './aws-adapter.js';
import {
  fetchAzureIncidents,
  fetchAzureScheduledMaintenances,
  fetchAzureSummary,
} from './azure-adapter.js';
import {
  fetchAzureDevOpsIncidents,
  fetchAzureDevOpsScheduledMaintenances,
  fetchAzureDevOpsSummary,
} from './azure-devops-adapter.js';
import { inScopeComponentIds, scopeRecords, scopeSummary } from './component-scope.js';
import {
  fetchDatadogIncidents,
  fetchDatadogScheduledMaintenances,
  fetchDatadogSummary,
} from './datadog-adapter.js';
import {
  fetchFirehydrantIncidents,
  fetchFirehydrantScheduledMaintenances,
  fetchFirehydrantSummary,
} from './firehydrant-adapter.js';
import {
  fetchGcpIncidents,
  fetchGcpScheduledMaintenances,
  fetchGcpSummary,
} from './gcp-adapter.js';
import {
  fetchIncidentioIncidents,
  fetchIncidentioScheduledMaintenances,
  fetchIncidentioSummary,
} from './incidentio-adapter.js';
import {
  fetchSlackIncidents,
  fetchSlackScheduledMaintenances,
  fetchSlackSummary,
} from './slack-adapter.js';
import {
  fetchStatusioIncidents,
  fetchStatusioScheduledMaintenances,
  fetchStatusioSummary,
} from './statusio-adapter.js';

type Fetched<T> = Promise<{ data: T; cached: boolean }>;

/**
 * The caller's cancellation, which every fetch below passes down to its request: once
 * `signal` aborts, no request is sent and the one in flight is abandoned.
 */
type FetchOptions = { signal?: AbortSignal };

/**
 * Options for secondary Statuspage reads that can reuse the primary read's resolved
 * component-scope ids instead of reading summary.json a second time.
 */
type ScopedFetchOptions = FetchOptions & { scopeIds?: ReadonlySet<string> | undefined };

type ScopedIncidents = {
  data: StatuspageIncidentsResponse;
  cached: boolean;
  upstreamIncidents: StatuspageIncident[];
  scopeIds?: ReadonlySet<string>;
};

type ScopedMaintenances = {
  data: StatuspageScheduledMaintenancesResponse;
  cached: boolean;
  upstreamMaintenances: StatuspageIncident[];
  scopeIds?: ReadonlySet<string>;
};

/** What a raw-URL caller is told to pass when its host names no registry entry. */
const STATUSPAGE_NOT_FOUND_RECOVERY =
  "Pass the vendor's registry slug (devops_list_vendors lists them) or the base URL of a page hosted on Atlassian Statuspage.";

/** HTTP statuses, after redirects, that mean the endpoint is not served at that base. */
const NOT_SERVED_STATUSES: ReadonlySet<number> = new Set([404, 410]);

/** The final HTTP status a Statuspage fetch failed on, when it failed on one. */
function failedStatus(err: unknown): number | undefined {
  if (!(err instanceof McpError)) return undefined;
  const status = (err.data as { status?: unknown } | undefined)?.status;
  return typeof status === 'number' ? status : undefined;
}

/** True when a Statuspage fetch failed on a 404 or 410 — the endpoint is not served there. */
export function isNotServed(err: unknown): boolean {
  const status = failedStatus(err);
  return status !== undefined && NOT_SERVED_STATUSES.has(status);
}

/**
 * The `statuspage_not_found` message for a raw URL: that it serves no Statuspage API at
 * that base, `detail` saying how that is known, then the registry entries whose status
 * page is on its host — never a claim that the vendor has no Statuspage page, since a
 * vendor can serve one from a host the URL does not name.
 */
function statuspageNotFoundMessage(url: string, detail: string): string {
  const slugs = getVendorRegistryService()
    .entriesOnHost(url)
    .map((entry) => `"${entry.slug}"`);
  const pointer =
    slugs.length === 0
      ? STATUSPAGE_NOT_FOUND_RECOVERY
      : slugs.length === 1
        ? `The registry entry for this host's status page is ${slugs[0]} — pass that slug as the vendor instead.`
        : `The registry entries for this host's status page are ${new Intl.ListFormat('en').format(slugs)} — pass one of those slugs as the vendor instead.`;
  return `${url} serves no Atlassian Statuspage API at that base: ${detail}. ${pointer}`;
}

/**
 * Why a raw URL is known before any request to serve no Statuspage API — its host is the
 * status page of a registry entry whose backend serves none, so the registry names the
 * slug to pass — or null when the URL is to be read. A registry lookup, not a probe: a
 * host the registry does not record is always tried.
 */
export function rawTargetRejection(vendor: ResolvedVendor): string | null {
  if (vendor.slug !== null) return null;
  const entries = getVendorRegistryService().entriesOnHost(vendor.url);
  if (entries.every((entry) => pageServesStatuspageApi(entry.api_type))) return null;
  return statuspageNotFoundMessage(
    vendor.url,
    "its status page runs on another backend, which this server reads only by the vendor's registry slug",
  );
}

/**
 * A Statuspage read for `vendor`. A registry entry's failures leave as the service threw
 * them. A raw URL's answers that show its base serves no Statuspage API leave as
 * `statuspage_not_found`: JSON missing the endpoint's Statuspage fields, and — where
 * `statusProves` — a 404 or 410 after redirects. Everything else (403, 429, 5xx, a
 * timeout, a body that is not JSON) is an answer an outage or challenge page also gives,
 * and stays as thrown.
 */
async function readStatuspage<T>(
  vendor: ResolvedVendor,
  read: (service: StatuspageService) => Promise<T>,
  statusProves: boolean,
): Promise<T> {
  if (vendor.slug !== null) return read(getStatuspageService());
  try {
    return await read(getStatuspageService());
  } catch (err) {
    // The endpoint URL the service failed on; every Statuspage fetch failure carries it.
    const endpoint =
      (err instanceof McpError ? (err.data as { url?: string } | undefined)?.url : undefined) ??
      vendor.url;
    if (lacksStatuspageFields(err)) {
      throw notFound(
        statuspageNotFoundMessage(
          vendor.url,
          `${endpoint} answered JSON without the Statuspage fields`,
        ),
        { reason: 'statuspage_not_found', url: vendor.url },
        { cause: err },
      );
    }
    if (statusProves && isNotServed(err)) {
      throw notFound(
        statuspageNotFoundMessage(vendor.url, `HTTP ${failedStatus(err)} from ${endpoint}`),
        { reason: 'statuspage_not_found', url: vendor.url },
        { cause: err },
      );
    }
    throw err;
  }
}

/** The backend's summary for a resolved vendor, before any component scope. */
function backendSummary(
  vendor: ResolvedVendor,
  options: FetchOptions,
): Fetched<StatuspageSummaryResponse> {
  switch (vendor.api_type) {
    case 'statuspage':
      return readStatuspage(vendor, (s) => s.fetchSummary(vendor.url, options), true);
    case 'statusio':
      return fetchStatusioSummary(vendor, options);
    case 'slack':
      return fetchSlackSummary(vendor, options);
    case 'aws':
      return fetchAwsSummary(vendor, options);
    case 'gcp':
      return fetchGcpSummary(vendor, options);
    case 'azure':
      return fetchAzureSummary(vendor, options);
    case 'azure-devops':
      return fetchAzureDevOpsSummary(vendor, options);
    case 'firehydrant':
      return fetchFirehydrantSummary(vendor, options);
    case 'datadog':
      return fetchDatadogSummary(vendor, options);
    case 'incidentio':
      return fetchIncidentioSummary(vendor, options);
  }
}

/** The backend's incident list for a resolved vendor, before any component scope. */
function backendIncidents(
  vendor: ResolvedVendor,
  options: FetchOptions,
): Fetched<StatuspageIncidentsResponse> {
  switch (vendor.api_type) {
    case 'statuspage':
      return readStatuspage(vendor, (s) => s.fetchIncidents(vendor.url, options), true);
    case 'statusio':
      return fetchStatusioIncidents(vendor, options);
    case 'slack':
      return fetchSlackIncidents(vendor, options);
    case 'aws':
      return fetchAwsIncidents(vendor, options);
    case 'gcp':
      return fetchGcpIncidents(vendor, options);
    case 'azure':
      return fetchAzureIncidents(vendor, options);
    case 'azure-devops':
      return fetchAzureDevOpsIncidents(vendor, options);
    case 'firehydrant':
      return fetchFirehydrantIncidents(vendor, options);
    case 'datadog':
      return fetchDatadogIncidents(vendor, options);
    case 'incidentio':
      return fetchIncidentioIncidents(vendor, options);
  }
}

/**
 * The backend's maintenance windows for a resolved vendor, before any component scope.
 * Backends that publish none answer without a request, so they take no signal.
 */
function backendScheduledMaintenances(
  vendor: ResolvedVendor,
  options: FetchOptions,
): Fetched<StatuspageScheduledMaintenancesResponse> {
  switch (vendor.api_type) {
    case 'statuspage':
      /**
       * A 404 here is no proof: Statuspage-compatible pages that serve the rest of the API
       * answer it too. The caller decides it against incidents.json.
       */
      return readStatuspage(
        vendor,
        (s) => s.fetchScheduledMaintenances(vendor.url, options),
        false,
      );
    case 'statusio':
      return fetchStatusioScheduledMaintenances(vendor, options);
    case 'slack':
      return fetchSlackScheduledMaintenances(vendor);
    case 'aws':
      return fetchAwsScheduledMaintenances(vendor);
    case 'gcp':
      return fetchGcpScheduledMaintenances(vendor);
    case 'azure':
      return fetchAzureScheduledMaintenances(vendor);
    case 'azure-devops':
      return fetchAzureDevOpsScheduledMaintenances(vendor);
    case 'firehydrant':
      return fetchFirehydrantScheduledMaintenances(vendor, options);
    case 'datadog':
      return fetchDatadogScheduledMaintenances(vendor, options);
    case 'incidentio':
      return fetchIncidentioScheduledMaintenances(vendor, options);
  }
}

/**
 * Ids of a scoped vendor's components. Incident and maintenance records name their
 * components by id and group id but carry no group names, so the page's component
 * table — the summary, shared with the status check through the response cache — is
 * what resolves a group id to its name.
 */
async function scopedComponentIds(
  vendor: ResolvedVendor,
  prefix: string,
  options: FetchOptions,
): Promise<Set<string>> {
  const { data } = await backendSummary(vendor, options);
  return inScopeComponentIds(data.components, prefix);
}

/**
 * Fetch the status summary for a resolved vendor via its backend adapter, narrowed to
 * the entry's components when it declares a component scope.
 */
export async function fetchVendorSummary(
  vendor: ResolvedVendor,
  options: FetchOptions = {},
): Fetched<StatuspageSummaryResponse> {
  const prefix = vendor.component_scope_prefix;
  if (prefix === undefined) return backendSummary(vendor, options);
  const { data, cached } = await backendSummary(vendor, options);
  return { data: scopeSummary(data, prefix, vendor.name), cached };
}

function assertStatuspageVendor(vendor: ResolvedVendor, caller: string): void {
  if (vendor.api_type !== 'statuspage') {
    throw new Error(`${caller} requires a statuspage vendor, got ${vendor.api_type}`);
  }
}

async function readWithScope<T>(
  vendor: ResolvedVendor,
  read: () => Fetched<T>,
  options: ScopedFetchOptions,
): Promise<{ data: T; cached: boolean; scopeIds?: ReadonlySet<string> }> {
  const prefix = vendor.component_scope_prefix;
  if (prefix === undefined) return read();
  const [{ data, cached }, scopeIds] =
    options.scopeIds !== undefined
      ? [await read(), options.scopeIds]
      : await Promise.all([read(), scopedComponentIds(vendor, prefix, options)]);
  return { data, cached, scopeIds };
}

/** Narrow an incidents response to the entry's component scope when it declares one. */
async function scopeIncidentsFeed(
  vendor: ResolvedVendor,
  read: () => Fetched<StatuspageIncidentsResponse>,
  options: ScopedFetchOptions,
): Promise<ScopedIncidents> {
  const { data, cached, scopeIds } = await readWithScope(vendor, read, options);
  if (scopeIds === undefined) return { data, cached, upstreamIncidents: data.incidents };
  return {
    data: {
      page: { ...data.page, name: vendor.name },
      incidents: scopeRecords(data.incidents, scopeIds),
    },
    cached,
    upstreamIncidents: data.incidents,
    scopeIds,
  };
}

/** Narrow a scheduled-maintenances response to the entry's component scope when it declares one. */
async function scopeMaintenancesFeed(
  vendor: ResolvedVendor,
  read: () => Fetched<StatuspageScheduledMaintenancesResponse>,
  options: ScopedFetchOptions,
): Promise<ScopedMaintenances> {
  const { data, cached, scopeIds } = await readWithScope(vendor, read, options);
  if (scopeIds === undefined) {
    return { data, cached, upstreamMaintenances: data.scheduled_maintenances };
  }
  return {
    data: {
      page: { ...data.page, name: vendor.name },
      scheduled_maintenances: scopeRecords(data.scheduled_maintenances, scopeIds),
    },
    cached,
    upstreamMaintenances: data.scheduled_maintenances,
    scopeIds,
  };
}

/**
 * Fetch the incident list for a resolved vendor via its backend adapter, narrowed to
 * the records touching the entry's components when it declares a component scope.
 * `upstreamIncidents` are the records the feed returned before that narrowing: their
 * count shows whether the feed hit its own ceiling, and their oldest start is how far
 * back the feed reaches.
 */
export async function fetchVendorIncidents(
  vendor: ResolvedVendor,
  options: FetchOptions = {},
): Promise<ScopedIncidents> {
  return await scopeIncidentsFeed(vendor, () => backendIncidents(vendor, options), options);
}

/**
 * Fetch unresolved incidents for a Statuspage vendor (`/api/v2/incidents/unresolved.json`),
 * narrowed to the entry's components when it declares a component scope. Uses
 * `statusProves: false` so a 404 or 410 (e.g. a raw incident.io URL that serves
 * `incidents.json` without `unresolved.json`) stays `statuspage_unavailable` with its
 * status for the caller to fall back or degrade on, while non-Statuspage JSON still
 * classifies as `statuspage_not_found`.
 */
export async function fetchVendorUnresolvedIncidents(
  vendor: ResolvedVendor,
  options: ScopedFetchOptions = {},
): Promise<ScopedIncidents> {
  assertStatuspageVendor(vendor, 'fetchVendorUnresolvedIncidents');
  return await scopeIncidentsFeed(
    vendor,
    () => readStatuspage(vendor, (s) => s.fetchUnresolvedIncidents(vendor.url, options), false),
    options,
  );
}

/**
 * Fetch scheduled maintenances for a resolved vendor via its backend adapter, narrowed
 * to the windows touching the entry's components when it declares a component scope.
 * `upstreamMaintenances` are the windows the feed returned before that narrowing, as
 * `upstreamIncidents` are for incidents: their count shows whether the feed hit its own
 * ceiling, and their earliest start is where the feed's list begins.
 */
export async function fetchVendorScheduledMaintenances(
  vendor: ResolvedVendor,
  options: FetchOptions = {},
): Promise<ScopedMaintenances> {
  return await scopeMaintenancesFeed(
    vendor,
    () => backendScheduledMaintenances(vendor, options),
    options,
  );
}

/**
 * Fetch upcoming scheduled maintenances for a Statuspage vendor
 * (`/api/v2/scheduled-maintenances/upcoming.json`), narrowed to the entry's components
 * when it declares a component scope. Uses `statusProves: false` so a 404 or 410 on a
 * raw URL never overrides a working primary maintenance list with `statuspage_not_found`.
 */
export async function fetchVendorUpcomingScheduledMaintenances(
  vendor: ResolvedVendor,
  options: ScopedFetchOptions = {},
): Promise<ScopedMaintenances> {
  assertStatuspageVendor(vendor, 'fetchVendorUpcomingScheduledMaintenances');
  return await scopeMaintenancesFeed(
    vendor,
    () =>
      readStatuspage(
        vendor,
        (s) => s.fetchUpcomingScheduledMaintenances(vendor.url, options),
        false,
      ),
    options,
  );
}

/**
 * Fetch active scheduled maintenances for a Statuspage vendor
 * (`/api/v2/scheduled-maintenances/active.json`), narrowed to the entry's components
 * when it declares a component scope. Uses `statusProves: false` so a 404 or 410 on a
 * raw URL never overrides a working primary maintenance list with `statuspage_not_found`.
 */
export async function fetchVendorActiveScheduledMaintenances(
  vendor: ResolvedVendor,
  options: ScopedFetchOptions = {},
): Promise<ScopedMaintenances> {
  assertStatuspageVendor(vendor, 'fetchVendorActiveScheduledMaintenances');
  return await scopeMaintenancesFeed(
    vendor,
    () =>
      readStatuspage(vendor, (s) => s.fetchActiveScheduledMaintenances(vendor.url, options), false),
    options,
  );
}

/**
 * What a backend's upstream feed can serve, independent of any windowing this
 * server applies. Normalizing every backend to the Statuspage shapes hides these
 * differences, so a caller asking for history the feed never carries gets an
 * empty list with no explanation unless the tool states the difference.
 */
export type BackendHistory = {
  /**
   * Most incident records the upstream incident feed returns in one fetch, or
   * null when the feed is unbounded and this server pages it itself.
   */
  incidentCeiling: number | null;
  /**
   * Most windows the upstream maintenance feed returns in one fetch, or null when the
   * feed returns every window it publishes, or the backend publishes none. A feed at
   * its ceiling leaves out the windows that start before the earliest one it returned.
   */
  maintenanceCeiling: number | null;
  /**
   * How far resolved incidents reach back:
   * - `full` — the feed carries resolved incidents (bounded by incidentCeiling).
   * - `current` — only the incidents the page currently lists; resolved entries drop off.
   * - `none` — the feed has no resolution lifecycle, so no incident is ever resolved.
   */
  resolved: 'full' | 'current' | 'none';
  /** Whether the backend publishes scheduled-maintenance windows at all. */
  scheduledMaintenance: boolean;
  /**
   * Whether the backend family can publish a quarterly history archive that reaches
   * past incidentCeiling. A capability of the family, not a promise for every host:
   * some pages do not serve it, which a call discloses in its notice.
   */
  historyPages: boolean;
  /**
   * Whether one fetch returns every record the page publishes. Nothing older than such
   * a feed's oldest record exists on the page; a feed without it (and without
   * historyPages) is a recent window that stops short of what the page once listed.
   */
  wholeHistory: boolean;
};

/**
 * Feed capabilities for a resolved vendor's backend.
 *
 * Exhaustive over `api_type` for the same reason the fetchers above are: a new
 * backend cannot be added without stating what its feed can and cannot serve.
 */
export function backendHistory(apiType: ResolvedVendor['api_type']): BackendHistory {
  switch (apiType) {
    case 'statuspage':
      // /api/v2/incidents.json returns at most 50 records and ignores ?page=
      // (page 2 comes back with the same first record). The page's own
      // {base_url}/history.json?page=N archive pages back by calendar quarter.
      // /api/v2/scheduled-maintenances.json returns the 50 most recent windows by
      // start, completed ones included, and ignores page, per_page, and limit.
      return {
        incidentCeiling: 50,
        maintenanceCeiling: 50,
        resolved: 'full',
        scheduledMaintenance: true,
        historyPages: true,
        wholeHistory: false,
      };
    case 'slack':
      // /api/v2.0.0/history has the same 50-record ceiling and no working page
      // parameter; fetchSlackScheduledMaintenances is empty with no network call.
      return {
        incidentCeiling: 50,
        maintenanceCeiling: null,
        resolved: 'full',
        scheduledMaintenance: false,
        historyPages: false,
        wholeHistory: false,
      };
    case 'aws':
      // The public health feed lists current events: a resolved one (status "0")
      // stays listed for hours and then drops off, so resolved history reaches back
      // only that far. fetchAwsScheduledMaintenances is empty with no network call.
      return {
        incidentCeiling: null,
        maintenanceCeiling: null,
        resolved: 'current',
        scheduledMaintenance: false,
        historyPages: false,
        wholeHistory: false,
      };
    case 'gcp':
      // incidents.json returns a bare array with no record cap and no paging
      // parameter — it is a rolling recent window, so history is bounded by age
      // rather than by a count this tool can disclose. Resolved incidents stay in
      // it (mapGcpIncident reads resolution from `end`), and Google Cloud
      // publishes no maintenance feed: fetchGcpScheduledMaintenances is empty
      // with no network call.
      return {
        incidentCeiling: null,
        maintenanceCeiling: null,
        resolved: 'full',
        scheduledMaintenance: false,
        historyPages: false,
        wholeHistory: false,
      };
    case 'azure':
      // The RSS feed lists posted items only — nothing marks one resolved, it just
      // leaves the feed — so every item maps to 'investigating'. The feed carries no
      // maintenance data: fetchAzureScheduledMaintenances is empty with no network call.
      return {
        incidentCeiling: null,
        maintenanceCeiling: null,
        resolved: 'none',
        scheduledMaintenance: false,
        historyPages: false,
        wholeHistory: false,
      };
    case 'azure-devops':
      // The _rss feed is a rolling window bounded by age, with no record count to
      // disclose, and it keeps resolved events (status:state Resolved). Neither source
      // publishes maintenance: fetchAzureDevOpsScheduledMaintenances is empty with no
      // network call.
      return {
        incidentCeiling: null,
        maintenanceCeiling: null,
        resolved: 'full',
        scheduledMaintenance: false,
        historyPages: false,
        wholeHistory: false,
      };
    case 'statusio':
      // The Public Status API serves the page's current incidents plus its active
      // and upcoming maintenance windows, every one of them; resolved incidents and
      // completed windows drop off the feed.
      return {
        incidentCeiling: null,
        maintenanceCeiling: null,
        resolved: 'current',
        scheduledMaintenance: true,
        historyPages: false,
        wholeHistory: false,
      };
    case 'firehydrant':
      // /data/payload.json carries the complete incident and maintenance history
      // unwindowed — devops_get_incidents pages it via limit + offset.
      return {
        incidentCeiling: null,
        maintenanceCeiling: null,
        resolved: 'full',
        scheduledMaintenance: true,
        historyPages: false,
        wholeHistory: true,
      };
    case 'datadog':
      // {page}/config.json is the page's whole record — every incident it has published
      // plus its maintenance windows — returned unwindowed, like Firehydrant's payload.
      return {
        incidentCeiling: null,
        maintenanceCeiling: null,
        resolved: 'full',
        scheduledMaintenance: true,
        historyPages: false,
        wholeHistory: true,
      };
    case 'incidentio':
      // {page}/proxy/{host}/incidents with no window lists the last 90 days, cut by age
      // rather than by count, resolved incidents and maintenance windows (completed ones
      // included) alike. Its windowed form is the archive: readIncidentioHistory reads one
      // calendar quarter per request, full records, back to `since`. No history.json.
      return {
        incidentCeiling: null,
        maintenanceCeiling: null,
        resolved: 'full',
        scheduledMaintenance: true,
        historyPages: true,
        wholeHistory: false,
      };
  }
}

/**
 * Feed capabilities for one resolved vendor: its backend's, except that an entry with a
 * component scope reads no history archive — archive records list no components, so
 * they cannot be narrowed to the entry's. The incident and maintenance ceilings still
 * apply, each counted on the unscoped feed.
 */
export function vendorHistory(vendor: ResolvedVendor): BackendHistory {
  const history = backendHistory(vendor.api_type);
  return vendor.component_scope_prefix === undefined
    ? history
    : { ...history, historyPages: false };
}
