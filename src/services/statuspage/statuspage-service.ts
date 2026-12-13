/**
 * @fileoverview Statuspage service — fetches Atlassian Statuspage v2 endpoints and the
 * page's history archive, with an in-memory cache.
 * @module services/statuspage/statuspage-service
 */

import { z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { fetchCached } from '@/utils/cached-fetch.js';
import { htmlToText } from '@/utils/html-to-text.js';
import type {
  StatuspageHistoryResponse,
  StatuspageIncident,
  StatuspageIncidentsResponse,
  StatuspageScheduledMaintenancesResponse,
  StatuspageSummaryResponse,
} from './types.js';
import {
  StatuspageHistoryResponseSchema,
  StatuspageIncidentsResponseSchema,
  StatuspageScheduledMaintenancesResponseSchema,
  StatuspageSummaryResponseSchema,
} from './types.js';

/**
 * Fetch one Statuspage endpoint, gating the decoded body against `schema`
 * before it is cached or returned. The gate runs inside the fetch's parse step so
 * a non-conforming payload is never cached, and it returns the original body so
 * unknown vendor fields survive. `toPlainText` then converts the body's update text
 * in place, so it is converted once per fetch and cached converted. `kind` names the
 * endpoint in the rejection, whose cause is the schema's verdict. `timeoutMs` replaces
 * the configured fetch timeout for this request; `signal` is the caller's cancellation.
 */
async function fetchEndpoint<T>(
  baseUrl: string,
  path: string,
  schema: z.ZodType,
  kind: string,
  toPlainText: (body: T) => void,
  { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ data: T; cached: boolean }> {
  const { cacheTtlMs, fetchTimeoutMs } = getServerConfig();
  const url = `${baseUrl}${path}`;
  return await fetchCached<T>(
    url,
    cacheTtlMs,
    timeoutMs ?? fetchTimeoutMs,
    async (res) => {
      const body: unknown = await res.json();
      const verdict = schema.safeParse(body);
      if (!verdict.success) {
        throw serviceUnavailable(
          `${url} did not return a valid Atlassian Statuspage ${kind} payload — ` +
            `the response parsed as JSON but does not carry the expected Statuspage fields.`,
          { reason: 'statuspage_unavailable', url },
          { cause: verdict.error },
        );
      }
      toPlainText(body as T);
      return body as T;
    },
    { signal },
  );
}

/**
 * True when `err` is the shape gate's rejection of a JSON body that is missing a
 * top-level field of the endpoint's payload (`page`, `incidents`, …) or is not an object
 * at all — a JSON API, but not a Statuspage one. A body that carries those fields with a
 * record or value off the known schema (a new indicator value, say) is still a Statuspage
 * payload, and a body that is not JSON never reaches the gate, so neither counts.
 */
export function lacksStatuspageFields(err: unknown): boolean {
  return (
    err instanceof McpError &&
    err.cause instanceof z.ZodError &&
    err.cause.issues.some((issue) => issue.path.length <= 1)
  );
}

/** Render every update body of `incidents` — HTML on many pages — as plain text, in place. */
function convertUpdateBodies(incidents: readonly StatuspageIncident[] | undefined): void {
  for (const incident of incidents ?? []) {
    for (const update of incident.incident_updates) update.body = htmlToText(update.body);
  }
}

/**
 * Every fetch takes the caller's cancellation as `signal`: once it aborts, no request is
 * sent and the one in flight is abandoned, rejecting with the caller's abort.
 */
export class StatuspageService {
  fetchSummary(
    baseUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ data: StatuspageSummaryResponse; cached: boolean }> {
    return fetchEndpoint<StatuspageSummaryResponse>(
      baseUrl,
      '/api/v2/summary.json',
      StatuspageSummaryResponseSchema,
      'summary',
      (body) => {
        convertUpdateBodies(body.incidents);
        convertUpdateBodies(body.scheduled_maintenances);
      },
      options,
    );
  }

  fetchIncidents(
    baseUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ data: StatuspageIncidentsResponse; cached: boolean }> {
    return fetchEndpoint<StatuspageIncidentsResponse>(
      baseUrl,
      '/api/v2/incidents.json',
      StatuspageIncidentsResponseSchema,
      'incidents',
      (body) => convertUpdateBodies(body.incidents),
      options,
    );
  }

  fetchUnresolvedIncidents(
    baseUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ data: StatuspageIncidentsResponse; cached: boolean }> {
    return fetchEndpoint<StatuspageIncidentsResponse>(
      baseUrl,
      '/api/v2/incidents/unresolved.json',
      StatuspageIncidentsResponseSchema,
      'unresolved incidents',
      (body) => convertUpdateBodies(body.incidents),
      options,
    );
  }

  fetchScheduledMaintenances(
    baseUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ data: StatuspageScheduledMaintenancesResponse; cached: boolean }> {
    return fetchEndpoint<StatuspageScheduledMaintenancesResponse>(
      baseUrl,
      '/api/v2/scheduled-maintenances.json',
      StatuspageScheduledMaintenancesResponseSchema,
      'scheduled maintenances',
      (body) => convertUpdateBodies(body.scheduled_maintenances),
      options,
    );
  }

  fetchUpcomingScheduledMaintenances(
    baseUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ data: StatuspageScheduledMaintenancesResponse; cached: boolean }> {
    return fetchEndpoint<StatuspageScheduledMaintenancesResponse>(
      baseUrl,
      '/api/v2/scheduled-maintenances/upcoming.json',
      StatuspageScheduledMaintenancesResponseSchema,
      'upcoming scheduled maintenances',
      (body) => convertUpdateBodies(body.scheduled_maintenances),
      options,
    );
  }

  fetchActiveScheduledMaintenances(
    baseUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ data: StatuspageScheduledMaintenancesResponse; cached: boolean }> {
    return fetchEndpoint<StatuspageScheduledMaintenancesResponse>(
      baseUrl,
      '/api/v2/scheduled-maintenances/active.json',
      StatuspageScheduledMaintenancesResponseSchema,
      'active scheduled maintenances',
      (body) => convertUpdateBodies(body.scheduled_maintenances),
      options,
    );
  }

  /**
   * One page of the quarterly history archive the status page renders its
   * "Incident History" view from. Undocumented and served per host: some pages
   * answer 404, and a redirecting host may drop `?page=`. Each record's `message`
   * carries the same markup as a v2 update body and is converted the same way.
   * `timeoutMs`, when given, replaces the configured fetch timeout for this page, so a
   * walk across pages can hold them all to one limit.
   */
  fetchHistory(
    baseUrl: string,
    page: number,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ data: StatuspageHistoryResponse; cached: boolean }> {
    return fetchEndpoint<StatuspageHistoryResponse>(
      baseUrl,
      `/history.json?page=${page}`,
      StatuspageHistoryResponseSchema,
      'history',
      (body) => {
        for (const month of body.months) {
          for (const record of month.incidents) record.message = htmlToText(record.message);
        }
      },
      options,
    );
  }
}

// --- Init/accessor pattern ---

let _service: StatuspageService | undefined;

export function initStatuspageService(): void {
  _service = new StatuspageService();
}

export function getStatuspageService(): StatuspageService {
  if (!_service)
    throw new Error('StatuspageService not initialized — call initStatuspageService() in setup()');
  return _service;
}
