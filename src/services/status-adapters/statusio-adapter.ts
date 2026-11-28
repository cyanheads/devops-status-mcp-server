/**
 * @fileoverview Status.io adapter — fetches the Public Status API
 * (https://status-api.hostedstatus.com/1.0/status/{page_id}) and normalizes
 * the response into the Atlassian Statuspage shapes the tools consume.
 * Serves gitlab and neon; any future Status.io vendor slots in via a page ID.
 *
 * Code tables (kb.status.io/developers/status-codes/):
 * - Incident/overall status (severity): 100 Operational, 200 Planned Maintenance,
 *   300 Degraded Performance, 400 Partial Service Disruption, 500 Service Disruption,
 *   600 Security Event.
 * - Incident state (lifecycle): 100 Investigating, 200 Identified, 300 Monitoring,
 *   400 Resolved.
 * The page indicator comes from the overall code, except that 200 reads
 * `maintenance` only while no open incident rates above `none`; otherwise the worst
 * open incident rates the page, since an outage outranks a window. The documented
 * example publishes exactly that: overall 200 beside an open incident at 300.
 * The incident/maintenance item shape is doc-derived (both live pages were healthy
 * during validation) — the mapper reads every field defensively.
 *
 * The response must carry `result.status_overall` (an object) and `result.status`
 * (the component list); `incidents` and `maintenance` are optional. Any other body is
 * some other document, not this API, and is rejected rather than read as a health
 * report.
 * @module services/status-adapters/statusio-adapter
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import type {
  StatuspageComponent,
  StatuspageIncident,
  StatuspageIncidentsResponse,
  StatuspagePage,
  StatuspageScheduledMaintenancesResponse,
  StatuspageSeverityIndicator,
  StatuspageStatus,
  StatuspageSummaryResponse,
} from '@/services/statuspage/types.js';
import { SEVERITY_RANK } from '@/services/statuspage/types.js';
import { fetchCached } from '@/utils/cached-fetch.js';
import { htmlToText } from '@/utils/html-to-text.js';

const STATUSIO_API_BASE = 'https://status-api.hostedstatus.com/1.0/status/';

/** The envelope every Public Status API response carries; the items inside are read field by field. */
const ResponseEnvelopeSchema = z.object({
  result: z.object({ status_overall: z.object({}), status: z.array(z.unknown()) }),
});

// --- Raw Status.io response types (Public Status API) ---

interface StatusioMessage {
  datetime?: string;
  details?: string;
  /** Lifecycle state code: 100 Investigating … 400 Resolved. */
  state?: number;
  /** Severity status code: 100 Operational … 600 Security Event. */
  status?: number;
}

interface StatusioAffected {
  _id?: string;
  name?: string;
}

interface StatusioIncidentItem {
  _id?: string;
  components_affected?: StatusioAffected[];
  containers_affected?: StatusioAffected[];
  datetime_open?: string;
  datetime_planned_end?: string;
  datetime_planned_start?: string;
  messages?: StatusioMessage[];
  name?: string;
}

/** Where a component runs — on multi-region pages, one container per region. */
interface StatusioContainerItem {
  id?: string;
  name?: string;
  status?: string;
  status_code?: number;
  updated?: string;
}

interface StatusioComponentItem {
  containers?: StatusioContainerItem[];
  id?: string;
  name?: string;
  status?: string;
  status_code?: number;
  updated?: string;
}

export interface StatusioResponse {
  result: {
    status_overall: { updated?: string; status?: string; status_code?: number };
    status: StatusioComponentItem[];
    incidents?: StatusioIncidentItem[];
    maintenance?: { active?: StatusioIncidentItem[]; upcoming?: StatusioIncidentItem[] };
  };
}

/** Identifies the vendor the response is being normalized for. */
export interface StatusioTarget {
  name: string;
  slug: string | null;
  statusio_page_id: string;
  /** Public status page URL (display only). */
  url: string;
}

// --- Code mappings ---

function severityToIndicator(code: number | undefined): StatuspageSeverityIndicator {
  switch (code) {
    case 100:
      return 'none';
    case 200: // Planned Maintenance — no degradation; pageIndicator reads it at page level
      return 'none';
    case 300:
      return 'minor';
    case 400:
      return 'major';
    case 500:
    case 600:
      return 'critical';
    default:
      // Unknown code — surface as degraded rather than crashing or claiming all-clear.
      return 'minor';
  }
}

