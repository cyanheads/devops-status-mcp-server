/**
 * @fileoverview Tool to fetch incident history and scheduled maintenance windows for a vendor.
 * @module mcp-server/tools/definitions/devops-get-incidents.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  fetchIncidentioDataAvailableSince,
  INCIDENTIO_DEFAULT_WINDOW_DAYS,
  readIncidentioHistory,
} from '@/services/status-adapters/incidentio-adapter.js';
import type { BackendHistory } from '@/services/status-adapters/status-dispatch.js';
import {
  fetchVendorActiveScheduledMaintenances,
  fetchVendorIncidents,
  fetchVendorScheduledMaintenances,
  fetchVendorUnresolvedIncidents,
  fetchVendorUpcomingScheduledMaintenances,
  isNotServed,
  rawTargetRejection,
  vendorHistory,
} from '@/services/status-adapters/status-dispatch.js';
import type { HistoryRecord, HistoryWalk } from '@/services/statuspage/incident-history.js';
import { readIncidentHistory } from '@/services/statuspage/incident-history.js';
import type {
  StatuspageIncident,
  StatuspageIncidentsResponse,
} from '@/services/statuspage/types.js';
import type { ResolvedVendor } from '@/services/vendor-registry/vendor-registry-service.js';
import { getVendorRegistryService } from '@/services/vendor-registry/vendor-registry-service.js';
import { clampMax } from '@/utils/input-bounds.js';
import { newestFirst } from '@/utils/newest-first.js';
import { assertSafeUrl, ssrfRejectionMessage } from '@/utils/ssrf-guard.js';
import { vendorInline, vendorQuote } from '@/utils/vendor-markdown.js';
import { hasEveryTerm, toTerms } from '@/utils/word-match.js';
import { productSlugsNotice, renderWindowEnd } from './devops-vendor-result.js';

/**
 * How far back the history archive is read, which bounds the history pages one call
 * reads. It bounds the archive walk only: records the live feeds return are kept or left
 * out by `since` and `until` as the caller sent them.
 */
const HISTORY_MAX_MONTHS = 24;

/** Most incidents one page returns; a larger `limit` is served at this. */
const LIMIT_MAX = 50;

const DAY_MS = 86_400_000;

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

function durationMinutes(
  startedAt: string | null | undefined,
  resolvedAt: string | null,
): number | null {
  if (!startedAt || !resolvedAt) return null;
  const start = new Date(startedAt).getTime();
  const end = new Date(resolvedAt).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  // Statuspage data is vendor-authored — inverted timestamps (resolved_at before
  // started_at) occur in the wild and would yield a nonsense negative duration.
  if (end < start) return null;
  return Math.round((end - start) / 60_000);
}

type IncidentSource = 'api' | 'history';

function normalizeIncident(i: StatuspageIncident, isScheduled: boolean) {
  // Oldest first; an update with no readable timestamp counts as the oldest.
  const updates = [...i.incident_updates].sort((a, b) => newestFirst(b.created_at, a.created_at));

  const affectedComponents = [
    ...new Set(i.incident_updates.flatMap((u) => (u.affected_components ?? []).map((c) => c.name))),
  ];

  return {
    id: i.id,
    name: i.name,
    impact: (isScheduled ? 'maintenance' : i.impact) as
      | 'none'
      | 'minor'
      | 'major'
      | 'critical'
      | 'maintenance',
    status: i.status,
    created_at: i.created_at,
    started_at: i.started_at ?? null,
    resolved_at: i.resolved_at ?? null,
    scheduled_for: i.scheduled_for ?? null,
    scheduled_until: i.scheduled_until ?? null,
    duration_minutes: durationMinutes(i.started_at, i.resolved_at),
    shortlink: i.shortlink ?? null,
    affected_components: affectedComponents,
    ...(i.affected_locations ? { affected_locations: i.affected_locations } : {}),
    updates: updates.map((u) => ({
      status: u.status,
      body: u.body,
      created_at: u.created_at,
    })),
    update_count: updates.length,
    source: 'api' as IncidentSource,
  };
}

type Incident = ReturnType<typeof normalizeIncident>;

/**
 * A history-archive record in the incident shape. The archive carries only the
 * title, impact, displayed span, and latest update message, so the fields it has
 * no counterpart for are null or empty rather than inferred. A record with no end
 * has no published lifecycle stage — it may be open, in progress, or cancelled —
 * so its status is `unknown`.
 */
function normalizeHistoryRecord(r: HistoryRecord, baseUrl: string): Incident {
  const status = r.end ? 'resolved' : 'unknown';
  return {
    id: r.code,
    name: r.name,
    impact: r.impact,
    status,
    created_at: r.start,
    started_at: null,
    resolved_at: r.end,
    scheduled_for: null,
    scheduled_until: null,
    duration_minutes: null,
    shortlink: `${baseUrl}/incidents/${r.code}`,
    affected_components: [],
    updates: [{ status, body: r.message, created_at: r.end ?? r.start }],
    update_count: 1,
    source: 'history',
  };
}

/** A maintenance read: the windows in the entry's scope, and every window the feed returned. */
interface PublishedMaintenances {
  /** Component-scope ids resolved for a shared status page, reused by secondary reads. */
  scopeIds?: ReadonlySet<string> | undefined;
  /** Every window the feed returned, before a component scope narrowed them. */
  upstreamWindows: StatuspageIncident[];
  /** The windows touching the entry's components; every window for an unscoped entry. */
  windows: StatuspageIncident[];
}

/**
 * Scheduled maintenances, or null when the page publishes no maintenance feed: its
 * maintenance endpoint answers 404 or 410 while its incident feed serves, as on the
 * Statuspage-compatible pages that leave that endpoint out. The 404 alone is no proof —
 * a base URL that is not a Statuspage page answers the same — so `incidentsServe` must
 * settle first: the incidents fetch already in flight beside this one, or one started
 * only on this path. Its failure is the call's (for a raw URL, `statuspage_not_found`
 * when incidents.json is not served either). `signal` is the caller's cancellation.
 */
async function fetchPublishedMaintenances(
  vendor: ResolvedVendor,
  incidentsServe: () => Promise<unknown>,
  options: { signal?: AbortSignal },
): Promise<PublishedMaintenances | null> {
  try {
    const { data, upstreamMaintenances, scopeIds } = await fetchVendorScheduledMaintenances(
      vendor,
      options,
    );
    return {
      windows: data.scheduled_maintenances,
      upstreamWindows: upstreamMaintenances,
      scopeIds,
    };
  } catch (err) {
    // The caller's abort is no answer from the page, whatever its reason looks like.
    options.signal?.throwIfAborted();
    if (!isNotServed(err)) throw err;
    await incidentsServe();
    return null;
  }
}

/** Merge records by `id`, keeping the first occurrence (primary first, then unseen extras). */
function mergeById(
  primary: readonly StatuspageIncident[],
  ...extras: readonly (readonly StatuspageIncident[])[]
): StatuspageIncident[] {
  const seen = new Set(primary.map((record) => record.id));
  const merged = [...primary];
  for (const list of extras) {
    for (const record of list) {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      merged.push(record);
    }
  }
  return merged;
}

const ACTIVE_MAINTENANCE_STATUSES = new Set(['in_progress', 'verifying']);

function maintenanceRank(status: string): number {
  if (ACTIVE_MAINTENANCE_STATUSES.has(status)) return 0;
  if (status === 'scheduled') return 1;
  return 2;
}

/** Ascending by ISO 8601 timestamp, with missing or unreadable timestamps last. */
function earliestFirst(a: string | null | undefined, b: string | null | undefined): number {
  const time = (at: string | null | undefined) => {
    const ms = at ? Date.parse(at) : Number.NaN;
    return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
  };
  const [x, y] = [time(a), time(b)];
  return x === y ? 0 : x - y;
}

/**
 * Order merged Statuspage maintenance windows under `filter: "scheduled"`: active
 * (`in_progress` / `verifying`) first, then upcoming (`scheduled`) soonest-first by
 * `scheduled_for`, then completed/other newest-first.
 */
function compareScheduledWindows(a: Incident, b: Incident): number {
  const rankA = maintenanceRank(a.status);
  const rankDiff = rankA - maintenanceRank(b.status);
  if (rankDiff !== 0) return rankDiff;
  if (rankA < 2) {
    return (
      earliestFirst(a.scheduled_for, b.scheduled_for) || newestFirst(a.created_at, b.created_at)
    );
  }
  return (
    newestFirst(a.scheduled_for || a.created_at, b.scheduled_for || b.created_at) ||
    newestFirst(a.created_at, b.created_at)
  );
}

function errorDetail(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\.$/, '');
}

type SecondaryMaintenancesResult = PromiseSettledResult<{
  data: { scheduled_maintenances: StatuspageIncident[] };
  upstreamMaintenances: StatuspageIncident[];
} | null>;

/**
 * Reconcile secondary Statuspage maintenance reads (`upcoming.json` and `active.json`)
 * against the primary 50-window list: merge surviving windows by id, compute whether
 * upcoming/active windows are covered without a gap, and produce a disclosure notice for
 * any secondary feed that failed.
 */
