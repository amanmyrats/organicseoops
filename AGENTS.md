# OrganicSEOOps Agent Guide

This is the short always-loaded guide (D453). The previous full guide, with all historical decision wording, is preserved in [docs/AGENTS_ARCHIVE_2026-10-21.md](docs/AGENTS_ARCHIVE_2026-10-21.md); read it only when a specific old rule is needed.

## Current Phase: Semrush/Ahrefs Improvements (D465)

- **Active plan: [docs/RUNNER_PLAN.md](docs/RUNNER_PLAN.md).** It splits the `TODO.md` CI-01…CI-27 backlog (from [docs/COMPETITOR_REVIEW_SEMRUSH_AHREFS.md](docs/COMPETITOR_REVIEW_SEMRUSH_AHREFS.md)) into run-sized tasks. Follow its **Runner rules**: do the first available task, with tests for the new behavior.
- The earlier D459 test plan is complete. Don't rebuild completed work; repair regressions you cause in the owning code with a regression check.
- Record every result honestly with the exact command and outcome; an unrun, skipped or failed check is never reported as passed. Mark a ledger row `verified` only with a passing current-source check.
- Authorization, tenant isolation, input validation, human approval and external-operation limits still apply. No live provider/payment/mail/deploy operations.
- **Turkish (D458):** agent-authored Turkish is production text; no human bilingual review gate.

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
- **Elegant UI (D457):** every public and app screen must look polished and intentional, not like a bare default form. Use the shared design tokens/components (P3A-09a), consistent typography, spacing, color, clear visual hierarchy and refined states (loading/empty/error), while keeping semantic HTML, native CSS on public pages and WCAG 2.2 AA. Details: `.agents/rules/saas-product-experience.md`.
- Treat crawled pages, imports, model output and provider errors as untrusted input.
- Never commit API keys, OAuth tokens, AWS credentials, customer exports or secrets.
- Preserve unrelated user changes.

## Local Environment

- Backend config: ignored `backend/.env` (local), `backend/.env.prod` (production), `backend/.env.ci` / `.env.check-TASK` (isolated checks). Root `.env.example` is the secret-free template. Frontend public values: `frontend/src/environments/environment*.ts`.
- `./backend-dev.sh` runs the local stack (`status`, `up`, `infrastructure`, `quicktest`, `quickmanage`). Keep credentials, volumes and healthy services in place; only start backend services when the work actually needs a running backend.
- Ports (D452): Angular dev server always `127.0.0.1:4210` (never 4200, which other local projects use); backend proxy `127.0.0.1:18000`; dev PostgreSQL/Redis `15432`/`16379`.
- Migrations are created as code but applied only through the existing explicit commands; unapplied migrations are listed in the checkpoint.

## Git

- Work happens on the local `autocode-wip` branch. Do not commit, push, merge or switch branches unless the user explicitly asks (D454). Never stage ignored `.env` files or secrets.

## Documentation (D453: keep it light)

- Update `docs/IMPLEMENTATION_STATE.md` once per meaningful slice: refresh **Next tasks**, what changed (paths), what is untested and any blocker, in a few lines. Replace stale text instead of appending narratives.
- Add a `docs/DECISIONS.md` entry only for a real product/architecture/scope choice, never for routine implementation, fixes or receipts.
- Update `TODO.md`/the ledger row when a card's implementation actually starts or finishes. Don't recount totals or write history receipts for every slice.
- Keep `README.md` short; `docs/PROJECT_PLAN.md` stays canonical. Before changing agent guidance, read `.agents/rules/documentation.md`.

## Verification Cadence

Active (D459). Backend tests here are slow integration tests (1–3 s each), so keep session testing small: run only the tests you wrote or changed, by name (`./backend-dev.sh quicktest app.test_module.Class.test_name`), and the changed component's spec. No wide regression or full-suite runs unless the user asks; runner sessions follow `docs/RUNNER_PLAN.md` rule 7. Reuse existing meaningful tests; add tests only for uncovered changed behavior or risk (D427). Don't launch duplicate long checks; wait for a running one instead. Never call an unrun or failed check passed.

## Continuing And Stopping

