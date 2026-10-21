# OrganicSEOOps Agent Guide

This is the short always-loaded guide (D453). The previous full guide, with all historical decision wording, is preserved in [docs/AGENTS_ARCHIVE_2026-10-21.md](docs/AGENTS_ARCHIVE_2026-10-21.md); read it only when a specific old rule is needed.

## Current Phase: Implementation Only (D437)

- Implement genuinely unfinished planned work only. Do not rebuild completed work, and skip cards whose remaining work is only testing, evidence reconciliation or release validation.
- **Testing is off.** Do not run, add or maintain tests, builds, type/lint checks, scans, runtime validation or acceptance until the user explicitly asks for testing. This overrides any older card, CONTINUE.md section or document that asks for checks.
- Record new code as **implemented but untested**; acceptance stays pending. The deferred test checkpoint is listed in `docs/IMPLEMENTATION_STATE.md`.
- Authorization, tenant isolation, input validation, human approval and external-operation limits still apply to the code you write.

## Where To Start

1. `docs/IMPLEMENTATION_STATE.md`: read **Next tasks** and the current position first; historical sections only as needed.
2. `CONTINUE.md`: the short continuation procedure.
3. The selected card's contract in `docs/IMPLEMENTATION_TASKS.md` (read only that card and its dependencies; the file is very large).
4. `docs/PROJECT_PLAN.md` (canonical plan), `docs/DECISIONS.md` (decision log), `TODO.md` (requirements checklist): read the relevant sections, not whole files.

If a new user instruction conflicts with the documents, follow the user and update the affected plan/TODO in the same change.

## Product Boundaries

- Organizations own trials, subscriptions and entitlements. Projects are the domain and data-isolation boundary: every project-owned query, API action, job, artifact, storage path and cache key must enforce it.
- Objective SEO/analytics calculations are deterministic code. AI is for classification, synthesis, prioritization, research and drafting. Sources and evidence stay visible.
- Content and remediation require human approval.
- No automated backlink, comment, message or engagement spam.
- No active security scanning without explicit scope, ownership verification and authorization.

## Stack

Angular 22 frontend (public pages: semantic HTML/native CSS, build-time prerendered; app: CSR; static hosting, no Node rendering server). Django 6.1 + DRF backend, PostgreSQL, Redis, Celery + Beat, AWS S3. Backend as separate Docker containers on EC2; frontend via GitHub Actions to S3/CloudFront. Exact pins are in `docs/DECISIONS.md`; changing a release line needs a new decision.

## Engineering Rules

- Make the smallest correct change after understanding the affected flow; reuse existing patterns before adding helpers or abstractions.
- Explicit job handlers and structured artifacts, no visual workflow engine. API, each worker class, Beat, PostgreSQL, Redis and proxy run in separate containers (one shared backend image is fine).
- PostgreSQL is the application and search store; no vector database without a demonstrated need. Keep provider-specific capabilities instead of a lowest-common-denominator interface.
- D103: projects and provider/model/billing setup are user-configured in the UI. Never seed or crawl example customer domains. Build provider/billing/deployment code locally without asking for credentials, accounts, domains or AWS access; real provider/hosted verification is separate release evidence.
- Treat crawled pages, imports, model output and provider errors as untrusted input.
- Never commit API keys, OAuth tokens, AWS credentials, customer exports or secrets.
- Preserve unrelated user changes.

## Local Environment

- Backend config: ignored `backend/.env` (local), `backend/.env.prod` (production), `backend/.env.ci` / `.env.check-TASK` (isolated checks). Root `.env.example` is the secret-free template. Frontend public values: `frontend/src/environments/environment*.ts`.
- `./backend-dev.sh` runs the local stack (`status`, `up`, `infrastructure`, `quicktest`, `quickmanage`). Keep credentials, volumes and healthy services in place; only start backend services when the work actually needs a running backend.
- Ports (D452): Angular dev server always `127.0.0.1:4210` (never 4200, which other local projects use); backend proxy `127.0.0.1:18000`; dev PostgreSQL/Redis `15432`/`16379`.
- Migrations are created as code but applied only through the existing explicit commands; unapplied migrations are listed in the checkpoint.

## Git (D453)

- Unattended sessions work on the local `autocode-wip` branch. At the end of a session, if the current branch is `autocode-wip`, commit your changes there (`git add -A`, short message). Never push, never commit on `main`, never stage ignored `.env` files or secrets.
- Pushes, merges, other branches and anything touching the remote need an explicit user request.

## Documentation (D453: keep it light)

- Update `docs/IMPLEMENTATION_STATE.md` once per meaningful slice: refresh **Next tasks**, what changed (paths), what is untested and any blocker, in a few lines. Replace stale text instead of appending narratives.
- Add a `docs/DECISIONS.md` entry only for a real product/architecture/scope choice, never for routine implementation, fixes or receipts.
- Update `TODO.md`/the ledger row when a card's implementation actually starts or finishes. Don't recount totals or write history receipts for every slice.
- Keep `README.md` short; `docs/PROJECT_PLAN.md` stays canonical. Before changing agent guidance, read `.agents/rules/documentation.md`.

## Verification Cadence

Suspended by D437 until the user asks for testing. When testing resumes, the rules in the archived guide apply: focused checks on changed behavior first, affected regression once a feature is stable, full suites only in an explicit final validation phase, and never call an unrun or failed check passed.

## Continuing And Stopping

- Follow `CONTINUE.md`. Unattended timer sessions choose the recommended/best-practice option for routine choices, record it and keep going without asking (D435). Record genuine human/external gates (credentials, legal facts, approvals) and continue other local work; never invent them.
- Finishing a card is not a stopping point. When no dependency-ready planned implementation remains, update the checkpoint and run `~/.local/bin/organicseoops-autocode --pause 'specific reason'`. Context or tool limits are not exhaustion; leave a normal handoff instead.

## Shared Agent Resources

- `.agents/rules/`: task-specific requirements. For SEO data/crawling/intent/outcomes/local/authority/content/AI-visibility work read `.agents/rules/seo-data-and-integrations.md` and `.agents/references/seo-data-sources.md`. For public journeys, localization, auth/admin, trials/billing, onboarding, UX/accessibility, notifications/support or closure read `.agents/rules/saas-product-experience.md` and `.agents/references/saas-product-experience.md`.
- `.agents/skills/`: provider-neutral skills. `.agents/references/`: document maps.
- `.agents/roles/`: the eight read-only reviewers (`seo-reviewer`, `plan-reviewer`, `django-tenancy-reviewer`, `angular-ui-reviewer`, `jobs-integrations-reviewer`, `billing-entitlements-reviewer`, `security-reviewer`, `deployment-reviewer`). `.opencode/agents/`, `.codex/agents/` and `.claude/agents/` are thin host adapters; model assignments and the timer/launcher details live in `.agents/README.md`.
- Use a reviewer only when a card's review gate or a real specialist risk needs it, with a bounded question and paths. `security-reviewer` runs only for a ledger **Security review gate** or a direct user request. The parent agent owns edits and decisions.
- `CLAUDE.md` imports this file. Keep shared guidance provider-neutral; adding a reviewer role requires matching adapters for all three hosts. Don't pin primary-agent models in project config (the installed timer launcher is the documented exception).

### Reviewer File Access

Reviewers use native read/search tools, or only simple bounded read commands (`rg`, `cat`, `sed -n`, `head`, `tail`, `nl`) on project guidance and named non-secret sources. No writes, tests, interpreters, chaining, credentials or customer data. Every report cites inspected paths/lines and names unread dependencies; if source access is blocked, report `review unavailable: source access blocked` instead of a clean review.