function severityToComponentStatus(code: number | undefined): StatuspageComponent['status'] {
  switch (code) {
    case 100:
      return 'operational';
    case 200:
      return 'under_maintenance';
    case 300:
      return 'degraded_performance';
    case 400:
      return 'partial_outage';
    case 500:
    case 600:
      return 'major_outage';
    default:
      return 'degraded_performance';
  }
}

function stateToStatus(code: number | undefined): string {
  switch (code) {
    case 100:
      return 'investigating';
    case 200:
      return 'identified';
    case 300:
      return 'monitoring';
    case 400:
      return 'resolved';
    default:
      return 'investigating';
  }
}

// --- Mappers (exported for tests) ---

function buildPage(raw: StatusioResponse, target: StatusioTarget): StatuspagePage {
  return {
    id: target.slug ?? target.statusio_page_id,
    name: target.name,
    time_zone: 'Etc/UTC',
    updated_at: raw.result.status_overall.updated ?? '',
    url: target.url,
  };
}

function mapIncident(
  item: StatusioIncidentItem,
  target: StatusioTarget,
  maintenanceStatus?: 'scheduled' | 'in_progress',
): StatuspageIncident {
  const messages = [...(item.messages ?? [])].sort(
    (a, b) => new Date(a.datetime ?? 0).getTime() - new Date(b.datetime ?? 0).getTime(),
  );
  const latest = messages[messages.length - 1];
  const affected = [...(item.components_affected ?? []), ...(item.containers_affected ?? [])]
    .filter((a) => a.name)
    .map((a) => ({
      code: a._id ?? '',
      name: a.name ?? '',
      new_status: '',
      old_status: '',
    }));

  const lifecycle = maintenanceStatus ?? stateToStatus(latest?.state);
  const isResolved = lifecycle === 'resolved';

  return {
    id: item._id ?? item.name ?? 'unknown',
    name: item.name ?? 'Unnamed incident',
    impact: maintenanceStatus ? 'none' : severityToIndicator(latest?.status),
    status: lifecycle,
    created_at: item.datetime_open ?? '',
    started_at: item.datetime_open ?? null,
    resolved_at: isResolved ? (latest?.datetime ?? null) : null,
    monitoring_at: null,
    page_id: target.statusio_page_id,
    components: [],
    ...(maintenanceStatus && {
      scheduled_for: item.datetime_planned_start ?? '',
      // Unset when the window publishes no planned end.
      ...(item.datetime_planned_end ? { scheduled_until: item.datetime_planned_end } : {}),
    }),
    incident_updates: messages.map((m, i) => ({
      id: `${item._id ?? 'msg'}-${i}`,
      body: htmlToText(m.details ?? ''),
      status: maintenanceStatus ?? stateToStatus(m.state),
      created_at: m.datetime ?? '',
      display_at: m.datetime ?? '',
      // Attach the incident-level affected lists to the latest update so
      // downstream affected-component extraction sees them.
      affected_components: i === messages.length - 1 && affected.length > 0 ? affected : null,
    })),
  };
}

function mapMaintenances(raw: StatusioResponse, target: StatusioTarget): StatuspageIncident[] {
  const active = (raw.result.maintenance?.active ?? []).map((m) =>
    mapIncident(m, target, 'in_progress'),
  );
  const upcoming = (raw.result.maintenance?.upcoming ?? []).map((m) =>
    mapIncident(m, target, 'scheduled'),
  );
  return [...active, ...upcoming];
}

/**
 * Normalize the page's components. A component published in more than one container
 * (Neon lists each per AWS region) becomes a Statuspage group with one leaf per
 * container, each carrying that container's own status — the component-level status
 * alone cannot say which region is degraded. A single-container component stays one
 * flat leaf.
 */
function mapComponents(raw: StatusioResponse): StatuspageComponent[] {
  const components: StatuspageComponent[] = [];
  const push = (
    id: string,
    item: StatusioComponentItem | StatusioContainerItem,
    group: boolean,
    groupId: string | null,
  ) => {
    components.push({
      id,
      name: item.name ?? 'Unknown',
      status: severityToComponentStatus(item.status_code),
      created_at: '',
      updated_at: item.updated ?? '',
      description: null,
      group,
      group_id: groupId,
      only_show_if_degraded: false,
      position: components.length,
      showcase: true,
    });
  };

  raw.result.status.forEach((c, i) => {
    const id = c.id ?? `component-${i}`;
    const containers = c.containers ?? [];
    if (containers.length <= 1) {
      push(id, c, false, null);
      return;
    }
    push(id, c, true, null);
    // Container ids repeat across components (they name regions), so the leaf id pairs them.
    containers.forEach((k, j) => {
      push(`${id}/${k.id ?? j}`, k, false, id);
    });
  });
  return components;
}

