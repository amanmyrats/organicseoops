# OrganicSEOOps runner plan: Semrush/Ahrefs improvements (D465)

This file is the single source of truth for unattended runner sessions (`scripts/agent-runner.sh`, cron every 7 minutes) and for interactive sessions continuing this work.
- The work items are CI-01…CI-27 from `TODO.md` → **Improvements From Semrush/Ahrefs Review**.
- Background, patterns and clean-room formulas: [COMPETITOR_REVIEW_SEMRUSH_AHREFS.md](COMPETITOR_REVIEW_SEMRUSH_AHREFS.md).
- Each `CI-xx` item below is split into run-sized tasks (`Cxx.y`).
- The `TODO.md` CI checkbox is ticked when the item's last task is ticked.

## Runner rules (read before every run)

1. **Read the guidance:**
   - `AGENTS.md`, then this file, then the review doc's section for the item.
   - For SEO data work: `.agents/rules/seo-data-and-integrations.md`.
   - For UI, onboarding, notifications or localization: `.agents/rules/saas-product-experience.md`.
   - Every screen follows **Elegant UI (D457)**: shared design tokens and components, a clear hierarchy, loading/empty/error states, and WCAG 2.2 AA.
2. **Check the tree first:**
   - Run `./backend-dev.sh status`. If the stack is down, start it with `./backend-dev.sh up` before anything else; a stopped stack is not a broken tree.
   - Then run `npm --prefix frontend run build` and `./backend-dev.sh quickmanage check`.
   - If the build or check fails, the last run left the tree broken: fix only that, add a Log line, and stop. Runs don't commit, so a clean tree is the only safety net between runs.
3. **Pick one task:**
   - Take the **first** task below that is unchecked (`- [ ]`), not listed under **Blocked**, and whose **Needs** tasks are all ticked.
   - Do only that one task.
   - If it is clearly too big for one run, split it in this file into `Cxx.ya`, `Cxx.yb`… (each with its own Check), do the first part, and leave the rest unchecked.
4. **First task of an item:**
   - Confirm the gap in current source (the review found gaps by grep only).
   - If it already exists, say so in the Log, tick the task and move on.
   - Otherwise write a 3–6 line **Contract** under the item heading: models, endpoints, formulas, limits and what is out of scope.
   - Where the item uses DataForSEO or another provider, read the provider's docs (WebFetch on the docs domain) and record the endpoint, fields and price in the Contract. Never call a paid API.
5. **Stay inside the task's scope and the product rules:**
   - Every query, endpoint, job, cache key and export is project-scoped.
   - Roles are enforced.
   - Objective numbers are deterministic code, with the formula shown in the methodology panel.
   - Provider numbers are labelled as provider estimates.
   - AI is used only for classification, synthesis or drafting, with its sources visible.
   - Any write to an external system needs human approval.
   - No spam or outreach automation.
   - Paid provider work is off by default, behind settings and budget caps (D455–D457: build fully configurable; production behaviour stays off until real values are entered).
6. **Migrations and per-model wiring:**
   - Create migrations with `./backend-dev.sh makemigrations`. Apply them to dev with `./backend-dev.sh migrate`.
   - The environment's umask is 077, so run `chmod a+r` on every new backend file or the container fails with `PermissionError`.
   - Every new customer/project-owned model must be wired the way D463 wired `publishing.SiteApi*`:
     - the ownership map in `backend/tenancy/customer_inventory.py`;
     - the export field review in `backend/tenancy/customer_export.py` (`SCHEMAS` digest and `FIELD_TYPES`);
     - organization/project deletion and closure (`backend/tenancy/deletion.py`, `closure.py`);
     - job recovery (`backend/jobs/recovery.py`) when it has in-flight states.
     - Compute the new digests in the container: `./backend-dev.sh manage shell -c "..."`, using the formula in `_reviewed_fields`.
     - Then run `./backend-dev.sh quicktest tenancy.test_customer_inventory tenancy.test_closure tenancy.test_deletion tenancy.test_artifact_deletion` as part of the Check.
   - A new backend app or directory also needs its `backend/.dockerignore` allow entries and a `compose.development.yaml` mount, then `./backend-dev.sh rebuild`.
