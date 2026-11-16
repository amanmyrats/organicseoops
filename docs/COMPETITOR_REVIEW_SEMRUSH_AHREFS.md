# Semrush and Ahrefs Product Review (2026-11-16)

User-requested product study of Semrush and Ahrefs to find improvements for OrganicSEOOps. The backlog it produced is in `TODO.md` → **Improvements From Semrush/Ahrefs Review**. It is the active plan since D465 (2026-11-16); run-sized tasks are in [RUNNER_PLAN.md](RUNNER_PLAN.md).

## How it was done

- Two reverse-engineer agents studied Semrush and Ahrefs in parallel, starting from public help pages, API docs and product posts. They used the user's logged-in Chrome for screens the docs don't show.
- Raw evidence lives outside the repo:
  - `~/re-cases/2026-11-16-semrush/` (`notes/findings.md`, `work/docs/A|B|C-*.md`)
  - `~/re-cases/2026-11-16-ahrefs/` (`notes/findings.md`, `work/docs/group{A,B,C}-subagent.md`)
- Every claim there carries a source URL or names the app screen it was seen on.
- Metric formulas are mostly unpublished. The help pages contradict each other in places (Semrush's AI Visibility score definition, Ahrefs' prompt index size), so treat the formulas below as documented inputs, not exact weights.

### Side effects and terms

**Semrush.** Clicking "Set up dashboard" started Semrush's server-side AI brand-profile generation. When the agent returned, Brand profile and Focus areas were marked complete, though it had never pressed Continue. Review that project's brand profile and focus areas. Nothing else changed. Lookups used: one Domain Overview of the user's own domain, plus two free sample reports.

**Ahrefs.** Nothing was saved and no lookups were used.

**Terms of service.** Ahrefs' Terms (clause 4.4 (e), (i), (j), (l)) forbid reverse engineering, automated use outside the API, and using Ahrefs to build a competing product. The agent stopped in-app work when it found this. Semrush's terms likely have similar clauses (not checked). Any further in-app study is the user's call. This review records concepts and publicly documented behaviour only, in our own words.

## What they are

**Semrush** is a set of separately priced toolkits on a shared base: SEO, AI Visibility, Traffic & Market, Local, Content, AI PR, Social, Reports and Apps. The base is a project or folder per domain, plus a brand profile, a competitor set, and one reporting and sharing layer. Its value comes from three things:
1. A web-scale keyword, backlink and clickstream index.
2. Fixed-rule monitoring of your own site (Site Audit, Position Tracking).
3. Turning numbers into to-do lists: gap categories, "How to fix" popovers, "Send to Trello/Zapier", "What's next" cards and white-label scheduled reports.

**Ahrefs** is a set of tools on its own web-scale index. The index covers backlinks, about 110B keywords, SERP snapshots, a 23B-page content index, a 450–570M AI-prompt index and a YouTube index. It is sticky for four reasons:
1. One target box with four scope modes that works the same in every tool.
2. Comparison against an earlier period or competitors on nearly every report.
3. A free, unlimited tier for verified site owners (Ahrefs Free), which acts as the acquisition funnel.
4. Brand Radar, its fast-growing AI-visibility product.

## Where OrganicSEOOps is already comparable or stronger

| Area | Us | Them |
| --- | --- | --- |
| Measured data | GSC, query/page pairs, GA4, Bing, Yandex | Mostly modelled estimates. Neither integrates Bing or Yandex webmaster data. |
| Core Web Vitals | PageSpeed plus CrUX field data, with history and alerts | Semrush: Lighthouse lab data on 10 pages. Ahrefs: PSI via the user's own key. |
| Evidence | Dated snapshots, sample denominators, visible methodology | Point-in-time numbers, occasional banners, contradicting definitions |
| Fix delivery | Human-approved GitHub PRs, WordPress, Website API | Semrush: Trello/Zapier tasks. Ahrefs: live JS patches. |
| Content governance | Brief → studio → quality review → human approval → publish | Similar loop, but Semrush's GBP agent auto-posts and auto-replies |
| AI visibility (own prompts) | Methodology, prompt sets, samples, schedules, history, human reports, mention and citation rates | Bigger ready-made index. Our core tracking is comparable. |
| Competitor page analysis | Headings, metadata, dates, formats, internal links, schema, link categories, Lighthouse | Mostly domain-level index metrics |
| Passive technical depth | Headers, TLS, resources, redirect chains, bot logs | HTTPS checks; Ahrefs Bot Analytics (CDN log streaming) |
| Data rights | Strict project isolation, export, retention | Shared pools; per-object access control is Enterprise-only |

## Key patterns worth adopting

