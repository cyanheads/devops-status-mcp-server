# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.12.1](changelog/0.12.x/0.12.1.md) — 2026-12-13

devops_get_incidents reads Statuspage unresolved.json and merges upcoming/active maintenance feeds at the 50-item cap, vendor tools resolve display names and return canonical slugs, domain masking preserves query/fragment faults, and opt-in usage reports are available.

## [0.12.0](changelog/0.12.x/0.12.0.md) — 2026-11-27 · ⚠️ Breaking

devops_get_incidents pages by limit alone and takes an updates selector in place of full_updates and updates_omitted. A cancelled call stops fetching, domains entries are echoed without credentials, and a Statuspage maintenance list at its 50-window ceiling says so.

## [0.11.2](changelog/0.11.x/0.11.2.md) — 2026-11-16

incident.io-hosted pages (supabase, clerk, openai, and five more) are read through their own page feed instead of the 25-record compatible API. A raw URL that serves no Statuspage API fails as non-retryable statuspage_not_found, and concurrent reads of one URL share one request.

## [0.11.1](changelog/0.11.x/0.11.1.md) — 2026-10-31

Datadog reads its own status pages through a native adapter, with eight more site entries (71 vendors). AWS incidents list their region, and match reads hyphenated terms such as eu-central-1 as one phrase. Notices for history limits and empty results are corrected, and the cert Flags line renders the host as written.

## [0.11.0](changelog/0.11.x/0.11.0.md) — 2026-10-30 · ⚠️ Breaking · 🛡️ Security

Adds ten Atlassian product vendors, component paging, Google Cloud affected locations, and a published devops-status-guide agent skill; summary and health now count an open incident the page's indicator misses. Breaking: a maintenance window with no published end reports scheduled_until as null, not an empty string.

## [0.10.0](changelog/0.10.x/0.10.0.md) — 2026-10-14 · ⚠️ Breaking · 🛡️ Security

Adds an azure-devops vendor, a wire-format DNS client with CAA and SOA, URL-tolerant domain input, incident narrowing with until and match, and plain-text vendor update bodies; batch and output inputs are served at a cap instead of rejected, and saved stacks are isolated per caller. Breaking: several validation and startup changes.

## [0.9.1](changelog/0.9.x/0.9.1.md) — 2026-10-08

Moves to mcp-ts-core 0.13.14: tool error results carry a request ID and keep server internals out of error data, common argument-type mistakes are repaired instead of rejected, and the Docker image installs dependencies on the build platform and gains a health check.

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-09-25

devops_get_incidents takes a since date and reads Statuspage history archives past the 50-incident cap, a new azure vendor reads Microsoft's Azure status feed, and resolved AWS events no longer count as current health.

## [0.8.3](changelog/0.8.x/0.8.3.md) — 2026-09-24

devops_status_check and devops_watch_stack pre-fill a devops_suggest_action call for every vendor with an active problem; a failed DNS or cert domain now reports its failure once, in error, and every certificate error row carries a reason.

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-09-20

mcp-ts-core moves to ^0.13.6 — sessionMode is now declared in source (stateless here), tool-argument rejections carry a reason and a recovery hint, and upstream error data no longer echoes the request URL by default. Skills move to framework-skills/, plus a bun update --latest.

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-08-24 · ⚠️ Breaking · 🛡️ Security

mcp-ts-core moves to ^0.12.3 — strict tool inputs, 2020-12 JSON Schema, protocol revision 2026-07-28; ssrf-guard closes IPv4/IPv6 range gaps and blocks internal hostnames by name; stack_name gets a charset constraint; discovery and the vendor resource declare cache hints.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-07-30 · ⚠️ Breaking · 🛡️ Security

IPv6 SSRF matching moves to bitwise prefix length, devops_check_dns elides per-resolver records that agree with the domain-level set, degraded-component output is uncapped and grouped by status, devops_get_incidents covers a fully-quiet feed, and a maintenance status indicator is carried end to end.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-07-30

Google Cloud joins the vendor registry as a native status adapter — devops_status_check, devops_get_incidents, and devops_watch_stack now cover Google Cloud Service Health alongside AWS Health.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-07-30 · ⚠️ Breaking

DNS resolver failures (NXDOMAIN, SERVFAIL) and geo-steered records are now told apart from missing records and real propagation problems; devops_check_certs validates hostname and chain trust instead of skipping them, and chain_depth is nullable instead of a wrong 1 for CA-issued chains.

## [0.5.7](changelog/0.5.x/0.5.7.md) — 2026-07-30

devops_get_incidents now surfaces nextOffset and discloses when a vendor's own feed capped incident history; empty-result guidance and the status_check/watch_stack component-cap notice reach structuredContent and content[] instead of being silently stripped.