7. **Run the task's Check.** When a task names no check, the default applies:
   - focused backend tests for the new logic (`./backend-dev.sh quicktest app.test_module`), including a tenant-isolation and role case for new endpoints;
   - focused frontend specs (`cd frontend && npx ng test --watch=false --include <spec>`);
   - `npm --prefix frontend run build`;
   - `npm --prefix frontend run check:static`.
   - UI tasks also: EN and TR text, light/dark, a 380 px width, and a11y.
     - Run `A11Y_CHANNEL=chrome npm --prefix frontend/a11y run audit -- --grep '<route>'` when the 4210 dev server and audit session are available.
     - Otherwise record the a11y audit as not run in the Log.
   - Never call an unrun or failed check passed.
8. **Text:** user-facing text is in English and Turkish. Turkish is production text and needs no human review (D458).
9. **Never:**
   - commit, push, deploy or switch branches;
   - read `.env` files or `.credentials/`;
   - call paid or live providers, send mail or payments, or crawl customer or example domains.
10. **Finishing:**
    - If the check passes, tick the task (`- [x]`) and add one line to **Log**: `YYYY-MM-DD HH:MM | <task id> | what changed (paths) | check result`.
    - When an item's last task is ticked, also tick its `TODO.md` row.
    - Refresh **Next tasks** in `docs/IMPLEMENTATION_STATE.md` in one or two lines.
11. **If you can't finish:**
    - Leave the task unchecked and add a Log line starting with `INCOMPLETE` saying why.
    - If it needs a decision only the user can make, add it under **Blocked** with the question, then stop.
    - For routine choices, pick the recommended option and record it (D435).
    - **No relaunch loops:**
      - A task with two `INCOMPLETE` Log lines goes under **Blocked** with what is missing.
      - If no task is available (all remaining tasks are Blocked or have unmet Needs), add a Log line and run `scripts/agent-cron.sh pause` so cron stops starting sessions. The user resumes it after answering.
12. **Keep the run short.** Finish with a working build and passing checks, then stop. End your reply with one line: `RESULT: <task id> <done|incomplete|blocked> - <short reason>`.

## Tasks

### CI-01 Site health score and unified issue list
- [ ] **C01.1 Issue catalog and score.**
  - Map existing findings and technical checks to one issue catalog with severity (error/warning/notice) and areas: crawlability, HTTPS/TLS, international, performance, internal links, schema, AI readiness.
  - Store a per-crawl health snapshot, computed by a deterministic score function:
    - notices weigh 0;
    - suppressed issues are excluded;
    - crawl coverage is stored with the score.
  - Check: unit tests for the formula, coverage and the snapshot.
- [ ] **C01.2 Crawl comparison.**
  - New and fixed issues per issue type between any two crawls of a project.
  - A project-scoped API.
  - Needs C01.1.
  - Check: tests including tenant isolation.
- [ ] **C01.3 Issue suppression.**
  - Suppression with a required reason, the actor and the time, excluded from the score.
  - Reversible.
  - Manager role only.
  - Needs C01.1.
- [ ] **C01.4 Site health page and dashboard tile.**
  - Score with its band, area tiles and the issue list.
  - Each issue: why it matters, how to fix it, affected URLs, new/fixed counts and a sparkline.
  - A two-crawl compare selector and a methodology panel.
  - A dashboard KPI tile.
  - Needs C01.2 and C01.3.
- [ ] **C01.5 Custom issues and segments.**
  - Saved filters as custom issues.
  - URL segments (e.g. `/blog`) for the score and issue list.
  - Needs C01.4.

### CI-02 AI-search readiness checks
- [ ] **C02.1 AI robots matrix.**
  - For each agent token × path, the result is allowed / disallowed / no rule / robots unavailable.
  - Tokens: GPTBot, OAI-SearchBot, ChatGPT-User, Google-Extended, PerplexityBot, Perplexity-User, ClaudeBot, Claude-SearchBot, Claude-User, Applebot-Extended, CCBot.
  - Use `RobotsResult.allows()` (`backend/jobs/crawling.py`) to fill the `unavailable_no_agent_specific_robots_evidence` slot (`backend/jobs/visibility_discoverability.py`).
  - Flag per-bot policy inconsistency.
  - Never crawl while pretending to be an AI bot.