function reconcileSecondaryMaintenances(
  primary: PublishedMaintenances,
  upcomingResult: SecondaryMaintenancesResult,
  activeResult: SecondaryMaintenancesResult,
): { windows: StatuspageIncident[]; upcomingCovered: boolean; failureNotice: string | null } {
  const upcoming =
    upcomingResult.status === 'fulfilled' && upcomingResult.value !== null
      ? upcomingResult.value
      : null;
  const active =
    activeResult.status === 'fulfilled' && activeResult.value !== null ? activeResult.value : null;

  const windows = mergeById(
    primary.windows,
    active?.data.scheduled_maintenances ?? [],
    upcoming?.data.scheduled_maintenances ?? [],
  );

  const earliestWindow = earliestStart(primary.upstreamWindows);
  const primaryIds = new Set(primary.upstreamWindows.map((w) => w.id));
  const upcomingCovered =
    upcoming !== null &&
    active !== null &&
    ((earliestWindow !== null && earliestWindow <= Date.now()) ||
      upcoming.upstreamMaintenances.length === 0 ||
      upcoming.upstreamMaintenances.some((w) => primaryIds.has(w.id)));

  const upcomingFailed = upcomingResult.status === 'rejected';
  const activeFailed = activeResult.status === 'rejected';
  const failureNotice =
    upcomingFailed && activeFailed
      ? `The vendor's upcoming and active maintenance feeds could not be read (upcoming: ${errorDetail(upcomingResult.reason)}; active: ${errorDetail(activeResult.reason)}), so soonest upcoming and in-progress windows may be missing.`
      : upcomingFailed
        ? `The vendor's upcoming-maintenance feed could not be read (${errorDetail(upcomingResult.reason)}), so soonest upcoming windows may be missing.`
        : activeFailed
          ? `The vendor's active-maintenance feed could not be read (${errorDetail(activeResult.reason)}), so in-progress maintenance windows may be missing.`
          : null;

  return { windows, upcomingCovered, failureNotice };
}

function secondaryUnresolvedFailureGuidance(err: unknown): string {
  return `The vendor's unresolved-incidents feed could not be read (${errorDetail(err)}), so open incidents older than the 50-incident window may be missing.`;
}

const ACTIVE_INCIDENT_STATUSES: readonly string[] = ['investigating', 'identified', 'monitoring'];

/** Incident statuses each non-scheduled filter keeps; null keeps every incident. */
const INCIDENT_STATUSES: Record<'all' | 'active' | 'resolved', readonly string[] | null> = {
  all: null,
  active: ACTIVE_INCIDENT_STATUSES,
  resolved: ['resolved', 'postmortem'],
};

/** The earliest date the history archive is read back to, on the UTC date of `now`. */
function historyFloor(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - HISTORY_MAX_MONTHS, now.getUTCDate()),
  )
    .toISOString()
    .slice(0, 10);
}

/** The fields a start is read from, on a vendor feed's record or a normalized one. */
interface DatedRecord {
  created_at: string;
  scheduled_for?: string | null | undefined;
  started_at?: string | null | undefined;
}

/**
 * The instant `since` and `until` compare a record on: `scheduled_for` for a maintenance
 * window, else the earlier of `started_at` and `created_at`. Statuspage puts the entered
 * event time in `started_at` on a backdated post and in `created_at` on a retroactive one,
 * and Google Cloud's `begin` precedes `created`, so the earlier of the two is the start.
 * Only a value that parses counts — `new Date(null)` is the epoch and `Math.min` with NaN
 * is NaN — and a record with neither is NaN, outside every range.
 */
function recordStart(record: DatedRecord): number {
  const scheduled = record.scheduled_for ?? null;
  if (scheduled !== null) return Date.parse(scheduled);
  const created = Date.parse(record.created_at);
  const started = record.started_at ? Date.parse(record.started_at) : Number.NaN;
  if (Number.isNaN(started)) return created;
  return Number.isNaN(created) ? started : Math.min(started, created);
}

/** The earliest start among `records`, in ms, or null when none has one that parses. */
function earliestStart(records: readonly DatedRecord[]): number | null {
  const starts = records.map(recordStart).filter((ms) => !Number.isNaN(ms));
  return starts.length === 0 ? null : Math.min(...starts);
}

const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The UTC date of the earliest start among `records`, or null when none has one. */
function oldestStartDate(records: readonly DatedRecord[]): string | null {
  const earliest = earliestStart(records);
  return earliest === null ? null : utcDate(earliest);
}

type IncidentFilter = 'all' | 'active' | 'resolved' | 'scheduled';

/**
 * The filters that can return more than the one that just came back empty, or null when
 * none can. Recommending the filter the caller passed, or one the backend can never
 * satisfy, sends them back for a second empty result.
 *
 * `active`, `resolved`, and `scheduled` are disjoint, and `all` is their union, so only
 * the other disjoint filters this backend serves can hold anything new — and `all` adds
 * something only when one of them can. On a feed with no resolved history and no
 * maintenance windows, an empty `active` leaves nothing to offer. An empty `all` never
 * reaches here — it is answered on its own below, because every narrower filter is empty
 * by construction once `all` is.
 */
function alternativeFilters(
  history: BackendHistory,
  used: IncidentFilter,
): IncidentFilter[] | null {
  const disjoint: IncidentFilter[] = ['active'];
  if (history.resolved !== 'none') disjoint.push('resolved');
  if (history.scheduledMaintenance) disjoint.push('scheduled');
  const others = disjoint.filter((f) => f !== used);
  return others.length === 0 ? null : ['all', ...others];
}

/** Filters rendered for a guidance sentence, e.g. `"all" or "active"`. */
function quoteFilters(filters: readonly IncidentFilter[]): string {
  return filters.map((f) => `"${f}"`).join(' or ');
}

/** What the date range and `match` removed from the filter's matches, step by step. */
interface Narrowing {
  /** Matches left out for starting after `until`. */
  afterUntil: number;
  /** Matches left out for starting before `since`. */
  beforeSince: number;
  /**
   * The start date of the oldest record a feed with no history archive behind it returned,
   * when the date range reaches back past it: on a recent-window feed, a `since` earlier
   * than it or an `until` with no `since`; on a whole-history feed, an `until` earlier than
   * it. Otherwise null, as it is when the feed returned no record.
   */
  feedStart: string | null;
  /** The earliest date the history archive is read back to on this call's clock. */
  historyFloor: string;
  /**
   * True on an incident.io vendor, whose history `since` reads is its own incident list one
   * calendar quarter at a time, full records with no archive behind them.
   */
  historyWindows: boolean;
  /**
   * Records the call read before `filter` (left after the entry's component scope, plus the
   * history records it added), or null when it read no incident feed (filter: 'scheduled').
   * At zero, the other incident filter and `all` hold nothing an empty one did not.
   */
  incidentRecords: number | null;
  /**
   * The ceiling the vendor's own maintenance feed imposed on this call, or null. Like
   * upstreamCeiling, its notice names the way to the windows past it.
   */
  maintenanceCeiling: number | null;
  /** True when `match` also reads location names and IDs, which Google Cloud and AWS list. */
  matchesLocations: boolean;
  since: string | undefined;
  /** The terms `match` was read as, each a word or hyphen-joined words; empty when it is unset. */
  terms: string[];
  /** Matches inside the date range that `match` left out. */
  unmatched: number;
  until: string | undefined;
  /**
   * The ceiling the vendor's own feed imposed on this call, or null. Its notice names the
   * way to the incidents past it, so the date-range notice leaves that to it.
   */
  upstreamCeiling: number | null;
}

/** The filter plus the date range the caller set, e.g. `filter "all" (since 2026-09-01)`. */
function describeFilter(filter: IncidentFilter, { since, until }: Narrowing): string {
  const range = [
    ...(since === undefined ? [] : [`since ${since}`]),
    ...(until === undefined ? [] : [`until ${until}`]),
  ];
  return `filter "${filter}"${range.length > 0 ? ` (${range.join(', ')})` : ''}`;
}

/** Why a date range that left nothing did so, and how to widen it. */
function dateRangeGuidance(
  name: string,
  filter: IncidentFilter,
  history: BackendHistory,
  url: string,
  {
    since,
    until,
    beforeSince,
    afterUntil,
    feedStart,
    historyFloor,
    historyWindows,
    upstreamCeiling,
    maintenanceCeiling,
  }: Narrowing,
): string {
  if (until === undefined) {
    return (
      `No incidents matching filter "${filter}" for ${name} started on or after ${since}; ` +
      `${beforeSince} older match${plural(beforeSince, ' was', 'es were')} left out by since. ` +
      'Pass an earlier since, or omit it for the most recent incidents regardless of date.'
    );
  }
  /**
   * Where a feed that carries its page's whole history starts; feedStart is set on one only
   * when the range ends before that. On a recent-window feed, feedStartGuidance (composed
   * after this) says where it starts instead.
   */
  const historyStart =
    history.wholeHistory && feedStart !== null
      ? ` ${name}'s status feed carries its status page's whole history, which starts on ${feedStart}; the page publishes nothing older.`
      : '';
  if (since === undefined) {
    const matches = `No incidents matching filter "${filter}" for ${name} started on or before ${until}: all ${afterUntil} match${plural(afterUntil, '', 'es')} started after it.`;
    if (!history.historyPages) return `${matches}${historyStart}`;
    // A ceiling notice that follows names the way to older incidents: since, or the status page.
    if (until < historyFloor) {
      const page =
        upstreamCeiling === null && maintenanceCeiling === null
          ? ` See ${url} for earlier history.`
          : '';
      const reach = historyWindows ? 'Incident history' : "The status page's history archive";
      return `${matches} ${reach} is read back ${HISTORY_MAX_MONTHS} months at most, to ${historyFloor}, so since cannot reach incidents that started on or before ${until}.${page}`;
    }
    // On incident.io, the default-window notice that follows says how far since reaches.
    if (historyWindows) return matches;
    return upstreamCeiling === null
      ? `${matches} Add since (up to ${HISTORY_MAX_MONTHS} months back) to also read the status page's history archive, which reaches incidents older than the ones its status API returns.`
      : matches;
  }
  const leftOut = [
    ...(beforeSince > 0
      ? [`${beforeSince} earlier match${plural(beforeSince, ' was', 'es were')} left out by since`]
      : []),
    ...(afterUntil > 0
      ? [`${afterUntil} later match${plural(afterUntil, ' was', 'es were')} left out by until`]
      : []),
  ];
  // On incident.io, historyFloorGuidance alone gives the date its read stopped at.
  const floor =
    history.historyPages && !historyWindows && since < historyFloor
      ? ` The history archive is read back to ${historyFloor} at most, so before that date ` +
        'only records the status API still returns are reachable.'
      : '';
  // A range reaching back past where a feed with no archive starts holds nothing older a wider
  // range would add; feedStartGuidance, composed after this, or historyStart says where it starts.
  const widen =
    feedStart === null
      ? ' Widen the range, or omit since and until for the most recent incidents regardless of date.'
      : '';
  return (
    `No incidents matching filter "${filter}" for ${name} started between ${since} and ${until}; ` +
    `${leftOut.join(' and ')}.${widen}${floor}${historyStart}`
  );
}

