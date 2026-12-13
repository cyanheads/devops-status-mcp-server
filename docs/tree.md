# devops-status-mcp-server - Directory Structure

Generated on: 2026-12-13 18:10:17

```text
devops-status-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── prune-musl-packages.ts
│   ├── release-github.ts
│   ├── tree.ts
│   └── verify-registry.ts
├── skills/
│   └── devops-status-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── data/
│   │   └── vendor-registry.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── index.ts
│   │   │       └── vendor-entry.resource.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── devops-check-certs.tool.ts
│   │           ├── devops-check-dns.tool.ts
│   │           ├── devops-get-incidents.tool.ts
│   │           ├── devops-list-vendors.tool.ts
│   │           ├── devops-status-check.tool.ts
│   │           ├── devops-suggest-action.tool.ts
│   │           ├── devops-vendor-result.ts
│   │           ├── devops-watch-stack.tool.ts
│   │           └── index.ts
│   ├── services/
│   │   ├── cert/
│   │   │   └── cert-service.ts
│   │   ├── dns/
│   │   │   ├── dns-message.ts
│   │   │   ├── dns-service.ts
│   │   │   └── dns-wire-client.ts
│   │   ├── status-adapters/
│   │   │   ├── aws-adapter.ts
│   │   │   ├── azure-adapter.ts
│   │   │   ├── azure-devops-adapter.ts
│   │   │   ├── component-scope.ts
│   │   │   ├── datadog-adapter.ts
│   │   │   ├── firehydrant-adapter.ts
│   │   │   ├── gcp-adapter.ts
│   │   │   ├── incidentio-adapter.ts
│   │   │   ├── rss-extract.ts
│   │   │   ├── slack-adapter.ts
│   │   │   ├── status-dispatch.ts
│   │   │   └── statusio-adapter.ts
│   │   ├── statuspage/
│   │   │   ├── incident-history.ts
│   │   │   ├── statuspage-service.ts
│   │   │   └── types.ts
│   │   └── vendor-registry/
│   │       └── vendor-registry-service.ts
│   ├── utils/
│   │   ├── cached-fetch.ts
│   │   ├── domain-input.ts
│   │   ├── html-to-text.ts
│   │   ├── input-bounds.ts
│   │   ├── markdown-literal.ts
│   │   ├── newest-first.ts
│   │   ├── ssrf-guard.ts
│   │   ├── vendor-markdown.ts
│   │   └── word-match.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── vendor-entry.resource.test.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── fixtures/
│   │           │   ├── incidents-heavy-aws.json
│   │           │   ├── incidents-heavy-circleci.json
│   │           │   └── incidents-heavy-gcp.json
│   │           ├── devops-check-certs.tool.test.ts
│   │           ├── devops-check-dns.tool.test.ts
│   │           ├── devops-get-incidents.tool.test.ts
│   │           ├── devops-list-vendors.tool.test.ts
│   │           ├── devops-status-check.tool.test.ts
│   │           ├── devops-suggest-action.tool.test.ts
│   │           ├── devops-watch-stack.tool.test.ts
│   │           ├── probe-timeout-defaults.test.ts
│   │           └── tool-surface.test.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── cert/
│   │   │   ├── cert-service.test.ts
│   │   │   └── loopback-tls-server.ts
│   │   ├── dns/
│   │   │   ├── dns-message.test.ts
│   │   │   ├── dns-service.test.ts
│   │   │   ├── dns-wire-client.test.ts
│   │   │   └── fake-dns-server.ts
│   │   ├── status-adapters/
│   │   │   ├── fixtures/
│   │   │   │   ├── aws-currentevents.utf16be.bin
│   │   │   │   ├── azure-devops-health-20261014.json
│   │   │   │   ├── azure-devops-health-docs-example.json
│   │   │   │   ├── azure-devops-rss-20261014.xml
│   │   │   │   ├── azure-feed-20220907.xml
│   │   │   │   ├── azure-feed-20240721.xml
│   │   │   │   ├── azure-feed-20251029.xml
│   │   │   │   ├── azure-feed-20260723.xml
│   │   │   │   ├── azure-feed-empty.xml
│   │   │   │   ├── datadog-us1.json
│   │   │   │   ├── firehydrant-redis.json
│   │   │   │   ├── gcp-incidents.json
│   │   │   │   ├── incidentio-clerk-incidents.json
│   │   │   │   ├── incidentio-clerk-summary.json
│   │   │   │   ├── incidentio-elevenlabs-summary.json
│   │   │   │   ├── incidentio-supabase-incidents.json
│   │   │   │   ├── incidentio-supabase-summary.json
│   │   │   │   ├── incidentio-unknown-host-incidents.json
│   │   │   │   ├── incidentio-unknown-host-summary.json
│   │   │   │   ├── slack-current.json
│   │   │   │   ├── slack-history.json
│   │   │   │   ├── statusio-gitlab.json
│   │   │   │   ├── statusio-incident-doc-derived.json
│   │   │   │   ├── statusio-neon.json
│   │   │   │   ├── statuspage-auth0-summary.json
│   │   │   │   ├── statuspage-digitalocean-summary.json
│   │   │   │   └── statuspage-twilio-summary.json
│   │   │   ├── aws-adapter.test.ts
│   │   │   ├── azure-adapter.test.ts
│   │   │   ├── azure-devops-adapter.test.ts
│   │   │   ├── component-scope.test.ts
│   │   │   ├── datadog-adapter.test.ts
│   │   │   ├── firehydrant-adapter.test.ts
│   │   │   ├── gcp-adapter.test.ts
│   │   │   ├── incidentio-adapter.test.ts
│   │   │   ├── slack-adapter.test.ts
│   │   │   ├── status-dispatch.test.ts
│   │   │   └── statusio-adapter.test.ts
│   │   ├── statuspage/
│   │   │   ├── fixtures/
│   │   │   │   ├── cloudflare-incidents.json
│   │   │   │   ├── github-history-p1.json
│   │   │   │   ├── github-history-p2.json
│   │   │   │   ├── github-history-p3.json
│   │   │   │   ├── github-history-p4.json
│   │   │   │   ├── github-history-p5.json
│   │   │   │   ├── github-incidents.json
│   │   │   │   ├── github-scheduled-maintenances-20261014.json
│   │   │   │   ├── github-scheduled-maintenances.json
│   │   │   │   ├── twilio-history-p1.json
│   │   │   │   ├── twilio-history-p2.json
│   │   │   │   ├── twilio-history-p3.json
│   │   │   │   ├── twilio-history-p4.json
│   │   │   │   ├── twilio-incidents.json
│   │   │   │   ├── twilio-scheduled-maintenances-20261127.json
│   │   │   │   └── twilio-scheduled-maintenances.json
│   │   │   ├── incident-history.test.ts
│   │   │   └── statuspage-service.test.ts
│   │   └── vendor-registry/
│   │       └── vendor-registry-service.test.ts
│   ├── tools/
│   ├── utils/
│   │   ├── cached-fetch.test.ts
│   │   ├── domain-input.test.ts
│   │   ├── html-to-text.test.ts
│   │   ├── input-bounds.test.ts
│   │   ├── ssrf-guard.test.ts
│   │   ├── vendor-markdown.test.ts
│   │   └── word-match.test.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