- [ ] **C02.2 Page-level AI-readiness issues.**
  - JS-dependent content (only where rendered and raw data both exist), page weight, JSON-LD validity and stale Last-Modified.
  - An llms.txt check, labelled as an emerging convention.
  - These are added as the AI readiness area of the C01.1 catalog.
  - Needs C01.1 and C02.1.
- [ ] **C02.3 AI bots in bot logs, plus the readiness UI.**
  - Recognise the full AI bot list in bot logs.
  - Show the matrix and readiness issues in Discoverability.
  - Needs C02.2.

### CI-03 Continuous rank tracking
- [ ] **C03.1 Contract and tracking models.**
  - Doc check: DataForSEO SERP (standard vs live queue, fields, price) and a published CTR table source.
  - Models:
    - tracked keywords: keyword, location, device, language, tags and target URL;
    - a campaign: cadence (daily, every 3 days or weekly) and a monthly budget cap.
  - A role-checked CRUD API.
- [ ] **C03.2 Scheduler under the budget cap.**
  - A Beat job creates SERP tasks on cadence through the existing SERP transport.
  - It stops at the cap.
  - It never catches up missed runs, and is idempotent per period.
  - A cost preview endpoint.
  - Needs C03.1.
- [ ] **C03.3 Result parsing into observations.**
  - Position, landing URL, competitor positions and SERP features, including AI Overview presence and whether we are cited.
  - Tested with fixtures.
  - Needs C03.2.
- [ ] **C03.4 Metrics.**
  - Visibility % with the CTR table published.
  - Share of voice against tracked competitors.
  - Average position, with "not in top N" shown separately.
  - Position buckets 1–3 / 4–10 / 11–20 / 21–50 / 51–100.
  - New, lost, improved and declined keywords.
  - Cannibalization health.
  - The GSC average position joined in.
  - Needs C03.3.
- [ ] **C03.5 Rank alerts.**
  - "Outranked by another of our URLs" (target URL).
  - "Fell out of the top 10".
  - Both through the existing alert digest.
  - Needs C03.4.
- [ ] **C03.6 Rank tracking UI.**
  - Setup: import from top GSC queries or a file, tags, cost preview.
  - Overview: metrics, and a chart with notes from Repository PR and deploy events.
  - A keyword table, competitors and SERP features.
  - Needs C03.5.

### CI-04 Compare and changes everywhere
- [ ] **C04.1 Shared snapshot diff service.** New, lost, improved and declined classification for keywords, pages, backlinks, GSC queries/pages and AI visibility, from stored snapshots.
- [ ] **C04.2 Compare chips in the UI.** A shared compare component ("vs previous snapshot/date") on those screens. Needs C04.1.
- [ ] **C04.3 Change calendar.**
  - Daily events: rank moves, pages gained or lost, referring domains, audit issues and CrUX regressions.
  - Backend and UI.
  - Needs C04.1.
- [ ] **C04.4 GSC change digest.** Section in the weekly summary email, EN and TR. Needs C04.1.

### CI-05 AI visibility v2
- [ ] **C05.1 Competitor brands and share of voice.**
  - Competitor brands as names plus domains, reusing `ProjectConfiguration` brand aliases and competitor origins.
  - Per engine and per batch, from samples, with the sample denominators shown:
    - AI share of voice;
    - the only-us / with-others / competitors-only split.
- [ ] **C05.2 Citations and opportunities.**
  - Cited pages and domains, and our position in each answer's source list.
  - Source opportunities become Authority Prospects research candidates, for human-approved outreach only.
  - Competitors-only responses become Content Topics candidates.
  - Needs C05.1.
- [ ] **C05.3 AI classification.**
  - Intent and funnel stage per prompt.
  - Sentiment by aspect, with the quoted snippet shown.
  - Classifications can be corrected.
  - Uses the existing AI job framework, tested with a fake provider.
  - Needs C05.1.
- [ ] **C05.4 Cost and quota.** A cost estimate and usage forecast before a prompt schedule is saved. Needs C05.1.
- [ ] **C05.5 AI visibility v2 UI.** Needs C05.2, C05.3 and C05.4.
- [ ] **C05.6 Optional market layer.**
  - DataForSEO `llm_mentions` / `ai_keyword_data`, after a doc check.
  - Off by default, budget-capped and labelled as provider estimates.
  - Needs C05.5.