/**
 * Why this call returned nothing, in terms of what the caller asked for and what
 * the vendor's backend can serve. `matched` counts the incidents left after the
 * filter, date range, and `match` — before offset/limit windowing — so a positive
 * value means the offset overshot them. The steps narrow in order (filter, then date
 * range, then `match`), so the last step that left out a match is the one that emptied
 * the result.
 */
function emptyResultGuidance(
  name: string,
  filter: IncidentFilter,
  offset: number,
  matched: number,
  history: BackendHistory,
  url: string,
  narrowing: Narrowing,
): string {
  if (matched > 0) {
    const terms = narrowing.terms.length > 0 ? ` with match "${narrowing.terms.join(' ')}"` : '';
    return `offset ${offset} is past the end of this result: ${describeFilter(filter, narrowing)}${terms} matched ${matched} incident${plural(matched, '', 's')} for ${name}, so the valid offsets are 0–${matched - 1}. Call again with a lower offset.`;
  }
  if (narrowing.unmatched > 0) {
    const { unmatched, terms, matchesLocations } = narrowing;
    const fields = matchesLocations
      ? 'title, affected components, or affected locations'
      : 'title or affected components';
    const text = matchesLocations
      ? 'the title, one component name, or one location name or ID'
      : 'the title or one component name';
    // A term reads back hyphen-joined, so a hyphen marks one whose words must sit together.
    const phrase = terms.some((term) => term.includes('-'))
      ? ` A hyphenated term matches only where its words appear together, in that order, within ${text}; spaces between its words let each match on its own.`
      : '';
    return `${unmatched} incident${plural(unmatched, '', 's')} for ${name} matched ${describeFilter(filter, narrowing)}, but none has every term of "${terms.join(' ')}" in its ${fields}.${phrase} Use fewer or broader terms, or omit match. History-archive records, and vendors that publish no components, match on title only.`;
  }
  if (narrowing.beforeSince + narrowing.afterUntil > 0) {
    return dateRangeGuidance(name, filter, history, url, narrowing);
  }
  if (filter === 'all') {
    /**
     * "all" spans every event the vendor's feed returned, so the narrower filters are
     * empty by construction — naming one here would send the caller back for another
     * empty result. At either feed's ceiling, an "all" the date range and match left whole
     * is empty only because the entry's component scope left out every record the shared
     * page's feeds returned, and older in-scope records can sit past the ceiling: its
     * notice, which follows, names the way to them. Otherwise the vendor's own page is the
     * only place left to look.
     */
    if (narrowing.upstreamCeiling !== null || narrowing.maintenanceCeiling !== null) {
      return `None of the incidents or maintenance windows ${name}'s status feed returned touch ${name}'s components, so the narrower filters have nothing to return either.`;
    }
    return (
      `${name} currently lists no incidents and no maintenance windows at all. Filter "all" ` +
      'already spans everything its status feed publishes, so the narrower filters have ' +
      `nothing to return either. See ${url} to confirm on the vendor's own status page.`
    );
  }

  const suggested = alternativeFilters(history, filter);
  if (suggested === null) {
    // `active` is always servable, so only an empty `active` can leave nothing to offer.
    return (
      `${name} currently lists no open incidents. Its status feed publishes only currently-open ` +
      'events and keeps no resolved history or maintenance windows, so no other filter can ' +
      `return more. See ${url} to confirm on the vendor's own status page.`
    );
  }
  const alternatives = quoteFilters(suggested);
  /**
   * since and until are accepted only with "all" and "resolved", so on a call that set either,
   * each suggested filter that takes neither says to drop them or following it is rejected.
   */
  const rangeSet = narrowing.since !== undefined || narrowing.until !== undefined;
  const rangeless = suggested.filter((f) => f === 'active' || f === 'scheduled');
  const dropRange =
    rangeSet && rangeless.length > 0
      ? ` Drop since and until for ${quoteFilters(rangeless)}, which ${rangeless.length === 1 ? 'accepts' : 'accept'} neither.`
      : '';
  if (narrowing.incidentRecords === 0) {
    /**
     * The call read no incident record, so the other incident filter and `all` read the same
     * empty list; only `scheduled`, which reads the maintenance feed, can return more. At
     * the feed's ceiling, the entry's component scope left out every record the shared page
     * returned, and the ceiling notice that follows names the way to older ones.
     */
    const lead =
      narrowing.upstreamCeiling !== null
        ? `None of the incidents ${name}'s status feed returned touch ${name}'s components.`
        : `${name} currently lists no incidents.`;
    const caveat =
      filter !== 'resolved'
        ? ''
        : history.resolved === 'none'
          ? ' It publishes currently-open events with no resolution lifecycle, so filter: "resolved" can never return incidents for it.'
          : history.resolved === 'current'
            ? ' It publishes only the incidents its status page currently lists, so older resolved history is not retrievable from it.'
            : '';
    const next = history.scheduledMaintenance
      ? ` Try filter: "scheduled"${rangeSet ? ' without since or until' : ''} for its maintenance windows.`
      : narrowing.upstreamCeiling !== null
        ? ''
        : ` See ${url} to confirm on the vendor's own status page.`;
    return `${lead}${caveat}${next}`;
  }
  if (filter === 'resolved' && history.resolved === 'none') {
    return (
      `${name} publishes currently-open events with no resolution lifecycle, so ` +
      `filter: "resolved" can never return incidents for it. Try filter: ${alternatives}.${dropRange}`
    );
  }
  if (filter === 'resolved' && history.resolved === 'current') {
    return (
      `${name} publishes only the incidents its status page currently lists, and it lists no ` +
      `resolved one now; older resolved history is not retrievable from it. Try filter: ${alternatives}.${dropRange}`
    );
  }
  if (filter === 'scheduled' && !history.scheduledMaintenance) {
    return (
      `${name} publishes no scheduled-maintenance feed, so filter: "scheduled" is always ` +
      `empty for it. Try filter: ${alternatives}.`
    );
  }
  return `No incidents matched filter "${filter}" for ${name}. Try filter: ${alternatives}.${dropRange}`;
}

/**
 * State that the vendor's own feed, not this tool's window, bounded the history. The
 * omitted incidents are unreachable at any offset: `sinceReaches` is true when since would
 * reach them through the status page's history archive, and otherwise the vendor's status
 * page is the only path to them. Whether a page publishes an archive is known only once since
 * reads it, so the since path keeps the status page for a page that publishes none.
 */
function upstreamCeilingGuidance(ceiling: number, url: string, sinceReaches: boolean): string {
  return sinceReaches
    ? `The vendor's status API returns at most ${ceiling} incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable at any offset. Set since to reach them through the status page's history archive, ${HISTORY_MAX_MONTHS} months back at most, where the page publishes one; where it publishes none, see ${url} for the older history.`
    : `The vendor's status API returns at most ${ceiling} incidents per fetch and offers no pagination, so incidents older than the oldest one it returned are not reachable through this tool at any offset. See ${url} for the older history.`;
}

/**
 * Where the windows a maintenance feed at its ceiling left out can still be read:
 * - `since` — this call read no archive, and filter "all" with since would read the
 *   completed ones from the status page's history archive;
 * - `upcoming` — this call read the archive back to since, which holds completed windows
 *   only, so only the upcoming ones before the feed's earliest window are missing;
 * - `partial` — this call read the archive, but not back to since;
 * - `page` — no archive read reaches them: the entry reads none, the range ends before
 *   the archive floor, or the feed's list already reaches back past that floor.
 */
type MaintenanceReach = 'since' | 'upcoming' | 'partial' | 'page';

/**
 * State that the vendor's maintenance feed, not this tool's window, bounded the windows
 * listed: it keeps the most recent windows by start, so the ones starting before the
 * earliest it returned (`earliestMs`, null when no window's start parses) are missing at
 * every offset. `url` is null when the incident-ceiling notice beside it already names the
 * status page, which then appears in the composed notice once.
 */
function maintenanceCeilingGuidance(
  ceiling: number,
  earliestMs: number | null,
  reach: MaintenanceReach,
  url: string | null,
  upcomingCovered: boolean,
): string {
  const windows = reach === 'upcoming' ? 'upcoming windows' : 'windows';
  const boundary = earliestMs === null ? '' : `, which starts on ${utcDate(earliestMs)},`;
  const lead = `The vendor's scheduled-maintenance feed returns at most ${ceiling} windows per fetch, the most recent by start, and offers no pagination, so ${windows} starting before the earliest one it returned${boundary}`;
  const archive = `the status page's history archive, ${HISTORY_MAX_MONTHS} months back at most, where the page publishes one`;
  switch (reach) {
    case 'since':
      return !upcomingCovered
        ? `${lead} are not reachable at any offset, upcoming ones included; filter: "all" with since reads the completed ones from ${archive}, and ${url ?? 'the status page'} lists the rest.`
        : `${lead} are not reachable at any offset; filter: "all" with since reads those completed windows from ${archive}${url === null ? '' : `, and ${url} lists them where it publishes none`}.`;
    case 'upcoming':
      return `${lead} are not reachable at any offset: the history archive holds completed windows only, so ${url === null ? 'only the status page lists them' : `see ${url} for them`}.`;
    case 'partial':
      return `${lead} come back only from the history archive, which holds completed windows and was not read back to since; ${url === null ? 'the status page lists the rest' : `see ${url} for the rest`}.`;
    case 'page':
      return `${lead} are not reachable through this tool at any offset; ${url === null ? 'the status page lists them' : `see ${url} for them`}.`;
  }
}

