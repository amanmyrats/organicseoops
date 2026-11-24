// P08-06d: WCAG 2.2 AA automated checks (axe-core), keyboard focus traversal and 320px reflow.
import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const approvals = JSON.parse(readFileSync(new URL('../publication-approvals.json', import.meta.url), 'utf8'));
const publicRoutes = Object.keys(approvals.routes).map((path) => '/' + path);
const accountRoutes = ['/account/login', '/account/signup', '/account/password/reset'];
// Representative signed-in screens; ids come from the dedicated local audit fixture account.
const org = process.env.A11Y_ORGANIZATION_ID ?? '1', project = process.env.A11Y_PROJECT_ID ?? '1';
const appRoutes = ['/app', `/app/dashboard/${org}/${project}`, `/app/onboarding/${org}/${project}`, `/app/reports/${org}/${project}`,
  `/app/wordpress/${org}/${project}`, `/app/site-api/${org}/${project}`, `/app/social/${org}/${project}`, `/app/bing/${org}/${project}`, `/app/yandex/${org}/${project}`,
  // D462 pages split out of setup: Google sources, findings, crawl/indexation and page speed.
  `/app/search-console/${org}/${project}`, `/app/analytics/${org}/${project}`, `/app/findings/${org}/${project}`,
  `/app/indexation/${org}/${project}`, `/app/page-speed/${org}/${project}`,
  // CI-01 site health score and issue list.
  `/app/site-health/${org}/${project}`,
  // CI-03 rank tracking setup.
  `/app/rank-tracking/${org}/${project}`,
  // CI-04 change calendar.
  `/app/change-calendar/${org}/${project}`,
  // CI-14 domain snapshot.
  `/app/domain-snapshot/${org}/${project}`,
  // Workspace shell states: tabbed section page with sub-tabs, and organization tabs.
  `/app/competitor-pages/${org}/${project}`, `/app/query-pages/${org}/${project}`, `/app?org=${org}&tab=team`, `/app?org=${org}&tab=settings`];
const session = process.env.A11Y_SESSION_COOKIE;

async function signIn(page, baseURL) {
  if (!session) return false;
  const { hostname } = new URL(baseURL);
  await page.context().addCookies([{ name: 'sessionid', value: session, domain: hostname, path: '/', httpOnly: true }]);
  return true;
}

// A rejected session redirects to the login page, which would pass axe by itself: signed-in routes must stay on the route.
async function stayedSignedIn(page, route) {
  expect(new URL(page.url()).pathname, `signed-in session was rejected on ${route}`).toBe(new URL(route, page.url()).pathname);
  const session = await page.request.get('/_allauth/browser/v1/auth/session');
  expect(session.status(), `the session cookie is not accepted by the backend (${route})`).toBe(200);
}

async function audit(page, route, signedIn = false) {
  await page.goto(route, { waitUntil: 'networkidle' });
  if (signedIn) await stayedSignedIn(page, route);
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  const summary = results.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.length} node(s) — ${v.help} `
    + `[${v.nodes.slice(0, 3).map((node) => node.target.join(' ')).join(', ')}]`);
  expect(summary, `axe violations on ${route}`).toEqual([]);
  // 1.4.10 Reflow: no horizontal scrolling at 320 CSS px.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `horizontal overflow on ${route}`).toBeLessThanOrEqual(1);
}

async function keyboard(page, route, signedIn = false) {
  await page.goto(route, { waitUntil: 'networkidle' });
  if (signedIn) await stayedSignedIn(page, route);
  await page.keyboard.press('Tab');
  const first = await page.evaluate(() => document.activeElement?.className ?? '');
  expect(first, `skip link should receive first focus on ${route}`).toContain('skip-link');
  for (let step = 0; step < 40; step++) {
    const state = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return { done: true };
      const box = el.getBoundingClientRect(), style = getComputedStyle(el);
      const visibleFocus = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 || style.boxShadow !== 'none';
      return { done: false, tag: el.tagName, sized: box.width > 0 && box.height > 0, visibleFocus,
        hidden: style.visibility === 'hidden' || style.display === 'none' };
    });
    if (state.done) break;
    expect(state.hidden, `focused hidden element on ${route}`).toBe(false);
    expect(state.sized, `focused zero-size ${state.tag} on ${route}`).toBe(true);
    expect(state.visibleFocus, `no visible focus indicator on ${state.tag} at ${route}`).toBe(true);
    await page.keyboard.press('Tab');
  }
}

for (const route of [...publicRoutes, ...accountRoutes]) {
  test(`axe + reflow ${route}`, async ({ page }) => audit(page, route));
  test(`keyboard ${route}`, async ({ page }) => keyboard(page, route));
}

for (const route of appRoutes) {
  test(`axe + reflow (signed in) ${route}`, async ({ page, baseURL }) => {
    test.skip(!(await signIn(page, baseURL)), 'Set A11Y_SESSION_COOKIE to audit signed-in screens.');
    await audit(page, route, true);
  });
  test(`keyboard (signed in) ${route}`, async ({ page, baseURL }) => {
    test.skip(!(await signIn(page, baseURL)), 'Set A11Y_SESSION_COOKIE to audit signed-in screens.');
    await keyboard(page, route, true);
  });
}