### CI-06 Onboarding
- [ ] **C06.1 Bulk import from GSC.**
  - List GSC properties from an existing grant.
  - Create one project per property chosen, with ownership verified through GSC.
  - Record in the Contract whether GSC ownership counts as verification for active checks.
- [ ] **C06.2 Scope modes.**
  - Exact URL, path, domain or subdomains, plus protocol, applied to crawl and source filters.
  - Each project stays one isolated project.
  - Add a `docs/DECISIONS.md` entry for path-scoped projects.
- [ ] **C06.3 AI-proposed brand profile.**
  - Proposed fields: brand name and aliases, location, offer, audience, focus topics and service areas.
  - Each value comes as `{value, source_url, quote}` from crawled pages.
  - The user accepts or edits each value one by one; nothing is saved without confirmation.
- [ ] **C06.4 Competitor and keyword suggestions.**
  - Competitors from three sources: DataForSEO competitors (off unless configured), SERP co-occurrence, and an LLM same-business check, each with its evidence.
  - Tracked keywords suggested from top GSC queries.
  - Needs C06.3.
- [ ] **C06.5 Onboarding wizard and setup card.**
  - The wizard: scope, verify, sources, first audit, tracked keywords, competitors.
  - A skippable "Finish setup N of M" dashboard card.
  - Progress text during slow steps.
  - Needs C06.1, C06.2 and C06.4.

### CI-07 Keyword gap and link gap
- [ ] **C07.1 Keyword gap backend.**
  - Doc check for `domain_intersection` / `page_intersection`.
  - You plus up to 4 competitors.
  - Categories: shared / missing / weak / strong / untapped / unique.
- [ ] **C07.2 Link gap backend.**
  - Categories: best / weak / strong / shared / unique, plus a "matches" count.
  - Needs C07.1.
- [ ] **C07.3 Gap UI.**
  - An overlap diagram.
  - Keyword results can be sent to Topics, Briefs or tracking.
  - Link results can be sent to Prospects (research only).
  - Needs C07.2.

### CI-08 Backlink change feed
- [ ] **C08.1 Backlink changes backend.**
  - New and lost referring domains, with the reason each link was lost.
  - Broken backlinks to our 404s, cross-checked with our crawl, become "redirect or restore" Actions.
  - Anchor over-optimisation flags.
  - No disavow.
- [ ] **C08.2 Backlink feed UI.** Includes a user-defined "best links" filter. Needs C08.1.

### CI-09 GSC history and opportunity views
- [ ] **C09.1 GSC opportunity backend.**
  - Check the retention policy before keeping GSC history beyond 16 months.
  - Position buckets.
  - CTR-vs-position outliers.
  - Content decay.
  - Low-hanging fruit (positions 4–20 with impressions).
  - Cannibalization *candidates*, keeping the "not proven" wording.
- [ ] **C09.2 GSC opportunity UI.** Includes creating title/meta Actions. Needs C09.1.

### CI-10 Report builder
- [ ] **C10.1 Report model and templates.** Widgets pinned to dated snapshots, each carrying its evidence label.
- [ ] **C10.2 Comparison, branding and live links.**
  - A compare-to period.
  - Organization logo and colours.
  - A live share link with a date switcher.
  - Needs C10.1.
- [ ] **C10.3 Scheduled delivery and AI summary.**
  - Email or PDF to external recipients, off until configured.
  - An AI summary where every sentence cites its widget, approved by a person before sending.
  - Needs C10.2.
- [ ] **C10.4 Report builder UI.** Needs C10.3.

### CI-11 Send to task tools
- [ ] **C11.1 Webhook and GitHub Issues.** From Findings and Actions, through the existing GitHub App, with an explicit user action each time.
- [ ] **C11.2 Jira, Trello and assignment.**
  - Jira and Trello connectors.
  - Assignment to a team member.
  - UI.
  - Needs C11.1.

### CI-12 Crawl statistics
- [ ] **C12.1 Crawl statistics backend.**
  - Internal-link importance score (PageRank-style).
  - Crawl-depth histogram.
  - Pages with only one internal link, and orphan candidates relative to this crawl.
  - Sitemap vs crawled pages.
  - Markup, canonical and hreflang distributions.
- [ ] **C12.2 Crawl statistics UI.** Needs C12.1.

