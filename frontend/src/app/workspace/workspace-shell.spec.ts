import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { environment } from '../../environments/environment';
import { METHOD_REVIEWED } from './method-disclosure';
import { WorkspaceContextBar } from './workspace-context-bar';
import { WorkspaceNav } from './workspace-nav';
import { workspaceRoutes } from './workspace.routes';
import { itemSegments, organizationTabs, projectSections, sectionForSegment } from './workspace-sections';

@Component({ template: '' })
class Blank {}

@Component({
  imports: [WorkspaceNav, WorkspaceContextBar],
  template: '<div class="app-layout"><app-workspace-nav /><main><app-workspace-context-bar /></main></div>',
})
class Host {}

class FakeApi {
  language: 'en' | 'tr' = 'en';
  organizationsResult = { status: 200, body: { organizations: [
    { id: 7, name: 'Agency', role: 'owner', is_suspended: false },
    { id: 8, name: 'Second', role: 'member', is_suspended: false },
  ] } as Record<string, unknown> };
  projectRows: Record<number, unknown[]> = {
    7: [{ id: 9, name: 'Client site', canonical_origin: 'https://client.example' },
      { id: 10, name: 'Other client', canonical_origin: 'https://other.example' }],
    8: [{ id: 12, name: 'Member project', canonical_origin: 'https://member.example' }],
  };
  logoutStatus = 200;
  organizations = vi.fn(async () => this.organizationsResult);
  projects = vi.fn(async (id: number) => ({ status: 200, body: { projects: this.projectRows[id] ?? [] } }));
  productLanguage = vi.fn(async () => ({ status: 200,
    body: { language: this.language, current_ui_language: this.language, current_email_language: 'en' } }));
  logout = vi.fn(async () => ({ status: this.logoutStatus, body: {} }));
}

async function settle(fixture: ComponentFixture<Host>) {
  for (let step = 0; step < 4; step++) { await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges(); }
}

async function open(url: string, api = new FakeApi()) {
  TestBed.configureTestingModule({
    providers: [{ provide: AccountApi, useValue: api }, provideRouter([
      { path: 'app', component: Blank },
      { path: 'app/:section/:organizationId/:projectId/:detailId', component: Blank },
      { path: 'app/:section/:organizationId/:projectId', component: Blank },
      { path: 'app/:section/:organizationId', component: Blank },
      { path: 'account/:page', component: Blank },
    ])],
  });
  const fixture = TestBed.createComponent(Host);
  const router = TestBed.inject(Router);
  await router.navigateByUrl(url);
  await settle(fixture);
  return { fixture, router, api, root: fixture.nativeElement as HTMLElement };
}

const texts = (root: HTMLElement, selector: string) =>
  Array.from(root.querySelectorAll(selector)).map((node) => node.textContent?.trim());

