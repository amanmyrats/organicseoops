# Accessibility Checklist (P08-06d)

Target: WCAG 2.2 AA on public pages and signed-in screens. Automated checks catch only part of this; the manual
walkthrough below is a human step and stays open until someone performs it and records the result here.

## Automated audit (written, not yet run — D437)

```
cd frontend
npm start                       # or serve a production build; default http://127.0.0.1:4210
A11Y_SESSION_COOKIE=<sessionid of a dedicated local audit account> \
A11Y_ORGANIZATION_ID=<id> A11Y_PROJECT_ID=<id> npm run audit:a11y
```

`frontend/a11y/routes.audit.mjs` runs axe-core (WCAG 2.0/2.1/2.2 A+AA tags), a 320 CSS px reflow check and a keyboard
traversal (skip link first, every focused element visible with a focus indicator) for every route in
`publication-approvals.json`, the account pages and representative app screens, at desktop, 320px and dark scheme, with
reduced motion. Signed-in routes are skipped without a session cookie. The HTML report lands in `frontend/a11y/report/`.

## Manual walkthrough (human)

Record date, browser/AT versions, tester and findings per row.

| # | Check | How | Result |
| --- | --- | --- | --- |
| 1 | Screen reader page structure | NVDA + Firefox and VoiceOver + Safari: landmarks (header/main/footer), one `h1`, heading order, skip link | pending |
| 2 | Forms | Every input announced with its label, required state and help text; errors announced via `role="alert"` and focus not lost | pending |
| 3 | Live status | Loading/success messages (`role="status"`) announced once without stealing focus | pending |
| 4 | Tables | Captions and column headers read; wide tables scroll inside their region and the region is keyboard focusable | pending |
| 5 | Consent banner | Non-modal; reachable by keyboard; choices operable; "Privacy choices" reopen control in the footer | pending |
| 6 | Theme | Light/dark and Windows High Contrast (forced colors): text, borders, focus rings and status pills remain visible | pending |
| 7 | Zoom/reflow | 200% and 400% zoom, 320px width: no loss of content or two-dimensional scrolling (except data tables) | pending |
| 8 | Motion | `prefers-reduced-motion` removes the banner and skeleton animations | pending |
| 9 | Turkish | `lang` attributes switch with content; Turkish drafts are labeled as unreviewed in development | pending |
| 10 | Target size | Interactive targets at least 24×24 CSS px or spaced (2.5.8) | pending |
| 11 | External OAuth hand-offs | Google/Yandex/Bing/Meta consent pages are third-party; note issues but do not count them against the product | pending |

## Known limitations

- Provider consent pages and emailed links are outside this audit.
- Automated contrast checks use the current design tokens in `frontend/src/styles.css`; re-run after token changes.