/** What a history read reports about how far it reached, whichever reader ran it. */
type HistoryReach = Omit<HistoryWalk, 'records'>;

/**
 * State how far history was read when it stopped short of `since`, so the result is not
 * taken as complete back to that date. `windows` marks an incident.io read, whose default
 * window is the part of the result read without it.
 */
function historyGapGuidance(
  name: string,
  since: string,
  walk: HistoryReach,
  windows: boolean,
): string {
  const gap = walk.gap?.replace(/\.$/, '');
  if (walk.readBackTo !== null) {
    const subject = windows ? `${name}'s incident history` : `The ${name} history archive`;
    return `${subject} was read back to ${walk.readBackTo}, not to ${since}: ${gap}. Incidents between those two dates may be missing.`;
  }
  return windows
    ? `${name}'s incident history past its default ${INCIDENTIO_DEFAULT_WINDOW_DAYS}-day window could not be read: ${gap}. Incidents between ${since} and the start of that window may be missing.`
    : `The ${name} history archive could not be read: ${gap}. Incidents between ${since} and the oldest one the status API returned may be missing.`;
}

/**
 * State that a `since` older than the history floor read history only to the floor. On a
 * Statuspage archive the records older than it are those the status API still returns; an
 * incident.io read returns nothing older. A read that stopped short of the floor is
 * described on its own by historyGapGuidance.
 */
function historyFloorGuidance(
  since: string,
  floor: string,
  walk: HistoryReach,
  windows: boolean,
): string {
  if (windows) {
    const reach = walk.reachedFloor
      ? `it was read back to ${walk.readBackTo}`
      : `it is read back to ${floor} at most`;
    return `since ${since} is past the ${HISTORY_MAX_MONTHS}-month floor incident history is read back to; ${reach}, so incidents that started before that are not returned.`;
  }
  const reach = walk.reachedFloor
    ? `the archive was read back to ${walk.readBackTo}`
    : `the archive is read back to ${floor} at most`;
  return (
    `since ${since} is past the ${HISTORY_MAX_MONTHS}-month history-archive floor; ${reach}, so ` +
    'incidents that started before that appear only where the status API still returns them.'
  );
}

/**
 * State that an incident.io feed read without `since` covers only its default window, and
 * how since reaches past it. `dataAvailableSince` is the page's own start, or null when it
 * states none; a value that does not parse states none either. Then older records may exist,
 * so the window is named without claiming them. Null when the page's stated start falls
 * inside the window, so there is nothing older.
 */
function defaultWindowGuidance(name: string, dataAvailableSince: string | null): string | null {
  const windowStartMs = Date.now() - INCIDENTIO_DEFAULT_WINDOW_DAYS * DAY_MS;
  const windowStart = utcDate(windowStartMs);
  const lead = `${name}'s status feed lists the last ${INCIDENTIO_DEFAULT_WINDOW_DAYS} days by default, back to ${windowStart};`;
  const pageStartMs = dataAvailableSince === null ? Number.NaN : Date.parse(dataAvailableSince);
  if (Number.isNaN(pageStartMs))
    return `${lead} since reaches up to ${HISTORY_MAX_MONTHS} months back.`;
  if (pageStartMs >= windowStartMs) return null;
  return `${lead} its status page publishes older incidents, which since reaches up to ${HISTORY_MAX_MONTHS} months back.`;
}

/**
 * State that the date range reaches back past everything a recent-window feed with no
 * history archive returned — a `since` earlier than its oldest record, or an `until` with no
 * `since` — so the result is not read as "no incidents before its oldest record". `url` is
 * null when an incident- or maintenance-ceiling notice already points to the status page.
 */
function feedStartGuidance(
  name: string,
  since: string | undefined,
  feedStart: string,
  url: string | null,
): string {
  const reach =
    since === undefined
      ? `The oldest record ${name}'s status feed returned starts on ${feedStart}.`
      : `since ${since} is earlier than the oldest record ${name}'s status feed returned, which starts on ${feedStart}.`;
  return `${reach} This tool reads no history archive for ${name}, so it cannot return incidents that started before then.${url === null ? '' : ` See ${url} for earlier history.`}`;
}

/** The incident fields format() renders. */
interface RenderableIncident {
  affected_components: string[];
  affected_locations?: { current: boolean; id: string; name: string }[] | undefined;
  created_at: string;
  duration_minutes: number | null;
  id: string;
  impact: string;
  name: string;
  resolved_at: string | null;
  scheduled_for: string | null;
  scheduled_until: string | null;
  shortlink?: string | null | undefined;
  source: string;
  started_at?: string | null | undefined;
  status: string;
  update_count: number;
  updates: { status: string; body: string; created_at: string }[];
}

/** An identifier in a code span, which renders `<` and `&` as written. */
const codeSpan = (id: string) => `\`${id.replace(/[\r\n]+/g, ' ')}\``;

/** One incident's block of format() lines, ending in a blank line. */
function renderIncident(inc: RenderableIncident): string[] {
  const icon =
    inc.status === 'resolved' || inc.status === 'completed'
      ? '✅'
      : inc.impact === 'critical'
        ? '🔴'
        : '⚠️';
  const lines = [`### ${icon} ${vendorInline(inc.name)} ${codeSpan(inc.id)}`];
  lines.push(
    `**Impact:** ${inc.impact} | **Status:** ${vendorInline(inc.status)} | **Source:** ${inc.source} | **Created:** ${vendorInline(inc.created_at)}${inc.started_at ? ` | **Started:** ${vendorInline(inc.started_at)}` : ''}`,
  );
  if (inc.resolved_at) {
    const duration = inc.duration_minutes !== null ? ` (${inc.duration_minutes} min)` : '';
    lines.push(`**Resolved:** ${vendorInline(inc.resolved_at)}${duration}`);
  }
  if (inc.scheduled_for)
    lines.push(
      `**Scheduled:** ${vendorInline(inc.scheduled_for)} → ${renderWindowEnd(inc.scheduled_until)}`,
    );
  if (inc.affected_components.length > 0) {
    lines.push(`**Components:** ${inc.affected_components.map(vendorInline).join(', ')}`);
  }
  // One line per state present, current first; the id follows the name, which often omits it.
  for (const current of [true, false]) {
    const located = (inc.affected_locations ?? []).filter((l) => l.current === current);
    if (located.length === 0) continue;
    const entries = located.map((l) => `${vendorInline(l.name)} ${codeSpan(l.id)}`);
    lines.push(`**Locations (${current ? 'current' : 'previous'}):** ${entries.join(', ')}`);
  }
  // Under updates "latest" the list holds the newest update of update_count.
  lines.push(
    inc.updates.length < inc.update_count
      ? `**Updates (${inc.updates.length} of ${inc.update_count}):**`
      : `**Updates (${inc.updates.length}):**`,
  );
  for (const u of inc.updates) {
    lines.push(
      `- [${vendorInline(u.created_at)}] ${vendorInline(u.status)}:`,
      ...vendorQuote(u.body),
    );
  }
  // The blank line ends the last quote, which would otherwise take in the link.
  if (inc.shortlink) lines.push('', `[Incident page](${inc.shortlink})`);
  lines.push('');
  return lines;
}