describe('Workspace shell', () => {
  afterEach(() => vi.restoreAllMocks());

  it('groups every routed project page into a section and every organization page into a tab', () => {
    for (const route of workspaceRoutes) {
      const [segment, ...rest] = route.path!.split('/');
      if (rest.includes(':projectId')) expect(sectionForSegment(segment), segment).not.toBeNull();
      else if (rest.includes(':organizationId')) expect(organizationTabs.some((tab) => tab.segment === segment), segment).toBe(true);
    }
    for (const segment of projectSections.flatMap((section) => section.items.flatMap(itemSegments))) {
      expect(workspaceRoutes.some((route) => route.path === `${segment}/:organizationId/:projectId`), segment).toBe(true);
    }
  });

  it('shows project sections, breadcrumbs and the current section tabs', async () => {
    const { root } = await open('/app/competitor-pages/7/9');
    expect(root.querySelector('#ws-project-heading')?.textContent).toContain('Client site');
    const active = root.querySelector<HTMLAnchorElement>('.ws-nav a.is-active')!;
    expect(active.textContent).toContain('Competitors');
    expect(active.getAttribute('aria-current')).toBe('true');
    expect(active.getAttribute('href')).toBe('/app/competitor-roots/7/9');
    expect(texts(root, '.breadcrumbs li')).toEqual(['Agency', 'Client site', 'Competitors']);
    expect(texts(root, '.ws-tabs a')).toEqual(['Home pages', 'Pages', 'Schema', 'Link categories', 'Lighthouse']);
    const current = root.querySelector('.ws-tabs a[aria-current="page"]')!;
    expect(current.textContent).toBe('Pages');
    expect(current.getAttribute('href')).toBe('/app/competitor-pages/7/9');
    expect(texts(root, '.ws-subtabs a')).toEqual(['Metadata', 'Headings', 'Topic ideas', 'Dates', 'Content formats', 'Internal links']);
    expect(root.querySelector('.ws-subtabs a[aria-current="page"]')?.textContent).toBe('Metadata');
    expect(root.querySelector<HTMLDetailsElement>('details.ws-org-group')!.open).toBe(false);
  });

  it('shows a closed "How it works" panel for the project section and follows the section and language', async () => {
    const { root, router, fixture } = await open('/app/site-health/7/9');
    const panel = root.querySelector<HTMLDetailsElement>('details.ws-method')!;
    expect(panel.open).toBe(false);
    expect(panel.querySelector('summary')?.textContent).toContain('How it works');
    expect(texts(panel, 'dt')).toEqual(['What it measures', 'Where the data comes from', 'Limits']);
    expect(panel.querySelector('dd')?.textContent).toContain('Crawl results');
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(METHOD_REVIEWED);
    await router.navigateByUrl('/app/keywords/7/9'); await settle(fixture);
    expect(root.querySelector('details.ws-method dd')?.textContent).toContain('Keyword ideas');
    await router.navigateByUrl('/app?org=7'); await settle(fixture);
    expect(root.querySelector('details.ws-method')).toBeNull();
  });

  it('shows the "How it works" copy in Turkish', async () => {
    const api = new FakeApi(); api.language = 'tr';
    const { root } = await open('/app/site-health/7/9', api);
    expect(root.querySelector('details.ws-method summary')?.textContent).toContain('Nasıl çalışır');
    expect(texts(root, 'details.ws-method dt')).toEqual(['Neyi ölçer', 'Veri nereden gelir', 'Sınırlar']);
    expect(root.querySelector('details.ws-method dd')?.textContent).toContain('tarama sonuçları');
  });

  it('keeps the parent tab marked on a sub-page and the sub-page when switching projects', async () => {
    const { root, router, fixture } = await open('/app/query-pages/7/9');
    expect(texts(root, '.breadcrumbs li')).toEqual(['Agency', 'Client site', 'Search engines']);
    expect(texts(root, '.ws-tabs a')).toEqual(['Google Search Console', 'Google Analytics', 'Bing', 'Yandex']);
    const parent = root.querySelector('.ws-tabs a.is-active')!;
    expect(parent.textContent).toBe('Google Search Console');
    expect(parent.getAttribute('aria-current')).toBe('true');
    expect(root.querySelector('.ws-subtabs')?.getAttribute('aria-label')).toBe('Google Search Console: Sub-pages');
    expect(root.querySelector('.ws-subtabs a[aria-current="page"]')?.getAttribute('href')).toBe('/app/query-pages/7/9');
    const switcher = root.querySelector<HTMLSelectElement>('#ws-project')!;
    switcher.value = '10'; switcher.dispatchEvent(new Event('change')); await settle(fixture);
    expect(router.url).toBe('/app/query-pages/7/10');
    await router.navigateByUrl('/app/keywords/7/10'); await settle(fixture);
    expect(texts(root, '.breadcrumbs li').at(-1)).toBe('Market research');
    expect(root.querySelector('.ws-subtabs')).toBeNull();
  });

  it('hides development-only pages from production navigation', async () => {
    const build = environment as { production: boolean }; const production = build.production;
    try {
      build.production = true;
      const { root } = await open('/app/dashboard/7/9');
      expect(texts(root, '.ws-tabs a')).toEqual(['Dashboard', 'Change calendar', 'Setup and sources', 'First audit', 'API and MCP access']);
    } finally { build.production = production; }
  });

  it('scopes organization pages by role and keeps the area when switching projects', async () => {
    const { root, router, api, fixture } = await open('/app?org=8&tab=settings');
    expect(api.projects).toHaveBeenCalledWith(8);
    expect(texts(root, '.ws-org-group .ws-link')).toEqual(['Projects', 'Lists and portfolios', 'Settings']);
    expect(root.querySelector('.ws-org-group .ws-link[aria-current="page"]')?.textContent).toContain('Settings');
    expect(root.querySelector('#ws-project-heading')).toBeNull();
    expect(texts(root, '.breadcrumbs li')).toEqual(['Second', 'Settings']);
    const project = root.querySelector<HTMLSelectElement>('#ws-project')!;
    project.value = '12'; project.dispatchEvent(new Event('change')); await settle(fixture);
    expect(router.url).toBe('/app/dashboard/8/12');

    await router.navigateByUrl('/app?org=7'); await settle(fixture);
    expect(texts(root, '.ws-org-group .ws-link')).toHaveLength(8);
    expect(root.querySelector('.ws-org-group a[href="/app/billing/7"]')).not.toBeNull();
    await router.navigateByUrl('/app/passive-tls/7/9'); await settle(fixture);
    const switcher = root.querySelector<HTMLSelectElement>('#ws-project')!;
    switcher.value = '10'; switcher.dispatchEvent(new Event('change')); await settle(fixture);
    expect(router.url).toBe('/app/passive-tls/7/10');
    await router.navigateByUrl('/app/outcomes/7/10/a64070a5'); await settle(fixture);
    expect(texts(root, '.breadcrumbs li')).toEqual(['Agency', 'Other client', 'Actions']);
    const again = root.querySelector<HTMLSelectElement>('#ws-project')!;
    again.value = '9'; again.dispatchEvent(new Event('change')); await settle(fixture);
    expect(router.url).toBe('/app/actions/7/9');
  });

  it('reports unavailable context instead of guessing, then retries', async () => {
    const api = new FakeApi();
    api.organizationsResult = { status: 503, body: {} };
    const { root, fixture } = await open('/app/dashboard/7/9', api);
    expect(root.querySelector('.ws-failed')?.textContent).toContain('Workspace context is unavailable.');
    expect(root.querySelector('.ws-nav')).toBeNull();
    api.organizationsResult = new FakeApi().organizationsResult;
    root.querySelector<HTMLButtonElement>('.ws-failed button')!.click(); await settle(fixture);
    expect(root.querySelector('#ws-project-heading')?.textContent).toContain('Client site');
  });

  it('follows the Turkish product language', async () => {
    const api = new FakeApi(); api.language = 'tr';
    const { root } = await open('/app/competitor-pages/7/9', api);
    expect(root.querySelector('.ws-nav a.is-active')?.textContent).toContain('Rakipler');
    expect(texts(root, '.breadcrumbs li').at(-1)).toBe('Rakipler');
    expect(root.querySelector('.ws-sidebar')?.getAttribute('lang')).toBe('tr');
  });

  it('opens and closes the narrow-screen drawer and signs out', async () => {
    const { root, router, api, fixture } = await open('/app/dashboard/7/9');
    const menu = root.querySelector<HTMLButtonElement>('.ws-menu-button')!;
    expect(menu.getAttribute('aria-expanded')).toBe('false');
    menu.click(); fixture.detectChanges();
    expect(menu.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('.ws-sidebar')?.classList).toContain('is-open');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); fixture.detectChanges();
    expect(root.querySelector('.ws-sidebar')?.classList).not.toContain('is-open');

    api.logoutStatus = 500;
    const signOut = root.querySelector<HTMLButtonElement>('.ws-account button')!;
    signOut.click(); await settle(fixture);
    expect(root.querySelector('.ws-account [role="alert"]')?.textContent).toContain('Sign out failed');
    expect(router.url).toBe('/app/dashboard/7/9');
    api.logoutStatus = 200;
    signOut.click(); await settle(fixture);
    expect(api.logout).toHaveBeenCalledTimes(2);
    expect(router.url).toBe('/account/login');
  });
});
