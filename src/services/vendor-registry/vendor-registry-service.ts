/**
 * @fileoverview Vendor registry service — in-memory slug→entry resolution from the static data file.
 * @module services/vendor-registry/vendor-registry-service
 */

import { VENDOR_REGISTRY, type VendorApiType, type VendorEntry } from '@/data/vendor-registry.js';

/** Regex matching a raw URL (starts with http:// or https://). */
const URL_RE = /^https?:\/\//i;

/** Strip everything outside Unicode letters and digits — linear-time, keeps non-ASCII letters intact. */
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu;

/** Control characters (C0 U+0000–U+001F, DEL U+007F, C1 U+0080–U+009F) rejected after trimming. */
const CONTROL_CHAR_RE = /\p{Cc}/u;

/** Normalize a vendor slug or display name to its compacted alphanumeric lookup key. */
export function compactVendorKey(value: string): string {
  return value.toLowerCase().replace(NON_ALNUM_RE, '');
}

/**
 * Backends whose status page serves no Statuspage API at all, so a raw URL on one of
 * their hosts can never be read as a Statuspage base. Listed one by one rather than
 * taken as "every api_type but statuspage": a backend whose pages serve the
 * Statuspage-compatible API stays out of this set, and a raw URL on its host is still
 * read as Statuspage.
 */
const PAGES_WITHOUT_STATUSPAGE_API: ReadonlySet<VendorApiType> = new Set([
  'aws',
  'gcp',
  'azure',
  'azure-devops',
  'statusio',
  'slack',
  'firehydrant',
  'datadog',
]);

/** Whether a page on this backend serves a Statuspage API, so a raw URL on it can be read. */
export function pageServesStatuspageApi(apiType: VendorApiType): boolean {
  return !PAGES_WITHOUT_STATUSPAGE_API.has(apiType);
}

/**
 * A resolved vendor target — carries the api_type (plus adapter-specific fields)
 * so the status dispatch layer can route to the right adapter.
 */
export type ResolvedVendor = {
  url: string;
  /**
   * The registry display name; for a raw URL, the URL as the caller typed it, or its
   * origin and path alone when it carried credentials, a query, or a fragment — the
   * form every echo, error, and log uses.
   */
  name: string;
  slug: string | null;
  /** The registry entry's component scope on a shared status page; absent when it has none. */
  component_scope_prefix?: string;
  /** Slugs of the entries reading the products of the umbrella page this entry reads; absent otherwise. */
  product_slugs?: readonly string[];
} & (
  | { api_type: Exclude<VendorApiType, 'statusio'> }
  | { api_type: 'statusio'; statusio_page_id: string }
);

export class VendorRegistryService {
  private readonly bySlug: Map<string, VendorEntry> = new Map();
  /** Entries keyed by compacted lowercase alphanumeric slug and display name. */
  private readonly byCompact: Map<string, VendorEntry> = new Map();
  /** Entries keyed by the hostname of their status page, each list in registry order. */
  private readonly byHost: Map<string, VendorEntry[]> = new Map();
  private readonly all: readonly VendorEntry[] = VENDOR_REGISTRY;

  constructor() {
    for (const entry of VENDOR_REGISTRY) {
      this.bySlug.set(entry.slug.toLowerCase(), entry);
      for (const key of new Set([compactVendorKey(entry.slug), compactVendorKey(entry.name)])) {
        if (key.length > 0) this.byCompact.set(key, entry);
      }
      const host = new URL(entry.statuspage_url).hostname;
      this.byHost.set(host, [...(this.byHost.get(host) ?? []), entry]);
    }
  }

  /**
   * Registry entries whose status page is on `url`'s host, in registry order — an exact
   * hostname match, so an alias host a vendor redirects from matches nothing. Empty for
   * an unparseable URL.
   */
  entriesOnHost(url: string): readonly VendorEntry[] {
    const host = URL.parse(url)?.hostname;
    return (host && this.byHost.get(host)) || [];
  }