export const devopsGetIncidents = tool('devops_get_incidents', {
  description:
    'Fetch incident history and scheduled maintenance windows for a vendor. Each incident carries its affected components, its resolution time, and its newest update, which holds the current state or the resolution; update_count says how many updates it has, and updates: "all" returns its whole timeline of investigator updates instead, oldest first. Filter by status to focus on active incidents (use before deploy), resolved history (for postmortem), or maintenance windows: upcoming and in-progress ones, plus completed ones on Atlassian Statuspage, incident.io, Firehydrant, and Datadog vendors (Status.io vendors list upcoming and in-progress only). Narrow further with match (terms in the title or affected component names, plus location names and IDs on Google Cloud and AWS) and since/until (a start-date range) — all applied before paging, so totals count only what they keep. Page through long histories with limit + offset — a page holds limit whole incidents while more match, and a truncated result discloses the total and returns the value to page with in nextOffset. Some vendor feeds cap their own history: when upstreamCeiling is present the vendor API returned everything it will serve, and older incidents are not reachable at a higher offset; the notice says whether since reaches them. On Atlassian Statuspage vendors, filter "active" reads the unresolved-incidents feed directly so open incidents older than the 50-incident window are still returned without hitting upstreamCeiling, and filter "all" merges unresolved incidents when the 50-incident window is full. maintenanceCeiling does the same for maintenance windows, which Atlassian Statuspage vendors list 50 at most, the most recent by start; when that list hits 50, this tool also merges the upcoming and active maintenance feeds (ordered active first, then upcoming soonest-first, then completed newest-first under filter "scheduled"). On Atlassian Statuspage vendors, since (a date) also reads the status page\'s quarterly history archive back to that date, or 24 months back at most, where the page publishes one — not on a vendor that covers only part of a shared page, such as "sendgrid"; those records are marked source: "history" and carry the title, impact, start and end times, and final update message only. On incident.io vendors (such as "openai"), whose feed lists the last 90 days by default, since reads the page\'s incident list one calendar quarter at a time back to that date, 24 months back at most, and returns full records (source: "api"). An empty result, a degraded secondary feed, or a history read that stopped short of since explains itself in notice.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },

  input: z.object({
    vendor: z
      .string()
      .min(1)
      .describe(
        'Vendor slug, display name, or spaced spelling (e.g., "github", "Amazon Web Services", "Cloud Flare"), or raw Atlassian Statuspage base URL, read at its origin and path (credentials, query, and fragment dropped). Most other backends are reached by registry entry only: a URL on such a vendor\'s status page (https://status.gitlab.com) is rejected with the slug to pass. A URL on an incident.io page (https://status.openai.com) reads its Statuspage-compatible API instead, which lists 25 incidents at most and no maintenance windows; pass the slug ("openai") for the page\'s full feed. Use devops_list_vendors to find slugs.',
      ),
    filter: z
      .enum(['all', 'active', 'resolved', 'scheduled'])
      .default('all')
      .describe(
        'all: incidents plus scheduled maintenances (merging unresolved incidents and upcoming/active maintenance windows when Atlassian Statuspage primary lists hit 50). active: only incidents with status investigating/identified/monitoring (reads the unresolved-incidents feed directly on Atlassian Statuspage, falling back to the 50-incident feed if unserved). resolved: only fully resolved incidents. scheduled: only maintenance windows — upcoming and in-progress ones, plus completed ones on Atlassian Statuspage (the 50 most recent windows by start, with upcoming and active feeds merged and ordered active first, then upcoming soonest-first, then completed newest-first when the list hits 50; maintenanceCeiling marks a list at that cap), incident.io ("fly-io", "supabase"), Firehydrant ("redis-cloud"), and Datadog ("datadog", "datadog-eu1") vendors; Status.io vendors ("gitlab", "neon") list upcoming and in-progress windows only. Not every vendor backend serves every filter — "aws" lists a resolved event only until it drops off its feed, "azure" lists open items only (never resolved), and "aws", "azure", "azure-devops", "gcp", and "slack" publish no maintenance windows. An empty result names which case applied.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(10)
      .describe(
        'Maximum incidents to return per call, at least 1. A value over 50 is served as 50, and the notice says so. Page through longer history with offset rather than raising this.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Number of matching incidents to skip before applying limit, for paging through history. 0 (default) returns the most recent page; a truncated result returns the value to use next in the nextOffset field. Raising offset past the number of matches returns an empty list and says so.',
      ),
    since: z
      .union([
        z.literal(''),
        z.iso
          .date()
          .describe('Earliest start date to include, as YYYY-MM-DD (UTC), e.g. "2025-10-01".'),
      ])
      .optional()
      .describe(
        'Earliest start date to include, as YYYY-MM-DD (UTC). Accepted with filter "all" or "resolved". A record\'s start is its scheduled_for, else the earlier of its started_at and created_at; records that started before since are left out, and limit/offset page the rest. On Atlassian Statuspage vendors it also reads the status page\'s quarterly history archive back to this date, reaching incidents older than the 50 the status API serves — except on a vendor that covers only part of a shared status page (such as "sendgrid" on Twilio\'s page), whose archive records carry no components to narrow by. The archive is read back 24 months at most: for an earlier date, older records come only from what the status API still returns (such as completed maintenance windows), and the notice gives the date the archive was read back to. On incident.io vendors ("openai", "supabase") it reads the status page\'s incident list one calendar quarter per request back to this date, 24 months back at most, past the last 90 days that list covers without since; those are full records, marked source: "api". On a vendor with no archive this tool reads, since filters only what its status feed returns. Where that feed is a recent window, a since earlier than the oldest record it returned gets that record\'s start date in the notice. A feed that carries its page\'s whole history (such as "redis-cloud" or "datadog") holds nothing older, so it gets that date only on an empty result whose until is earlier than it. Omit to read only the status API.',
      ),
    until: z
      .union([
        z.literal(''),
        z.iso
          .date()
          .describe('Latest start date to include, as YYYY-MM-DD (UTC), e.g. "2025-10-31".'),
      ])
      .optional()
      .describe(
        'Latest start date to include, as YYYY-MM-DD (UTC) — the whole day, so until equal to since returns that one day. Accepted with filter "all" or "resolved", and on or after since. A record\'s start is its scheduled_for, else the earlier of its started_at and created_at; records that started after until are left out before limit/offset page the rest. It reads no history archive on its own: set since as well to reach incidents older than the status API returns, through an archive read back 24 months at most. On a vendor with no archive this tool reads, until alone filters what its status feed returns. Where that feed is a recent window, the notice then gives the start date of the oldest record it returned. A feed that carries its page\'s whole history (such as "redis-cloud" or "datadog") gets that date only on an empty result whose until is earlier than it.',
      ),
    match: z
      .string()
      .max(200)
      .refine((text) => text.trim() === '' || toTerms(text).length > 0, {
        message: 'match needs at least one letter or digit; leave it blank to keep every incident.',
      })
      .optional()
      .describe(
        'Terms to look for, separated by spaces, in each incident\'s title, its affected component names, and, on Google Cloud and AWS, its affected location names and IDs ("us-central1", "me-south-1", "bahrain"), ignoring case. An incident is kept when every term appears in its title, one of its component names, or one of its location names or IDs, each term on its own. A one-word term matches all or part of a word. A term whose words are joined by punctuation ("eu-central-1", "git-operations", "git/operations") matches only where those words appear together, in that order, within one of those texts, anywhere in it: "eu-central-1" finds eu-central-1 but not me-central-1, and "eu-west" finds every eu-west region. History-archive records, and vendors that publish no components, match on title alone. Applied before limit/offset, so totals and paging count only the matches. Leave blank to keep every incident.',
      ),
    updates: z
      .enum(['latest', 'all'])
      .default('latest')
      .describe(
        "Which of each incident's updates to return. latest (default): its newest update only, which holds the current state or the resolution. all: its whole timeline, oldest first — heavier, so pair it with a smaller limit on a long history. Either way update_count gives how many updates the incident has, and affected_components is gathered from every update, so match and the totals are the same in both modes.",
      ),
  }),

  output: z.object({
    vendor: z
      .string()
      .describe(
        'Vendor input as provided — a URL that carried credentials, a query, or a fragment is echoed as its origin and path alone.',
      ),
    slug: z
      .string()
      .nullable()
      .describe('Canonical registry slug resolved for this vendor, or null for a raw URL.'),
    name: z.string().describe('Display name of the vendor.'),
    incidents: z
      .array(
        z
          .object({
            id: z.string().describe("Unique incident identifier from the vendor's status API."),
            name: z.string().describe('Incident title.'),
            impact: z
              .enum(['none', 'minor', 'major', 'critical', 'maintenance'])
              .describe(
                'Severity level: none = informational, minor = degraded performance, major = partial outage, critical = full outage, maintenance = scheduled window.',
              ),
            status: z
              .string()
              .describe(
                'Current status: investigating | identified | monitoring | resolved | postmortem | scheduled | in_progress | completed | unknown. unknown marks a history-archive record with no end time, whose lifecycle stage the archive does not publish.',
              ),
            created_at: z
              .string()
              .describe(
                'ISO 8601 timestamp when the incident was created, carrying the UTC offset the vendor published (Z, +00:00, or a local offset such as -07:00). For a history-archive record, the start time its status page displays, to the minute, in UTC.',
              ),
            started_at: z
              .string()
              .nullish()
              .describe(
                "ISO 8601 timestamp, with the vendor's UTC offset, when the incident started, or null/absent if not set by the vendor.",
              ),
            resolved_at: z
              .string()
              .nullable()
              .describe(
                "ISO 8601 timestamp, with the vendor's UTC offset, when resolved, or null if still active. For a history-archive record, to the minute, in UTC.",
              ),
            scheduled_for: z
              .string()
              .nullable()
              .describe(
                "Present for scheduled maintenances — ISO 8601 start time with the vendor's UTC offset.",
              ),
            scheduled_until: z
              .string()
              .nullable()
              .describe(
                "Present for scheduled maintenances — ISO 8601 end time with the vendor's UTC offset, or null when the vendor's feed publishes no planned end.",
              ),
            duration_minutes: z
              .number()
              .nullable()
              .describe(
                'Minutes from started_at to resolved_at. Null for active or scheduled incidents, or when the vendor-authored timestamps are missing, invalid, or inverted.',
              ),
            shortlink: z
              .string()
              .nullish()
              .describe(
                'Direct URL to the incident page, or null/absent if not provided by the vendor.',
              ),
            affected_components: z
              .array(z.string())
              .describe('Component names affected by this incident.'),
            affected_locations: z
              .array(
                z
                  .object({
                    id: z.string().describe('Provider location ID, e.g. "us-central1".'),
                    name: z.string().describe('Provider location name, e.g. "Iowa (us-central1)".'),
                    current: z
                      .boolean()
                      .describe(
                        'True while the incident still affects this location; false once it has stopped affecting it.',
                      ),
                  })
                  .describe('A location the incident lists.'),
              )
              .optional()
              .describe(
                'Regions the incident lists, currently affected first: on Google Cloud its regions and multi-regions, on AWS the one region its event names ("global" for a global service); absent when it lists none.',
              ),
            updates: z
              .array(
                z
                  .object({
                    status: z.string().describe('Incident status at the time of this update.'),
                    body: z
                      .string()
                      .describe(
                        'Update text from the vendor, as plain text: HTML markup the vendor published is converted (a link reads as its text, then its URL), and any other < is text the vendor wrote.',
                      ),
                    created_at: z
                      .string()
                      .describe("ISO 8601 timestamp of this update, with the vendor's UTC offset."),
                  })
                  .describe('A single status update from the vendor.'),
              )
              .describe(
                'The incident\'s updates, oldest first: its newest one only under updates "latest" (the default), every one under "all". A history-archive record carries only its final update, dated at its end time (or its start when it has none).',
              ),
            update_count: z
              .number()
              .int()
              .describe(
                'How many updates the incident has, under either updates mode: the length of updates under "all", and the number its timeline holds under "latest", where only the newest is returned. 1 for a history-archive record, which carries only its final update.',
              ),
            source: z
              .enum(['api', 'history'])
              .describe(
                'Where this record came from. api: the vendor\'s status API, which publishes the full update timeline (every update returned under updates "all") and affected components. history: the status page\'s quarterly history archive, read only when since is set — title, impact, start and end times, and the final update message, with no components and no started_at, scheduled window, or duration.',
              ),
          })
          .describe('An incident or scheduled maintenance entry.'),
      )
      .describe('Matching incidents.'),
    total_returned: z.number().describe('Number of incidents in the response.'),
    statuspage_url: z.string().describe('Status page base URL used.'),
  }),

  enrichment: {
    // Each field is written only on the path that produces it — a truncated page, an
    // empty result, or a vendor feed that hit its own ceiling — so all are optional
    // and a plain result passes the effective-output parse with none of them set.
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more incidents matched past this page, which then holds limit of them. Absent when this page reached the end of the matches.',
      ),
    shown: z
      .number()
      .optional()
      .describe(
        'Number of incidents on this page — the limit applied (cap), since a truncated page is full. Present only when truncated.',
      ),
    cap: z
      .number()
      .optional()
      .describe(
        'The limit that was applied: the requested limit, or 50 when a larger one was requested. Present only when truncated.',
      ),
    totalCount: z
      .number()
      .optional()
      .describe(
        'Total incidents matching the filter, date range, and match, across all pages, before offset/limit windowing. Present only when the result was truncated.',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'The offset to pass on the next call to continue from where this page stopped, already computed as offset + the number returned. Present only when truncated — its absence means this page reached the end of what the filter matched.',
      ),
    upstreamCeiling: z
      .number()
      .optional()
      .describe(
        'Maximum incidents the vendor\'s own status API serves in one fetch, present only when that ceiling was reached on this call. It bounds the history independently of limit and offset: incidents older than the oldest one returned cannot be fetched at any offset. On Atlassian Statuspage vendors, since reads past it from the page\'s history archive, except on a vendor that covers only part of a shared page, such as "sendgrid"; the notice says whether since reaches past it on this call. Absent when the vendor feed is unbounded, returned less than its ceiling, on Atlassian Statuspage filter "active" when the unresolved-incidents feed served directly, or when since was set and the history archive was read back to it (or to its 24-month floor, when since is older).',
      ),
    maintenanceCeiling: z
      .number()
      .optional()
      .describe(
        'Maximum maintenance windows the vendor\'s own scheduled-maintenance feed serves in one fetch, present only when that ceiling was reached on this call: 50 on Atlassian Statuspage vendors, whose feed keeps the most recent windows by start and offers no pagination. When it hits 50, upcoming and active maintenance feeds are also fetched and merged; completed windows starting before the earliest primary window (and any upcoming gap when secondary feeds fail or do not overlap an all-future primary list) are not in the list at any offset, and the notice gives that start date and the way to them — filter "all" with since reads the completed ones from the status page\'s history archive where the vendor reads one, otherwise the status page. Counted on the whole feed, so a vendor that covers only part of a shared page, such as "sendgrid", carries it even when no window is in its scope. Independent of upstreamCeiling, which counts incidents, and of limit and offset. Absent on every other backend, when the feed returned fewer windows than its ceiling, or when since was set, the history archive was read back to it, and upcoming and in-progress windows were covered by secondary feeds.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Plain-language explanation of this result — a limit over 50 that was served as 50 (with the requested and effective values), a since older than the 24-month history floor (with the date history was read back to), a since earlier than the oldest record a vendor feed that is a recent window with no history archive behind it returned, or an until without since on such a feed (with that record\'s start date), a call without since on an incident.io vendor whose page publishes incidents older than its feed\'s default 90-day window (with the date that window starts), how to page onward, why it came back empty (the vendor currently publishes nothing at all, an incident list with no record, which only filter "scheduled" can add to where the vendor publishes maintenance windows, a capped feed of a shared status page that returned nothing touching the vendor\'s components, a filter the backend cannot satisfy, an offset past the end, a since/until range or match terms that left everything out — naming the archive floor when the range reaches back past it, and where a feed that carries its page\'s whole history starts when the range ends before that), that the vendor feed capped the history (and whether since reaches past that cap), that the scheduled-maintenance feed capped the windows listed (with the start date of the earliest one it returned, and the way to the windows before it), any secondary Statuspage feed (unresolved incidents, upcoming maintenances, or active maintenances) that could not be read and degraded to the surviving lists, or how far incident history was read when it stopped short of since or its floor. On a vendor that reads an umbrella status page with no components, such as "atlassian", its last sentence names the product slugs to check instead. Absent when the result needs no explanation.',
      ),
  },

  errors: [
    {
      reason: 'vendor_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Vendor does not match any registry entry and input is not a valid URL.',
      recovery: 'Call devops_list_vendors to browse slugs or pass the full Statuspage base URL.',
    },
    {
      reason: 'target_blocked',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A raw URL resolves to a private, loopback, or cloud-metadata address.',
      recovery:
        'Pass a publicly routable Statuspage URL. If internal monitoring is intentional, set DEVOPS_STATUS_ALLOW_PRIVATE_TARGETS=true.',
    },
    {
      reason: 'invalid_since',
      code: JsonRpcErrorCode.ValidationError,
      when: 'since was passed with filter "active" or "scheduled"',
      recovery:
        'Pass since with filter "all" or "resolved", or omit it. It reads the history archive back 24 months at most.',
    },
    {
      reason: 'invalid_until',
      code: JsonRpcErrorCode.ValidationError,
      when: 'until was passed with filter "active" or "scheduled", or names a date earlier than the since date',
      recovery:
        'Pass until as a YYYY-MM-DD date on or after since, with filter "all" or "resolved".',
    },
    {
      reason: 'statuspage_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'A raw URL serves no Atlassian Statuspage API at that base: its host is the status page of a registry vendor whose backend serves none, or its summary or incidents endpoint answers 404 or 410, or an endpoint answers JSON without the Statuspage fields.',
      recovery:
        "Pass the vendor's registry slug (devops_list_vendors lists them) or the base URL of a page hosted on Atlassian Statuspage.",
    },
    {
      reason: 'statuspage_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The vendor's status API returned an error or timed out.",
      recovery: 'Retry after 30s. If it persists, check the status page URL in a browser.',
      retryable: true,
      // Raised below the handler: every transport failure in the shared cached-fetch
      // helper leaves as a ServiceUnavailable carrying this reason.
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const registry = getVendorRegistryService();

    const resolved = registry.resolve(input.vendor);
    if (!resolved) {
      throw ctx.fail(
        'vendor_not_found',
        `"${input.vendor}" is not a known vendor slug and is not a valid URL.`,
      );
    }

    /**
     * A raw URL is echoed and logged in its resolved form, which carries no credential or
     * query the caller typed; a slug is echoed as given.
     */
    const vendor = resolved.slug === null ? resolved.name : input.vendor;

    // Only raw URL inputs need checking — registry entries are pre-verified public URLs.
    if (resolved.slug === null) {
      const rejection = rawTargetRejection(resolved);
      if (rejection !== null) {
        throw ctx.fail('statuspage_not_found', rejection, { url: resolved.url });
      }
      try {
        await assertSafeUrl(resolved.url);
      } catch (err) {
        const blocked = ssrfRejectionMessage(err);
        if (blocked === null) throw err;
        throw ctx.fail('target_blocked', blocked);
      }
    }

    const history = vendorHistory(resolved);
    // Form clients send an optional field they left blank as "", which means unset.
    const since = input.since || undefined;
    const until = input.until || undefined;
    const readsIncidentHistory = input.filter === 'all' || input.filter === 'resolved';
    if (since !== undefined && !readsIncidentHistory) {
      throw ctx.fail(
        'invalid_since',
        `since reads incident history, so it accepts filter "all" or "resolved", not "${input.filter}".`,
      );
    }
    if (until !== undefined && !readsIncidentHistory) {
      throw ctx.fail(
        'invalid_until',
        `until bounds incident history, so it accepts filter "all" or "resolved", not "${input.filter}".`,
      );
    }
    if (since !== undefined && until !== undefined && until < since) {
      throw ctx.fail(
        'invalid_until',
        `until ${until} is before since ${since}; pass an until on or after since (the same date returns that one day).`,
      );
    }
    const floor = historyFloor(new Date());
    const floorMs = since === undefined ? null : Date.parse(`${since}T00:00:00Z`);
    const ceilingMs = until === undefined ? null : Date.parse(`${until}T00:00:00Z`) + DAY_MS;
    const terms = toTerms(input.match ?? '');
    /**
     * How far back the archive is read: since, or the history floor when since is older.
     * `until` alone reads no archive: the walk is bounded by the date it reads back to.
     */
    const archiveSince = since !== undefined && since < floor ? floor : since;
    const readsHistory = archiveSince !== undefined && history.historyPages;
    /**
     * incident.io pages publish no history.json: since reads their incident list one calendar
     * quarter per request instead, full records merged with the default window by id.
     */
    const historyWindows = resolved.api_type === 'incidentio';
    /**
     * The feed is a recent window with no archive behind it, so nothing older than its
     * oldest record is reachable. A whole-history feed (Firehydrant, Datadog) is the page's
     * complete record, so on it nothing older exists.
     */
    const windowedFeed = !history.historyPages && !history.wholeHistory;

    let incidents: Incident[] = [];
    /**
     * Records the vendor's incident feed returned before this tool filtered them —
     * the only number that reveals whether the feed hit its own ceiling. Null when
     * the incident feed was not fetched at all (filter: 'scheduled').
     */
    let upstreamIncidentCount: number | null = null;
    /**
     * Every window the vendor's maintenance feed returned, before a component scope — what
     * shows whether that feed hit its own ceiling, and where its list starts. Null when
     * the call's result holds no maintenance window (filter 'active' or 'resolved').
     */
    let upstreamMaintenances: StatuspageIncident[] | null = null;
    /** See Narrowing.incidentRecords. */
    let incidentRecords: number | null = null;
    let walk: HistoryReach | null = null;
    /** True when two lists were merged, so the result needs ordering newest first. */
    let merged = false;
    /** See Narrowing.feedStart. */
    let feedStart: string | null = null;
    /** See defaultWindowGuidance. */
    let defaultWindow: string | null = null;
    /** Whether secondary Statuspage maintenance reads covered upcoming/active windows without a gap. */
    let upcomingCovered = false;
    /** Notice when a secondary Statuspage unresolved-incidents read failed under `filter: "all"`. */
    let secondaryUnresolvedNotice: string | null = null;
    /** Notice when a secondary Statuspage maintenance read (`upcoming`/`active`) failed. */
    let secondaryMaintenanceNotice: string | null = null;

    /**
     * What the empty-result guidance reads: the backend's capabilities, less a maintenance
     * feed when this page turned out to publish none.
     */
    let served = history;

    if (input.filter === 'scheduled') {
      const maintenances = await fetchPublishedMaintenances(
        resolved,
        () => fetchVendorIncidents(resolved, { signal: ctx.signal }),
        { signal: ctx.signal },
      );
      if (maintenances === null) served = { ...history, scheduledMaintenance: false };
      upstreamMaintenances = maintenances?.upstreamWindows ?? null;
      if (
        resolved.api_type === 'statuspage' &&
        maintenances !== null &&
        history.maintenanceCeiling !== null &&
        maintenances.upstreamWindows.length >= history.maintenanceCeiling
      ) {
        const [upcomingResult, activeResult] = await Promise.allSettled([
          fetchVendorUpcomingScheduledMaintenances(resolved, {
            signal: ctx.signal,
            scopeIds: maintenances.scopeIds,
          }),
          fetchVendorActiveScheduledMaintenances(resolved, {
            signal: ctx.signal,
            scopeIds: maintenances.scopeIds,
          }),
        ]);
        ctx.signal.throwIfAborted();
        const reconciled = reconcileSecondaryMaintenances(
          maintenances,
          upcomingResult,
          activeResult,
        );
        upcomingCovered = reconciled.upcomingCovered;
        secondaryMaintenanceNotice = reconciled.failureNotice;
        incidents = reconciled.windows
          .map((i) => normalizeIncident(i, true))
          .sort(compareScheduledWindows);
      } else {
        incidents = (maintenances?.windows ?? []).map((i) => normalizeIncident(i, true));
      }
    } else if (input.filter === 'active' && resolved.api_type === 'statuspage') {
      let activeFeed: StatuspageIncidentsResponse | null = null;
      try {
        const { data } = await fetchVendorUnresolvedIncidents(resolved, { signal: ctx.signal });
        activeFeed = data;
      } catch (err) {
        ctx.signal.throwIfAborted();
        if (!isNotServed(err)) throw err;
      }

      if (activeFeed === null) {
        const { data, upstreamIncidents } = await fetchVendorIncidents(resolved, {
          signal: ctx.signal,
        });
        upstreamIncidentCount = upstreamIncidents.length;
        incidentRecords = data.incidents.length;
        activeFeed = data;
      }
      incidents = activeFeed.incidents
        .filter((i) => ACTIVE_INCIDENT_STATUSES.includes(i.status))
        .map((i) => normalizeIncident(i, false));
    } else {
      /**
       * The maintenance list is part of an `all` result, where a failed read fails the
       * call as it does without since. With the Statuspage archive it is also half of what a
       * history record must be absent from to be added; under `resolved` that is its only
       * use, so there a failed read costs the archive, never the v2 result. incident.io
       * records carry their own type, so its history read needs no maintenance list.
       *
       * An incident.io call that could set since reads the page's data_available_since, which
       * says whether the page publishes anything older than the default window; it joins the
       * summary read the incident read has in flight.
       *
       * The caller's cancellation is never that failed read: it fails the call.
       */
      const incidentsRead = fetchVendorIncidents(resolved, { signal: ctx.signal });
      const [
        { data, upstreamIncidents, scopeIds: incidentsScopeIds },
        maintenances,
        dataAvailableSince,
      ] = await Promise.all([
        incidentsRead,
        input.filter === 'all' || (readsHistory && !historyWindows)
          ? fetchPublishedMaintenances(resolved, () => incidentsRead, {
              signal: ctx.signal,
            }).catch((err: unknown) => {
              ctx.signal.throwIfAborted();
              if (input.filter === 'all') throw err;
              return err as Error;
            })
          : null,
        historyWindows && readsIncidentHistory && since === undefined
          ? fetchIncidentioDataAvailableSince(resolved, { signal: ctx.signal })
          : undefined,
      ]);
      if (dataAvailableSince !== undefined) {
        defaultWindow = defaultWindowGuidance(resolved.name, dataAvailableSince);
      }
      const read = maintenances instanceof Error ? null : maintenances;
      let liveIncidents = data.incidents;
      let published = read?.windows ?? [];
      // Under `resolved` the list only screens history records; no window is in the result.
      if (input.filter === 'all') upstreamMaintenances = read?.upstreamWindows ?? null;
      upstreamIncidentCount = upstreamIncidents.length;

      if (input.filter === 'all' && resolved.api_type === 'statuspage') {
        const needUnresolved =
          history.incidentCeiling !== null && upstreamIncidents.length >= history.incidentCeiling;
        const needSecondaryMaintenances =
          read !== null &&
          history.maintenanceCeiling !== null &&
          read.upstreamWindows.length >= history.maintenanceCeiling;
        if (needUnresolved || needSecondaryMaintenances) {
          const scopeIds = incidentsScopeIds ?? read?.scopeIds;
          const [unresolvedResult, upcomingResult, activeResult] = await Promise.allSettled([
            needUnresolved
              ? fetchVendorUnresolvedIncidents(resolved, { signal: ctx.signal, scopeIds })
              : Promise.resolve(null),
            needSecondaryMaintenances
              ? fetchVendorUpcomingScheduledMaintenances(resolved, { signal: ctx.signal, scopeIds })
              : Promise.resolve(null),
            needSecondaryMaintenances
              ? fetchVendorActiveScheduledMaintenances(resolved, { signal: ctx.signal, scopeIds })
              : Promise.resolve(null),
          ]);
          ctx.signal.throwIfAborted();
          if (needUnresolved) {
            if (unresolvedResult.status === 'fulfilled' && unresolvedResult.value !== null) {
              liveIncidents = mergeById(liveIncidents, unresolvedResult.value.data.incidents);
            } else if (
              unresolvedResult.status === 'rejected' &&
              !isNotServed(unresolvedResult.reason)
            ) {
              secondaryUnresolvedNotice = secondaryUnresolvedFailureGuidance(
                unresolvedResult.reason,
              );
            }
          }
          if (needSecondaryMaintenances && read !== null) {
            const reconciled = reconcileSecondaryMaintenances(read, upcomingResult, activeResult);
            published = reconciled.windows;
            upcomingCovered = reconciled.upcomingCovered;
            secondaryMaintenanceNotice = reconciled.failureNotice;
          }
        }
      }

      if (!history.historyPages && (since !== undefined || until !== undefined)) {
        // Everything the call read, before a component scope, filter, range, or match narrowed it.
        const oldest = oldestStartDate([...upstreamIncidents, ...published]);
        /**
         * On a recent window, an until with no since leaves the range open below, so it
         * reaches past any start. A whole-history feed holds nothing older, so only a range
         * that ends before its start, and so finds nothing, has a start to name.
         */
        if (
          oldest !== null &&
          (windowedFeed
            ? since === undefined || since < oldest
            : until !== undefined && until < oldest)
        ) {
          feedStart = oldest;
        }
      }
      const statuses = INCIDENT_STATUSES[input.filter];
      incidents = liveIncidents
        .filter((i) => statuses === null || statuses.includes(i.status))
        .map((i) => normalizeIncident(i, false));
      if (input.filter === 'all') {
        incidents.push(...published.map((i) => normalizeIncident(i, true)));
      }

      /** Records the history read added beside the live lists, of any status. */
      let historyRecords = 0;
      // The live lists win: a history record is added only when neither carries its id.
      const known = new Set([...liveIncidents, ...published].map((i) => i.id));
      if (readsHistory && historyWindows) {
        const windows = await readIncidentioHistory(
          resolved,
          Date.parse(`${archiveSince}T00:00:00Z`),
          { signal: ctx.signal },
        );
        for (const record of windows.records) {
          if (known.has(record.id)) continue;
          known.add(record.id);
          historyRecords++;
          // A maintenance record already carries impact "maintenance".
          const incident = normalizeIncident(record, false);
          if (statuses === null || statuses.includes(incident.status)) incidents.push(incident);
        }
        walk = windows;
      } else if (readsHistory) {
        const archive =
          maintenances instanceof Error
            ? {
                records: [],
                reachedFloor: false,
                readBackTo: null,
                gap: `its records are matched against the scheduled-maintenances list, which failed: ${maintenances.message}`,
              }
            : await readIncidentHistory(
                resolved.url,
                data.page.time_zone,
                Date.parse(`${archiveSince}T00:00:00Z`),
                { signal: ctx.signal },
              );
        // An archive record's `code` is its v2 `id`.
        for (const record of archive.records) {
          if (known.has(record.code)) continue;
          known.add(record.code);
          historyRecords++;
          const incident = normalizeHistoryRecord(record, resolved.url);
          if (input.filter === 'all' || incident.status === 'resolved') incidents.push(incident);
        }
        walk = archive;
      }
      incidentRecords = liveIncidents.length + historyRecords;
      merged = input.filter === 'all' || walk !== null;
    }

    /**
     * The ceiling the vendor's own feed imposed on this call, or null when it has
     * none or returned less than it. A reached ceiling is a different bound from
     * truncation: paging cannot get past it, so it is disclosed on its own. History
     * read back to `since` lifts it for this call.
     */
    const upstreamCeiling =
      history.incidentCeiling !== null &&
      upstreamIncidentCount !== null &&
      upstreamIncidentCount >= history.incidentCeiling &&
      !walk?.reachedFloor
        ? history.incidentCeiling
        : null;

    /**
     * The maintenance feed's own ceiling, counted on every window it returned. The feed
     * keeps the most recent windows by start, so the ones it left out start before its
     * earliest. History read back to `since` holds those as completed windows, which lifts
     * the ceiling only once secondary feeds covered upcoming/active windows without a gap;
     * the archive holds no upcoming window, so it never lifts it when upcoming coverage is
     * unestablished. An archive read only back to its 24-month floor lifts nothing: the
     * feed's list can reach past that floor.
     */
    const earliestWindow =
      upstreamMaintenances === null ? null : earliestStart(upstreamMaintenances);
    const archiveReadToSince =
      walk?.reachedFloor === true && since !== undefined && archiveSince === since;
    const maintenanceCeiling =
      history.maintenanceCeiling !== null &&
      upstreamMaintenances !== null &&
      upstreamMaintenances.length >= history.maintenanceCeiling &&
      !(archiveReadToSince && upcomingCovered)
        ? history.maintenanceCeiling
        : null;

    /**
     * The date range applies to each record's start (recordStart): a maintenance window
     * created before `since` but scheduled after it is still inside the range asked for,
     * and an incident posted the day after it began is filed under the day it began.
     */
    const narrowing: Narrowing = {
      since,
      until,
      historyFloor: floor,
      historyWindows,
      incidentRecords,
      beforeSince: 0,
      afterUntil: 0,
      feedStart,
      upstreamCeiling,
      maintenanceCeiling,
      terms,
      matchesLocations: resolved.api_type === 'gcp' || resolved.api_type === 'aws',
      unmatched: 0,
    };
    if (floorMs !== null || ceilingMs !== null) {
      incidents = incidents.filter((i) => {
        const start = recordStart(i);
        if (floorMs !== null && !(start >= floorMs)) {
          narrowing.beforeSince++;
          return false;
        }
        if (ceilingMs !== null && !(start < ceilingMs)) {
          narrowing.afterUntil++;
          return false;
        }
        return true;
      });
    }
    if (terms.length > 0) {
      const inRange = incidents.length;
      incidents = incidents.filter((i) =>
        hasEveryTerm(terms, [
          i.name,
          ...i.affected_components,
          ...(i.affected_locations ?? []).flatMap((l) => [l.name, l.id]),
        ]),
      );
      narrowing.unmatched = inRange - incidents.length;
    }
    if (merged) {
      incidents.sort((a, b) => newestFirst(a.created_at, b.created_at));
    }

    const limit = clampMax('limit', input.limit, LIMIT_MAX);
    // limit is the only page boundary; the updates selector changes what each incident carries.
    const windowed = incidents.slice(input.offset, input.offset + limit.value);
    const page =
      input.updates === 'all'
        ? windowed
        : windowed.map((i) => ({ ...i, updates: i.updates.slice(-1) }));
    const nextOffset = input.offset + page.length;
    const truncated = nextOffset < incidents.length;

    // `notice` is last-wins across every enrich call, so the reasons compose into one
    // string rather than overwriting each other: paging or the empty result first, then
    // what this call settled, then the umbrella-page pointer.
    const notices: string[] = [];
    if (truncated) {
      notices.push(
        `Showing incidents ${input.offset + 1}–${nextOffset} of ${incidents.length}. Call again with offset: ${nextOffset} for the next page, or narrow with filter, since, until, or match.`,
      );
    } else if (page.length === 0) {
      notices.push(
        emptyResultGuidance(
          resolved.name,
          input.filter,
          input.offset,
          incidents.length,
          served,
          resolved.url,
          narrowing,
        ),
      );
    }
    if (limit.notice) notices.push(limit.notice);
    if (walk !== null && since !== undefined && since !== archiveSince) {
      notices.push(historyFloorGuidance(since, floor, walk, historyWindows));
    }
    if (upstreamCeiling !== null) {
      ctx.enrich({ upstreamCeiling });
      /**
       * The history archive reaches past the ceiling on a call that read none and could set
       * since, unless the range ends before the archive floor, which since cannot pass.
       */
      const sinceReaches =
        since === undefined &&
        readsIncidentHistory &&
        history.historyPages &&
        (until === undefined || until >= floor);
      notices.push(upstreamCeilingGuidance(upstreamCeiling, resolved.url, sinceReaches));
    }
    if (secondaryUnresolvedNotice !== null) notices.push(secondaryUnresolvedNotice);
    if (maintenanceCeiling !== null) {
      ctx.enrich({ maintenanceCeiling });
      /**
       * filter "all" with since reaches the missing completed windows only where this entry
       * reads an archive, the range does not end before its floor, and the feed's earliest
       * window starts after that floor; a list that already reaches past the floor leaves
       * out only windows older than anything the archive is read back to. A walk that fell
       * short of since returned some of them only when its oldest quarter read starts before
       * the earliest window; one that read no quarter, or none that early, returned none.
       */
      const readBackTo = walk?.readBackTo ?? null;
      const walkReachedWindows =
        readBackTo !== null &&
        (earliestWindow === null || earliestWindow > Date.parse(`${readBackTo}T00:00:00Z`));
      const reach: MaintenanceReach =
        walk !== null
          ? archiveReadToSince
            ? 'upcoming'
            : walkReachedWindows
              ? 'partial'
              : 'page'
          : since === undefined &&
              history.historyPages &&
              (until === undefined || until >= floor) &&
              earliestWindow !== null &&
              earliestWindow > Date.parse(`${floor}T00:00:00Z`)
            ? 'since'
            : 'page';
      notices.push(
        maintenanceCeilingGuidance(
          maintenanceCeiling,
          earliestWindow,
          reach,
          upstreamCeiling === null ? resolved.url : null,
          upcomingCovered,
        ),
      );
    }
    if (secondaryMaintenanceNotice !== null) notices.push(secondaryMaintenanceNotice);
    if (archiveSince !== undefined && walk?.gap) {
      notices.push(historyGapGuidance(resolved.name, archiveSince, walk, historyWindows));
    }
    if (feedStart !== null && windowedFeed) {
      notices.push(
        feedStartGuidance(
          resolved.name,
          since,
          feedStart,
          upstreamCeiling === null && maintenanceCeiling === null ? resolved.url : null,
        ),
      );
    }
    if (defaultWindow !== null) notices.push(defaultWindow);
    // The umbrella-page pointer closes the composed notice, after every other sentence.
    const pointer = productSlugsNotice(resolved);
    if (pointer !== undefined) notices.push(pointer);

    if (truncated) {
      // More history exists beyond this page. Disclose the true total and the next
      // offset as a value — raising limit alone can't reach older incidents.
      ctx.enrich.total(incidents.length);
      ctx.enrich({ nextOffset });
      ctx.enrich.truncated({
        shown: page.length,
        cap: limit.value,
        guidance: notices.join(' '),
      });
    } else if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    ctx.log.info('Incidents fetched', {
      vendor,
      filter: input.filter,
      offset: input.offset,
      count: page.length,
      updates: input.updates,
      ...(since === undefined ? {} : { since, historyGap: walk?.gap ?? null }),
      ...(since !== archiveSince ? { historyReadBackTo: archiveSince } : {}),
      ...(limit.notice ? { requestedLimit: input.limit } : {}),
      ...(until === undefined ? {} : { until }),
      ...(terms.length === 0 ? {} : { match: terms.join(' ') }),
    });

    return {
      vendor,
      slug: resolved.slug,
      name: resolved.name,
      incidents: page,
      total_returned: page.length,
      statuspage_url: resolved.url,
    };
  },

  format: (result) => {
    const label =
      result.slug !== null && result.slug !== result.vendor
        ? `${vendorInline(result.vendor)} → ${result.slug}`
        : vendorInline(result.vendor);
    const lines = [
      `## ${vendorInline(result.name)} (${label}) — ${result.total_returned} incidents`,
      `**URL:** ${result.statuspage_url}`,
      '',
    ];
    if (result.total_returned === 0) {
      // What to do next depends on the filter, the offset, and what the vendor's
      // backend can serve — none of which reach format(). The handler writes that
      // guidance to the `notice` enrichment field, which the framework renders into
      // this same content[] block as a trailer, so naming a filter here would be a
      // guess that contradicts it.
      lines.push('No incidents matched this filter.');
      return [{ type: 'text', text: lines.join('\n') }];
    }
    for (const inc of result.incidents) lines.push(...renderIncident(inc));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