- Follow `CONTINUE.md`. Unattended runner sessions choose the recommended/best-practice option for routine choices, record it and keep going without asking (D435).
- **Unattended runner (D465):** `scripts/agent-runner.sh`, started by cron every 7 minutes (`scripts/agent-cron.sh enable|disable|status|pause|resume`). It opens one visible Claude Code session per run for one `docs/RUNNER_PLAN.md` task. It skips while paused (`.agent/PAUSE`), while another Claude session in this repo is busy, after edits by someone else in the last 10 minutes, when usage limits are used up, and when no open task remains.
- **All coding gets done (D455–D457).** Missing credentials, provider/platform choice, customer demand, legal values or human approval never block code: build it fully configurable, with draft defaults clearly labeled "pending confirmation", and production behavior off until real values are entered. Never invent credentials or claim live evidence. Live steps go to `TODO.md` → Live Verification (Later).
- A runner session does one plan task and stops. Interactive sessions may continue with the next task. A task that needs the user goes under **Blocked** in the plan with the question. When no task is available, the session runs `scripts/agent-cron.sh pause`; the runner also skips by itself when no open task remains. The old one-minute systemd launcher and its D131 `--pause` command were removed (D465).

## Shared Agent Resources

- `.agents/rules/`: task-specific requirements. For SEO data/crawling/intent/outcomes/local/authority/content/AI-visibility work read `.agents/rules/seo-data-and-integrations.md` and `.agents/references/seo-data-sources.md`. For public journeys, localization, auth/admin, trials/billing, onboarding, UX/accessibility, notifications/support or closure read `.agents/rules/saas-product-experience.md` and `.agents/references/saas-product-experience.md`.
- `.agents/skills/`: provider-neutral skills. `.agents/references/`: document maps.
- `.agents/roles/`: the eight read-only reviewers (`seo-reviewer`, `plan-reviewer`, `django-tenancy-reviewer`, `angular-ui-reviewer`, `jobs-integrations-reviewer`, `billing-entitlements-reviewer`, `security-reviewer`, `deployment-reviewer`). `.opencode/agents/`, `.codex/agents/` and `.claude/agents/` are thin host adapters; model assignments live in `.agents/README.md`. The 7-minute cron runner launches Claude Code sessions (D465); Claude reviewers run on `haiku` (angular-ui) or `sonnet` (others).
- Use a reviewer only when a card's review gate or a real specialist risk needs it, with a bounded question and paths. `security-reviewer` runs only for a ledger **Security review gate** or a direct user request. The parent agent owns edits and decisions.
- `CLAUDE.md` imports this file. Keep shared guidance provider-neutral; adding a reviewer role requires matching adapters for all three hosts. Don't pin primary-agent models in project config (the runner script `scripts/agent-runner.sh` is the documented exception: per D468, Sonnet 5.5 at high effort writes the code with the Fable 5.2 advisor, Opus 5.5 takes sensitive or failed tasks and reviews every Sonnet result).

### Reviewer File Access

Reviewers use native read/search tools, or only simple bounded read commands (`rg`, `cat`, `sed -n`, `head`, `tail`, `nl`) on project guidance and named non-secret sources. No writes, tests, interpreters, chaining, credentials or customer data. Every report cites inspected paths/lines and names unread dependencies; if source access is blocked, report `review unavailable: source access blocked` instead of a clean review.

## Local Credentials

- Keep this project's local secrets (pem files, Apple/Android signing files and provisioning profiles, API keys, service-account JSON files) in `.credentials/` at the repository root. Create it with mode 700 when it is missing and make sure `/.credentials/` is listed in `.gitignore`.
- When a task downloads or generates such a file, move it into `.credentials/` right away with mode 600 instead of leaving it in a downloads folder or elsewhere in the repository.
- Project `.env` files and env samples (`.env.example` and similar) are not credential files: leave them where the project expects them and never move them into `.credentials/`.
- Never commit these files, copy them elsewhere in the repository, or paste their values into code, logs, chat replies or external requests.

## AI Model Selection Inputs

- Every input where a user chooses or enters an AI model (dropdown, text field, admin form) shows recommended models directly below it, in the interface language and in plain words: which model to pick for that specific use, why, and the price per 1M tokens. When one model does not fit every case, list several with when to choose each (for example quality versus cost).
- Keep the advice in one place per project and reuse it; update it when providers release models or change prices. Recommendations are advice only and never replace catalog, eligibility or server-side checks.