## [0.5.6](changelog/0.5.x/0.5.6.md) — 2026-07-30

devops_status_check and devops_watch_stack no longer discard a whole batch on one bad vendor entry; devops_status_check gains an unavailable summary bucket; detailed-mode component lists are capped, filterable, and disclosed via enrichment.

## [0.5.5](changelog/0.5.x/0.5.5.md) — 2026-07-30 · 🛡️ Security

Closes three SSRF/error-handling gaps in the fetch path — unspecified addresses and ip:port resolvers bypassing the private-target guard, redirects skipping re-validation entirely, and vendor fetch failures surfacing raw JavaScript errors instead of the declared statuspage_unavailable contract.

## [0.5.4](changelog/0.5.x/0.5.4.md) — 2026-07-11

devops_get_incidents pages the full incident history via a new offset input, so FireHydrant-backed vendors (Redis Cloud) no longer silently cap at 50 — truncated results disclose the true total. Empty incident and vendor listings now explain the result and suggest a broader filter.

## [0.5.3](changelog/0.5.x/0.5.3.md) — 2026-07-11

devops_check_certs returns the declared invalid_domain error (with recovery hint) for protocol-prefixed domains instead of a raw Zod message, and devops_check_dns returns a structured target_blocked error for private/loopback resolver IPs.

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-07-10

devops_suggest_action tailors the playbook to the incident context (affected_components / incident_summary), resolves a vendor by display name as well as slug, and carries the full incident_summary instead of a 200-character snippet.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-07-10

devops_watch_stack aggregate-health honesty (errored vendors never roll up as all_operational) and stack-persistence fix (no poisoned state on failed calls), plus mcp-ts-core 0.10.14 adoption and a supply-chain install guard.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-07-02

Firehydrant status-page adapter — redis-cloud moves off the dead Statuspage API onto the page's own payload feed; registry stays at 50 vendors.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-07-02

Status-API adapter layer (Status.io, Slack, AWS Health) normalizes native feeds into the Statuspage shapes — aws and gitlab join the registry, slack and neon move onto their real backends (48 → 50 vendors), auth0 URL fixed, plus a verify:registry drift probe.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-07-02

devops_watch_stack annotations corrected (readOnlyHint: false); DEVOPS_STATUS_CERT_TIMEOUT_MS / DEVOPS_STATUS_DNS_TIMEOUT_MS now drive the probe timeout_ms defaults; ctx.recoveryFor spread at all 9 ctx.fail sites so data.recovery.hint reaches the wire.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-07-02 · 🛡️ Security

devops_suggest_action gains an optional vendor_indicator severity input and honors DEVOPS_STATUS_DISABLE_ACTIVE_PROBES; devops_get_incidents enrichment + duration guards; transitive re-resolve clears all 9 bun audit advisories (hono 4.12.27, vite 8.1.3, js-yaml 3.15.0); mcp-ts-core ^0.10.10.

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-06-20

Adopt @cyanheads/mcp-ts-core ^0.10.9 — ctx.content media collector, Canvas SQL invalid_sql classification, DuckdbProvider.describe() filter fix, two new devcheck guards (dependency specifiers, plugin marketplace manifests); typescript ^6.0.3, @types/node ^26.

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-06-15 · 🛡️ Security

DEVOPS_STATUS_DISABLE_ACTIVE_PROBES gates the arbitrary-target probe tools out of the surface for shared/public instances; SSRF guard now reads the parsed config instead of process.env, with allowPrivateTargets tightened to a strict boolean.

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-06-12

Adopt mcp-ts-core ^0.10.6: semantic error codes across the tool surface, incident-count truncation enrichment on devops_get_incidents, explicit display identity, and an MCPB post-pack bundle cleaner.

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-06-04

Vendor registry: 26 → 48 entries — circleci, travis-ci, snyk, atlassian, figma, launchdarkly, elastic, influxdb, upstash, cloudinary, segment, hubspot, brevo, courier, loops, workos, new-relic, grafana-cloud, honeycomb, elevenlabs, pinecone, cohere.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-06-02

Adopt @cyanheads/mcp-ts-core 0.9.21: per-request log context fix, secret-stripping in fetchWithTimeout, withRetry fail-fast on non-retryable errors.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-05-30 · ⚠️ Breaking

Rename status_* tool prefix → devops_* and STATUS_* env prefix → DEVOPS_STATUS_*.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-05-30

Public hosted endpoint at https://devops-status.caseyjhand.com/mcp.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-30

Initial release — vendor health via Atlassian Statuspage, TLS cert inspection, multi-resolver DNS checks, and incident-response tooling with an SSRF guard on all user-supplied targets.
