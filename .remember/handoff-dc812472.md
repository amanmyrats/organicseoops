# Handoff dc812472 (slot 2 runner, task C11.1)

- Assigned C11.1; first open sub-task was C11.1c, split into C11.1c1 (done, ticked) and C11.1c2 (open, scope written in docs/RUNNER_PLAN.md).
- C11.1c1 code: backend/integrations/repository_{oauth,models,transport,views,admin}.py, urls.py, migrations/0030 (applied to slot 2 dev), tests in integrations/test_repository_oauth.py `RepositoryIssuesGrantTests` (3 tests pass) plus 2 existing RepositoryConsentTests pass.
- Log line and IMPLEMENTATION_STATE Next tasks already written.
- Finishing (advisor review): add viewer 403 / non-member 404 + issues callback/webhook hits to `test_issues_consent_route_takes_no_commit_and_uses_the_issues_app`, rerun only it; change Contract line "labels fixed" -> no labels (D435); fix Log wording (showmigrations showed 0030 applied); add plan notes: C11.1d must not label issues rows read-only; third GitHub App is a Live Verification operator step.
- End reply with: RESULT: C11.1c1 done - ... C11.1c2 and C11.1d open. Never commit.