  /**
   * Resolve a vendor input to a status endpoint target.
   * Input may be a registry slug ("github"), display name ("Amazon Web Services"),
   * spaced/punctuated spelling ("Cloud Flare", "Fly.io"), or a raw Atlassian Statuspage
   * base URL — raw URLs always resolve as api_type 'statuspage', at their origin and path:
   * the userinfo, query, and fragment are dropped before anything is fetched, echoed, or
   * logged. Returns null when not found and not a parseable URL.
   */
  resolve(input: string): ResolvedVendor | null {
    const entry = this.getBySlugOrName(input);
    if (entry) {
      const base = {
        url: entry.statuspage_url,
        name: entry.name,
        slug: entry.slug,
        ...(entry.component_scope_prefix && {
          component_scope_prefix: entry.component_scope_prefix,
        }),
        ...(entry.product_slugs && { product_slugs: entry.product_slugs }),
      };
      return entry.api_type === 'statusio'
        ? { ...base, api_type: 'statusio', statusio_page_id: entry.statusio_page_id }
        : { ...base, api_type: entry.api_type };
    }
    const raw = input.trim();
    if (!URL_RE.test(raw)) return null;
    const parsed = URL.parse(raw);
    if (!parsed) return null;
    /**
     * The API path is appended to the base, so a query or fragment left on it would
     * swallow that path, and userinfo would reach the upstream as Basic auth and every
     * echo of the URL. A URL with none of them is echoed as typed.
     */
    const base = `${parsed.origin}${parsed.pathname}`;
    const carriesExtras =
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== '';
    return {
      url: base.replace(/\/$/, ''),
      name: carriesExtras ? base : raw,
      slug: null,
      api_type: 'statuspage',
    };
  }

  /** Look up a vendor entry by exact slug (case-insensitive). */
  getBySlug(slug: string): VendorEntry | undefined {
    return this.bySlug.get(slug.toLowerCase());
  }

  /**
   * Resolve a slug, display name, or compacted spelling to its registry entry.
   * Layered lookup: exact slug (trimmed, case-insensitive), then compacted slug or display
   * name stripping case and non-alphanumeric Unicode characters (`[^\p{L}\p{N}]`). Inputs
   * containing control characters after trimming or compacting to empty are rejected.
   * Deliberately avoids substring search so ambiguous words (e.g. "cloud", "Sendinblue")
   * never resolve to an arbitrary hit.
   */
  getBySlugOrName(input: string): VendorEntry | undefined {
    const trimmed = input.trim();
    const exact = this.bySlug.get(trimmed.toLowerCase());
    if (exact) return exact;
    if (CONTROL_CHAR_RE.test(trimmed)) return undefined;
    const key = compactVendorKey(trimmed);
    return key.length > 0 ? this.byCompact.get(key) : undefined;
  }

  /**
   * Filter vendors by optional query and/or category. The query is a trimmed,
   * case-insensitive substring of the slug or display name; whitespace alone matches all.
   */
  search(query?: string, category?: string): VendorEntry[] {
    let results = [...this.all];
    if (category) {
      results = results.filter((v) => v.category === category);
    }
    const q = query?.trim().toLowerCase();
    if (q) {
      results = results.filter((v) => v.slug.includes(q) || v.name.toLowerCase().includes(q));
    }
    return results;
  }

  /** All unique category values. */
  getCategories(): string[] {
    const cats = new Set<string>();
    for (const v of this.all) cats.add(v.category);
    return [...cats].sort();
  }

  getAll(): readonly VendorEntry[] {
    return this.all;
  }
}

// --- Init/accessor pattern ---

let _service: VendorRegistryService | undefined;

export function initVendorRegistryService(): void {
  _service = new VendorRegistryService();
}

export function getVendorRegistryService(): VendorRegistryService {
  if (!_service)
    throw new Error(
      'VendorRegistryService not initialized — call initVendorRegistryService() in setup()',
    );
  return _service;
}