1. **One headline health score per area,** with a plain-language band. Semrush Site Health: errors and warnings weighted over the checks performed. Ahrefs Health Score: % of crawled internal URLs with no error-level issue; bands 0–30 / 31–70 / 71–90 / 91–100.
2. **Changes everywhere:** "N new / N fixed since last crawl", new/lost/improved/declined keywords and links, sparklines, compare any two crawls, Ahrefs' day-by-day change Calendar.
3. **AI-search readiness inside the audit.** Semrush has an "AI Search Health" score and filter. Ahrefs has an "AI Discoverability" category. Both cover AI-bot robots rules, per-bot consistency, llms.txt, JS-only content, page weight and stale dates. (Ahrefs' own data: about 97% of llms.txt files are never fetched, so label llms.txt an emerging convention.)
4. **Rank tracking** as the core recurring habit. Its metrics:
   - Visibility %: CTR-weighted, 100% means position 1 for every keyword.
   - Share of voice: volume-weighted.
   - Average position.
   - Position buckets: 1–3, 4–10, 11–20, 21–50, 51–100.
   - SERP features owned, including AI Overview presence and citation.
   - Cannibalization health.
   - A target URL per keyword, with an "outranked" alert.
   - Search Console metrics shown alongside.
5. **Competitive AI visibility.** Its building blocks:
   - Mention and citation (once per response).
   - AI share of voice among the configured brands.
   - The only-us / with-others / only-competitors split.
   - A list of responses that mention only competitors.
   - Cited sources as missing / shared / strong / unique.
   - Sentiment by aspect, with the snippet shown (net sentiment = positive % − negative %).
   - Intent and funnel tags per prompt.
   - Cost per check (prompt × engine × location), estimated before scheduling.
6. **Onboarding:**
   - Semrush has an AI pass (about 60 s) that pre-fills brand name, location and About, with live progress narration, plus 9 suggested rivals. These beat its own keyword-overlap competitors.
   - Ahrefs has bulk "Import from GSC" with automatic ownership verification, and scope modes (exact URL / path / domain / subdomains plus protocol).
   - Both show a "Finish setup N of M" card.
7. **Gap categories that turn into to-do lists:**

   | Gap | Categories |
   | --- | --- |
   | Keyword Gap | shared / missing / weak / strong / untapped / unique |
   | Backlink Gap | best / weak / strong / shared / unique, plus a "matches" count |
   | Ahrefs link intersect | linking to N competitors but not you |
8. **Report builder:**
   - Widget canvas with templates.
   - A compare-to period.
   - An AI summary.
   - White-label branding and a live share link.
   - Scheduled PDF or email to people without an account.
9. **Method disclosure next to the number:**
   - Semrush: "How it works", "How we gather data", and an "Open data summary" (a text alternative) on every chart.
   - Ahrefs: dated data-quality banners on affected reports.
10. **Smaller patterns:**
    - Ahrefs keeps view state in the URL, so every view is a shareable deep link.
    - Both estimate the credit cost before a run and forecast when the quota runs out.
    - Ahrefs has an in-app changelog card.
    - Semrush has "Send to" Trello/Zapier, and issue hiding that drops the issue from the score.

## Not feasible or not wanted

- **Needs a web-scale index or browsing panel** (we can't compute these):
  - Authority Score, Domain Rating, URL Rating, Ahrefs Rank.
  - Our own keyword difficulty or toxicity index.
  - Content Explorer.
  - Traffic across all channels for any site.
  - A global prompt-database benchmark.
  - A global SERP volatility index.
- **Substitute:** show DataForSEO's own metrics labelled as provider estimates. That covers domain rank, `bulk_keyword_difficulty`, spam score, Labs traffic, `llm_mentions` and `ai_keyword_data`.
- **Against our principles:**
  - Outreach email sequences or journalist mailers.
  - Business Profile auto-posting and automatic review replies (drafts approved one by one are fine).
  - Disavow automation.
  - Client-side live HTML patches outside the repository or CMS approval flow.
  - Fake-number "preview" widgets.
  - Unlabelled "AI impressions" built on borrowed search volume.
  - A home-grown authority score presented as fact.
  - Crawling while pretending to be an AI bot. Evaluate robots rules per agent token instead.

## Clean-room formulas (our wording, for the backlog)

Published in the product's methodology panels, never hidden:

- **Site Health.** Two candidate formulas:
  - Ahrefs-style: `100 × URLs_without_error / URLs_crawled`.
  - Weighted: `100 × (1 − (Σ w_e·pages_e + Σ w_w·pages_w) / (applicable_checks × pages_crawled))`.
  - Either way, notices weigh 0, suppressed issues are excluded with a recorded reason, and partial crawl coverage is stated next to the score.
  - **Crawl diff:** keep a snapshot per crawl. An issue is new if present now and absent before, and fixed if the reverse.
- **AI robots matrix.** For each robots.txt file × agent token × sampled path, the result is allowed / disallowed / no rule / robots unavailable. Agent tokens: GPTBot, OAI-SearchBot, ChatGPT-User, Google-Extended, PerplexityBot, Perplexity-User, ClaudeBot, Claude-SearchBot, Claude-User, Applebot-Extended, CCBot. Reuse `RobotsResult.allows()` in `backend/jobs/crawling.py`.
- **Visibility.** `Σ_k CTR(pos_k) / (N × CTR(1))`, with CTR = 0 outside the top N and the CTR table published.
- **Share of voice.** `SoV_d = Σ_k vol_k·CTR(pos_{d,k}) / Σ_d Σ_k vol_k·CTR(pos_{d,k})`.
- **Cannibalization health.** `1 − |{k : at least 2 of our URLs in top N}| / |K|`. Keep the existing "candidates, not proven" wording.
- **AI share of voice.** `mentions_brand / Σ mentions(brand + competitors)`, per engine and batch, with the sample denominator shown.
- **Citation position.** Where our domain sits in the answer's source list.
- **Source opportunities.** Domains cited in answers that name a competitor but not us.
- **Keyword clustering.** By shared top-10 URLs across our stored SERP snapshots. This is deterministic and more accurate than Ahrefs' #1-only parent topic.
- **AI onboarding proposals.** The LLM returns JSON matching the `ProjectConfiguration` fields, each as `{value, source_url, quote}`. Nothing is saved until the user accepts it.

## Caveats

- **"Lacks" claims came from grep only.** The gap statements ("no health score", "no crawl diff", "no share of voice", "no sentiment", "no rank tracking") came from the agents searching the repo. Confirm them against `backend/jobs/findings.py`, the Quality review section and `jobs/serp_schedule.py` before starting a card.
- **Provider details need checking.** DataForSEO endpoints were confirmed on docs.dataforseo.com, but field definitions and prices were not. Check them before committing to rank tracking, AI visibility v2, gap or backlink-feed work.