### CI-13 Keyword strategy
- [ ] **C13.1 Deterministic clustering.** By shared top-10 URLs across stored SERP snapshots.
- [ ] **C13.2 Cluster naming, presets and difficulty.**
  - The LLM only names clusters and proposes pillar/subpage roles.
  - Presets: balanced, commercial, volume.
  - Traffic potential.
  - Provider keyword difficulty, labelled as the provider's.
  - Multi-label intent.
  - Needs C13.1.
- [ ] **C13.3 Keyword strategy UI.** Includes hand-off to Briefs and to C03 tracking. Needs C13.2 and C03.1.

### CI-14 Quick competitor domain snapshot
- [ ] **C14.1 Snapshot backend.** Labs keywords and traffic, position distribution, intent split, backlink summary and our own crawl facts.
- [ ] **C14.2 Snapshot UI.** The scope (country, device, date) is shown next to every KPI. Needs C14.1.

### CI-15 Streaming bot-log connectors
- [ ] **C15.1 Cloudflare connector.**
  - Cloudflare Logpush / Worker ingestion into the existing bot-log model.
  - Keeps only bot requests, with bot categories.
- [ ] **C15.2 Vercel, CloudFront and Fastly connectors.** Needs C15.1.
- [ ] **C15.3 Joins and UI.**
  - Join AI-bot hits and GA4 AI-referral sessions to the pages that AI answers cite.
  - UI.
  - Needs C15.2 and C05.2.

### CI-16 Business Profile change monitor
- [ ] **C16.1 Change log and alerts.**
- [ ] **C16.2 Revert and review drafts.**
  - Revert only after human approval.
  - A review inbox with AI-drafted replies, sent only after approval.
  - Needs C16.1.
- [ ] **C16.3 Business Profile monitor UI.** Needs C16.2.

### CI-17 Cross-project organisation
- [ ] **C17.1 Folders and starred items.** Aggregates only projects the user can access.
- [ ] **C17.2 Shared keyword lists and portfolios.**
  - Keyword lists shared within the organization.
  - Portfolios.
  - No cross-project leakage in caches or exports.
  - Needs C17.1.

### CI-18 to CI-27 (low priority)
- [ ] **C18.1 Geographic grid local-rank backend.**
  - DataForSEO Maps after a doc check.
  - Opt-in, with a budget cap.
  - Average rank, with positions beyond 20 counted as 21.
  - Good / average / poor buckets, and competitors per grid point.
- [ ] **C18.2 Geographic grid heatmap UI.** Needs C18.1.
- [ ] **C19.1 Provider metric badges.** DataForSEO domain rank, keyword difficulty and spam score, under their own names and linked to the provider's definitions.
- [ ] **C20.1 Content coverage and writing sub-scores.**
  - In Briefs and Quality review.
  - Topic coverage against crawled competitor pages.
  - Readability: Flesch for EN, Ateşman for TR.
  - Title, meta and alt checks.
  - Sub-scores shown separately, with no ranking guarantee.
- [ ] **C21.1 Personal SERP volatility.** Normalized edit distance of the daily top 10 for each tracked keyword. Needs C03.4.
- [ ] **C22.1 Cost and quota forecast.** An estimate before every job and schedule, plus a forecast of when the quota runs out.
- [ ] **C23.1 Shareable deep links.** Filters, scope and dates encoded in the URL, with no personal data.
- [ ] **C24.1 Method disclosure.**
  - A "How it works" panel per section.
  - Text summaries for charts.
  - Dated methodology banners.
  - An in-app "what's new" card.
- [ ] **C25.1 Empty states.** A static layout preview or the labelled synthetic demo, plus "Set up". Never fake numbers.
- [ ] **C26.1 Read-only project API / MCP.** Authorization and project isolation on every call.
- [ ] **C27.1 SERP title rewrite detector.** Compare our `<title>` with the title Google shows.

### Final
- [ ] **C99.1 Whole-backlog acceptance.**
  - Run the full backend suite, `npm test`, `npm run build`, `check:static` and the a11y audit.
  - Repair any failures.
  - Update `TODO.md`, `docs/IMPLEMENTATION_STATE.md` and the ledger.
  - Needs every task above.

## Blocked (needs the user)

(none)

## Log

2026-11-16 | setup | Plan created from the Semrush/Ahrefs review; runner installed (D465) | n/a