/**
 * The page indicator: the overall code's, except that 200 (Planned Maintenance) reads
 * `maintenance` only while no open incident rates above `none` — an outage outranks a
 * window, so the worst open incident rates the page instead.
 */
function pageIndicator(
  code: number | undefined,
  incidents: readonly StatuspageIncident[],
): StatuspageStatus['indicator'] {
  if (code !== 200) return severityToIndicator(code);
  let worst: StatuspageSeverityIndicator = 'none';
  for (const inc of incidents) {
    if (inc.status === 'resolved' || inc.impact === 'maintenance') continue;
    if (SEVERITY_RANK[inc.impact] > SEVERITY_RANK[worst]) worst = inc.impact;
  }
  return worst === 'none' ? 'maintenance' : worst;
}

/** Normalize a Status.io Public Status API response into a Statuspage summary. */
export function mapStatusioSummary(
  raw: StatusioResponse,
  target: StatusioTarget,
): StatuspageSummaryResponse {
  const overall = raw.result.status_overall;
  const incidents = (raw.result.incidents ?? []).map((i) => mapIncident(i, target));
  return {
    page: buildPage(raw, target),
    status: {
      indicator: pageIndicator(overall.status_code, incidents),
      description: overall.status ?? 'Unknown',
    },
    components: mapComponents(raw),
    incidents,
    scheduled_maintenances: mapMaintenances(raw, target),
  };
}

/** Normalize into the incidents-endpoint shape. */
export function mapStatusioIncidents(
  raw: StatusioResponse,
  target: StatusioTarget,
): StatuspageIncidentsResponse {
  return {
    page: buildPage(raw, target),
    incidents: (raw.result.incidents ?? []).map((i) => mapIncident(i, target)),
  };
}

/** Normalize into the scheduled-maintenances-endpoint shape. */
export function mapStatusioScheduledMaintenances(
  raw: StatusioResponse,
  target: StatusioTarget,
): StatuspageScheduledMaintenancesResponse {
  return {
    page: buildPage(raw, target),
    scheduled_maintenances: mapMaintenances(raw, target),
  };
}

// --- Fetchers ---

/** The page's Public Status API document; `signal` is the caller's cancellation. */
function fetchRaw(
  pageId: string,
  options: { signal?: AbortSignal },
): Promise<{ data: StatusioResponse; cached: boolean }> {
  const { cacheTtlMs, fetchTimeoutMs } = getServerConfig();
  const url = `${STATUSIO_API_BASE}${pageId}`;
  return fetchCached<StatusioResponse>(
    url,
    cacheTtlMs,
    fetchTimeoutMs,
    async (res) => {
      const body: unknown = await res.json();
      if (!ResponseEnvelopeSchema.safeParse(body).success) {
        throw serviceUnavailable(
          `${url} returned a body without the result.status_overall object and result.status list the Status.io Public Status API publishes.`,
          { reason: 'statuspage_unavailable', url },
        );
      }
      return body as StatusioResponse;
    },
    options,
  );
}

export async function fetchStatusioSummary(
  target: StatusioTarget,
  options: { signal?: AbortSignal } = {},
): Promise<{ data: StatuspageSummaryResponse; cached: boolean }> {
  const { data, cached } = await fetchRaw(target.statusio_page_id, options);
  return { data: mapStatusioSummary(data, target), cached };
}

export async function fetchStatusioIncidents(
  target: StatusioTarget,
  options: { signal?: AbortSignal } = {},
): Promise<{ data: StatuspageIncidentsResponse; cached: boolean }> {
  const { data, cached } = await fetchRaw(target.statusio_page_id, options);
  return { data: mapStatusioIncidents(data, target), cached };
}

export async function fetchStatusioScheduledMaintenances(
  target: StatusioTarget,
  options: { signal?: AbortSignal } = {},
): Promise<{ data: StatuspageScheduledMaintenancesResponse; cached: boolean }> {
  const { data, cached } = await fetchRaw(target.statusio_page_id, options);
  return { data: mapStatusioScheduledMaintenances(data, target), cached };
}
