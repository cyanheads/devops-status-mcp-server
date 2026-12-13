/**
 * @fileoverview Tool to check current health status for one or more vendors via their status APIs.
 * @module mcp-server/tools/definitions/devops-status-check.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { clampMax } from '@/utils/input-bounds.js';
import type { PreparedVendorFailure } from './devops-vendor-result.js';
import {
  buildSuggestActionSuggestions,
  DEFAULT_COMPONENT_LIMIT,
  deferredVendorsSentence,
  fetchVendorResults,
  MAX_COMPONENT_LIMIT,
  MAX_VENDORS_INPUT,
  NextToolSuggestionsSchema,
  prepareVendors,
  renderDeferredVendors,
  renderNextToolSuggestions,
  renderVendorBlock,
  splitVendors,
  summarizeVendorResults,
  VendorResultSchema,
} from './devops-vendor-result.js';

export const devopsStatusCheck = tool('devops_status_check', {
  description:
    'Check the current health status for one or more vendors. Accepts registered vendor slugs, display names, or spaced spellings (e.g., "github", "Amazon Web Services", "Cloud Flare") or raw Atlassian Statuspage base URLs. Registry entries are served by each vendor\'s native status API (Statuspage, incident.io, Status.io, Slack, AWS Health, Google Cloud Service Health, Azure status, Azure DevOps status, Firehydrant, Datadog) and normalized to one shape. Returns per-vendor operational indicator as the vendor published it (none = no degradation reported, minor, major, critical, maintenance = scheduled window), degraded components, and active incidents; summary counts each vendor at the worse of its indicator and its worst open incident rated minor or worse. Use mode: "detailed" for component lists and maintenance windows, narrowed with component_filter, bounded by component_limit, and paged with component_offset. Batch-friendly — pass a list to check your full stack in one call; up to 20 vendors are checked per call, and any past the 20th come back in deferred_vendors to resend. A vendor that cannot be resolved or reached is reported in its own result row, so one bad entry never discards the rest. Every vendor with an active problem gets a pre-filled devops_suggest_action call in nextToolSuggestions.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },

  input: z.object({
    vendors: z
      .array(
        z
          .string()
          .min(1)
          .describe(
            'A vendor slug, display name, or spaced spelling (e.g., "github", "Amazon Web Services", "Cloud Flare"), or a raw Atlassian Statuspage base URL.',
          ),
      )
      .min(1)
      .max(MAX_VENDORS_INPUT)
      .describe(
        'Vendor slugs, display names, or spaced spellings from the built-in registry (e.g., "github", "Amazon Web Services", "Cloud Flare"), or raw Atlassian Statuspage base URLs, read at their origin and path (credentials, query, and fragment dropped). Most non-Statuspage backends are supported via registry entries only: a URL on such a vendor\'s status page (https://status.gitlab.com) gets an error row naming its slug. A URL on an incident.io page (https://status.openai.com) is read through its Statuspage-compatible API instead, which lists 25 components and 25 incidents at most, with no component groups, and any maintenance window it lists comes without its start and end times; its slug ("openai") reads the page\'s full feed. Mix freely. Use devops_list_vendors to discover available slugs. The first 20 are checked, in the order given; entries past the 20th are returned unchecked in deferred_vendors to resend in another call. Lists longer than 100 are rejected.',
      ),
    mode: z
      .enum(['summary', 'detailed'])
      .default('summary')
      .describe(
        'summary: indicator + degraded components + active incidents only. detailed: adds the component list and scheduled maintenance windows.',
      ),
    component_filter: z
      .string()
      .optional()
      .describe(
        'Case-insensitive substring matched against component names and their group names in detailed mode (e.g., "api" to check just the API components, or a product or region a page groups components under). Applied before component_offset and component_limit, so it reaches a specific component without paging, and an offset pages within the filtered list. A filter that matches nothing for a vendor is reported in notice. Ignored in summary mode.',
      ),
    component_limit: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_COMPONENT_LIMIT)
      .describe(
        `Maximum components returned per vendor in detailed mode, at least 1. A value above ${MAX_COMPONENT_LIMIT} is reduced to ${MAX_COMPONENT_LIMIT}, and notice says so; a longer list continues with component_offset. Large status pages publish hundreds of components, so a multi-vendor batch at a high limit returns a very large response; narrow with component_filter instead where possible.`,
      ),
    component_offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Components to skip per vendor, after component_filter and before component_limit. Pass a vendor's next_component_offset to continue its list. An offset past a vendor's last component returns an empty list for it, and notice says so. Ignored in summary mode.",
      ),
  }),

  output: z.object({
    results: z
      .array(VendorResultSchema)
      .describe(
        'Per-vendor status results for the vendors checked, in the same order as the input vendors list.',
      ),
    deferred_vendors: z
      .array(
        z
          .string()
          .describe(
            'A vendor entry as provided — a URL that carried credentials, a query, or a fragment is echoed as its origin and path alone.',
          ),
      )
      .describe(
        'Entries past the first 20 in vendors, in input order. They were not checked; resend them in another call. Empty when every entry was checked.',
      ),
    summary: z
      .object({
        total: z
          .number()
          .describe('Total number of vendors checked — never counts deferred_vendors.'),
        operational: z
          .number()
          .describe(
            'Vendors rated none — indicator none and no open incident rated minor or worse — and not errored.',
          ),
        degraded: z.number().describe('Vendors rated minor or major.'),
        down: z.number().describe('Vendors rated critical.'),
        maintenance: z
          .number()
          .describe(
            'Vendors rated maintenance — in a scheduled window the vendor published, with no open incident rated minor or worse. Counted apart from degraded and down, which are faults.',
          ),
        unavailable: z
          .number()
          .describe(
            'Vendors that could not be checked (carry an error) — unresolvable slug, blocked target, URL serving no Statuspage API, or failed status fetch. Counted as unknown, never operational.',
          ),
      })
      .describe(
        'Aggregate health counts across all checked vendors. Each vendor is rated by the worse of its indicator and its worst open incident rated minor or worse; an incident rated none or maintenance never raises the rating. Buckets partition the batch: operational + degraded + down + maintenance + unavailable = total.',
      ),
    nextToolSuggestions: NextToolSuggestionsSchema,
  }),

  enrichment: {
    // Populated only via ctx.enrich when a component list continues past its page, or when
    // notice has something to say — all fields must be optional so a plain result passes
    // the effective-output parse.
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when at least one vendor has components past the returned page — those vendors carry next_component_offset. Absent otherwise, including on the last page of a list.',
      ),
    shown: z
      .number()
      .optional()
      .describe('Components returned across all vendors. Present only when truncated.'),
    cap: z
      .number()
      .optional()
      .describe('The per-vendor component_limit that was applied. Present only when truncated.'),
    totalCount: z
      .number()
      .optional()
      .describe(
        'Components matching component_filter across all vendors, before component_offset and the cap. Present only when truncated.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Plain-language explanation of what this call left out or adjusted, in this order: vendors past the first 20 (listed in deferred_vendors); a component_limit above 500 reduced to 500; in detailed mode, how many components lie past the returned page and how to reach them (this tool again with that vendor and its next_component_offset as component_offset, component_filter to target one, or component_limit to raise a cap below 500), which vendors component_offset ran past the end of, and which checked vendors component_filter matched no component of, with how many each publishes; and last, for a vendor whose entry reads an umbrella status page with no components (atlassian), the slugs of the entries reading its product pages. Present only when one of these applies.',
      ),
  },

  errors: [
    {
      reason: 'vendor_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No requested vendor among the first 20 could be checked and the first failure was an entry that matches no registry vendor and is not a valid URL.',
      recovery:
        'Call devops_list_vendors to browse available slugs, or pass a full Statuspage base URL (e.g., "https://www.githubstatus.com").',
    },
    {
      reason: 'target_blocked',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No requested vendor among the first 20 could be checked and the first failure was a raw URL resolving to a private, loopback, or cloud-metadata address.',
      recovery:
        'Pass a publicly routable Statuspage URL. If internal monitoring is intentional, set DEVOPS_STATUS_ALLOW_PRIVATE_TARGETS=true.',
    },
    {
      reason: 'statuspage_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No requested vendor among the first 20 could be checked and the first failure was a raw URL on the status page of a registry vendor whose backend serves no Atlassian Statuspage API.',
      recovery:
        "Pass the vendor's registry slug (devops_list_vendors lists them) or the base URL of a page hosted on Atlassian Statuspage.",
    },
    /**
     * These contract entries fire only for an all-failed batch. When at least one
     * vendor resolves, an unresolvable slug, blocked URL, or URL on a page with no
     * Statuspage API is reported as that vendor's `error` row instead — partial failure
     * is data, total failure is an error, and one typed error carrying a recovery hint
     * beats N error rows under a summary reading `operational: 0`.
     */
    /**
     * A vendor whose status API errors or times out is not a failure mode of this
     * tool: every vendor is fetched under Promise.allSettled so one unreachable
     * vendor doesn't fail the batch, and the failure is reported in that vendor's
     * `error` field instead of thrown. No contract entry can describe it.
     */
  ],

  async handler(input, ctx) {
    const batch = splitVendors(input.vendors);
    const componentLimit = clampMax('component_limit', input.component_limit, MAX_COMPONENT_LIMIT);
    const prepared = await prepareVendors(batch.served);

    // Nothing to return — degrade to the typed contract rather than a batch of
    // error rows. The message names every failure so one round trip fixes them all,
    // and any deferred entries, which an error response has no field for.
    const rejected = prepared.filter((p): p is PreparedVendorFailure => !p.ok);
    if (rejected.length === prepared.length) {
      const first = rejected[0] as PreparedVendorFailure;
      const scope = batch.deferred.length > 0 ? 'first ' : '';
      throw ctx.fail(
        first.reason,
        `None of the ${scope}${prepared.length} requested vendors could be checked. ${rejected.map((f) => f.message).join(' ')}${deferredVendorsSentence(batch.deferred)}`,
      );
    }

    const { results, failures } = await fetchVendorResults(
      prepared,
      ctx,
      {
        mode: input.mode,
        componentLimit: componentLimit.value,
        componentOffset: input.component_offset,
        componentFilter: input.component_filter,
      },
      [batch.notice, componentLimit.notice].filter((n) => n !== undefined),
    );

    const summary = summarizeVendorResults(results);
    const nextToolSuggestions = buildSuggestActionSuggestions(prepared, results);

    ctx.log.info('Status check completed', {
      vendors: input.vendors.length,
      deferred: batch.deferred.length,
      ...summary,
      failures,
    });
    return { results, deferred_vendors: batch.deferred, summary, nextToolSuggestions };
  },

  format: (result) => {
    const lines: string[] = [
      `## Stack Health — ${result.summary.total} vendors checked`,
      `✅ ${result.summary.operational} operational  ⚠️ ${result.summary.degraded} degraded  🔴 ${result.summary.down} down  🛠️ ${result.summary.maintenance} maintenance  ❓ ${result.summary.unavailable} unavailable`,
      ...renderDeferredVendors(result.deferred_vendors),
      '',
    ];
    for (const v of result.results) {
      lines.push(...renderVendorBlock(v), '');
    }
    lines.push(...renderNextToolSuggestions(result.nextToolSuggestions));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
