import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { readBacklinkSources, readPromptSetSources, readSearchConsoleSources, readSiteHealthSources, ReportDocumentCreate, ReportTemplate } from './report-document-create';

type Result = { status: number; body: Record<string, unknown> };

const TEMPLATES: ReportTemplate[] = [{ key: 'site_health_overview', widget_kinds: ['site_health'], max_widgets: 12 },
  { key: 'custom', widget_kinds: null, max_widgets: 3 }];
const job = (id: number, scope: string, hostname: string, day: string, overrides: Record<string, unknown> = {}) => ({ id, status: 'succeeded', source_current: true,
  selection: { scope }, source: { target_source: { hostname } }, created_at: `${day}T09:00:00Z`, ...overrides });
const summary = (overrides: Record<string, unknown> = {}) => ({ id: 77, template: 'site_health_overview', title: 'Monthly', widget_count: 1,
  widget_kinds: ['site_health'], size_bytes: 900, content_sha256: 'a'.repeat(64), created_at: '2026-11-10T08:00:00Z', branded: false,
  state: 'frozen_document', ...overrides });

function api(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    projectSiteHealth: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, snapshots: [
      { snapshot_id: 8, crawl_completed_at: '2026-11-08T10:00:00Z', score: 82 }, { snapshot_id: 5, crawl_completed_at: '2026-11-01T10:00:00Z', score: 75 }] } })),
    projectSources: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, sources: [
      { id: 3, provider: 'google_search_console', property: 'sc-domain:example.com' }, { id: 4, provider: 'google_analytics_4', property: 'GA main' }] } })),
    visibilityPrompts: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, prompt_sets: [{ id: 21, label: 'Brand set', revision: 2 }] } })),
    backlinks: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, jobs: [
      job(40, 'project', 'example.com', '2026-11-09'), job(35, 'competitor', 'rival.example', '2026-11-05'), job(31, 'project', 'example.com', '2026-11-04', { status: 'failed', selection: null }),
      job(30, 'project', 'example.com', '2026-11-02'), job(29, 'project', 'old.example', '2026-10-30', { source_current: false })] } })),
    createProjectReportDocument: vi.fn(async (): Promise<Result> => ({ status: 201, body: { project_id: 9, document: summary() } })),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, templates = TEMPLATES, language: 'en' | 'tr' = 'en') {
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: mock }] });
  const fixture = TestBed.createComponent(ReportDocumentCreate);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language);
  fixture.componentRef.setInput('templates', templates);
  const created = vi.fn();
  fixture.componentInstance.created.subscribe(created);
  await settle(fixture);
  return { fixture, created, root: fixture.nativeElement as HTMLElement };
}

async function settle(fixture: ComponentFixture<ReportDocumentCreate>) {
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve));  // plain promises (the mocked API) are not tracked by whenStable
  await fixture.whenStable(); fixture.detectChanges();
}
const select = (root: HTMLElement, id: string) => root.querySelector(`#${id}`) as HTMLSelectElement;
async function choose(fixture: ComponentFixture<ReportDocumentCreate>, id: string, value: string) {
  const element = select(fixture.nativeElement, id);
  element.value = value; element.dispatchEvent(new Event('change'));
  await settle(fixture);
}
async function typeTitle(fixture: ComponentFixture<ReportDocumentCreate>, value: string) {
  const input = (fixture.nativeElement as HTMLElement).querySelector('#rbc-title-input') as HTMLInputElement;
  input.value = value; input.dispatchEvent(new Event('input'));
  await settle(fixture);
}
async function submit(fixture: ComponentFixture<ReportDocumentCreate>) {
  ((fixture.nativeElement as HTMLElement).querySelector('button[type="submit"]') as HTMLButtonElement).click();
  await settle(fixture);
}
const optionTexts = (element: HTMLSelectElement) => Array.from(element.options).map((option) => option.textContent?.trim());

describe('ReportDocumentCreate', () => {
  it('offers the stored site health snapshots, earlier ones for compare-to, and creates with the exact command', async () => {
    const mock = api();
    const { fixture, created, root } = await render(mock);
    expect(mock.projectSiteHealth).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(root.querySelector('h2')?.textContent).toBe('Create a report document');
    expect(root.textContent).toContain('sends nothing and shares nothing');
    expect(root.querySelector('.rbc-fixed')?.textContent).toContain('Site health');
    expect(optionTexts(select(root, 'rbc-source-0'))).toEqual(['Choose a source', '#8 · 2026-11-08 · 82', '#5 · 2026-11-01 · 75']);
    expect(root.querySelector('#rbc-compare-0')).toBeNull();
    await choose(fixture, 'rbc-source-0', '8');
    expect(optionTexts(select(root, 'rbc-compare-0'))).toEqual(['No comparison', '#5 · 2026-11-01 · 75']);
    await choose(fixture, 'rbc-compare-0', '5');
    await typeTitle(fixture, '  Monthly  ');
    await submit(fixture);
    expect(mock.createProjectReportDocument).toHaveBeenCalledExactlyOnceWith(7, 9, {
      request_key: expect.stringMatching(/^rb[0-9a-f-]{36}$/), template: 'site_health_overview', title: 'Monthly',
      sources: [{ kind: 'site_health', source_id: 8, compare_source_id: 5 }] });
    expect(created).toHaveBeenCalledExactlyOnceWith(summary());
    expect(root.querySelector('[role="status"].alert-success')?.textContent).toContain('created; it is first in the list');
    expect((root.querySelector('#rbc-title-input') as HTMLInputElement).value).toBe('');
  });

  it('builds a custom report from several kinds; backlink compare-to offers only earlier snapshots of the same target', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    await choose(fixture, 'rbc-template', 'custom');
    const kinds = Array.from(select(root, 'rbc-kind-0').options);
    expect(kinds.map((option) => option.textContent?.trim())).toEqual(['Site health', 'Search Console summary', 'Rank overview', 'AI visibility', 'Backlink sample']);
    expect(kinds.every((option) => !option.disabled)).toBe(true);
    await choose(fixture, 'rbc-kind-0', 'backlink_sample');
    // Failed and not-current snapshots are never offered.
    expect(optionTexts(select(root, 'rbc-source-0'))).toEqual(['Choose a source', '#40 · example.com · 2026-11-09', '#35 · rival.example · 2026-11-05', '#30 · example.com · 2026-11-02']);
    await choose(fixture, 'rbc-source-0', '40');
    expect(optionTexts(select(root, 'rbc-compare-0'))).toEqual(['No comparison', '#30 · example.com · 2026-11-02']);
    await choose(fixture, 'rbc-compare-0', '30');
    await choose(fixture, 'rbc-source-0', '35');  // another source clears the compare-to
    expect(optionTexts(select(root, 'rbc-compare-0'))).toEqual(['No comparison']);
    await choose(fixture, 'rbc-source-0', '40');
    (Array.from(root.querySelectorAll('.rbc-widgets > button')).find((button) => button.textContent?.includes('Add widget')) as HTMLButtonElement).click();
    await settle(fixture);
    await choose(fixture, 'rbc-kind-1', 'rank_overview');
    expect(optionTexts(select(root, 'rbc-source-1'))).toEqual(['Choose a source', 'This project (all tracked keywords)']);
    await choose(fixture, 'rbc-source-1', '9');
    expect(root.querySelector('#rbc-compare-1')).toBeNull();
    await choose(fixture, 'rbc-kind-1', 'search_console_summary');
    expect(optionTexts(select(root, 'rbc-source-1'))).toEqual(['Choose a source', 'sc-domain:example.com']);
    await choose(fixture, 'rbc-source-1', '3');
    await typeTitle(fixture, 'Quarterly');
    await submit(fixture);
    expect(mock.createProjectReportDocument).toHaveBeenCalledExactlyOnceWith(7, 9, {
      request_key: expect.any(String), template: 'custom', title: 'Quarterly',
      sources: [{ kind: 'backlink_sample', source_id: 40 }, { kind: 'search_console_summary', source_id: 3 }] });
  });

  it('keeps one request key for the same input, so a repeat after an uncertain answer replays, and a new key for changed input', async () => {
    const keys: string[] = [];
    const answers: Result[] = [{ status: 409, body: {} }, { status: 200, body: { project_id: 9, document: summary() } }];
    const mock = api({ createProjectReportDocument: vi.fn(async (_o: number, _p: number, command: Record<string, unknown>) => {
      keys.push(command['request_key'] as string); return answers.shift() ?? { status: 201, body: { project_id: 9, document: summary({ title: 'Other' }) } };
    }) });
    const { fixture, created, root } = await render(mock);
    await choose(fixture, 'rbc-source-0', '8');
    await typeTitle(fixture, 'Monthly');
    await submit(fixture);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('The server refused this combination');
    expect(created).not.toHaveBeenCalled();
    await submit(fixture);
    expect(keys[1]).toBe(keys[0]);
    expect(root.querySelector('.alert-success')?.textContent).toContain('already created this document');
    expect(created).toHaveBeenCalledOnce();
    await choose(fixture, 'rbc-source-0', '8');
    await typeTitle(fixture, 'Other');
    await submit(fixture);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('refuses an empty title, an unchosen source and a control character before any request', async () => {
    const mock = api();
    const { fixture, root } = await render(mock);
    await submit(fixture);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Enter a title of 1 to 120 characters');
    await typeTitle(fixture, 'Monthly');
    await submit(fixture);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Choose a stored source for every widget.');
    await choose(fixture, 'rbc-source-0', '8');
    await typeTitle(fixture, 'Bad\u0007title');
    await submit(fixture);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Enter a title of 1 to 120 characters');
    expect(mock.createProjectReportDocument).not.toHaveBeenCalled();
  });

  it('shows a kind with no stored source, or a list that could not be read, as unavailable', async () => {
    const mock = api({
      visibilityPrompts: vi.fn(async () => ({ status: 200, body: { project_id: 9, prompt_sets: [] } })),
      backlinks: vi.fn(async () => ({ status: 200, body: { project_id: 10, jobs: [] } })),
      projectSources: vi.fn(async () => { throw new Error('down'); }),
    });
    const { fixture, root } = await render(mock);
    await choose(fixture, 'rbc-template', 'custom');
    const options = Array.from(select(root, 'rbc-kind-0').options).map((option) => [option.value, option.textContent?.trim(), option.disabled]);
    expect(options).toEqual([
      ['site_health', 'Site health', false],
      ['search_console_summary', 'Search Console summary — could not be loaded', true],
      ['rank_overview', 'Rank overview', false],
      ['ai_visibility', 'AI visibility — no stored source', true],
      ['backlink_sample', 'Backlink sample — could not be loaded', true],
    ]);
    // The default kind is the first ready one, and an unavailable kind cannot be picked even by a forced change.
    expect(fixture.componentInstance.rows()[0].kind).toBe('site_health');
    await choose(fixture, 'rbc-kind-0', 'ai_visibility');
    await choose(fixture, 'rbc-kind-0', 'backlink_sample');
    expect(fixture.componentInstance.rows()[0].kind).toBe('site_health');
    await choose(fixture, 'rbc-kind-0', 'rank_overview');
    expect(fixture.componentInstance.rows()[0].kind).toBe('rank_overview');
  });

  it('does not claim a kind has no stored source while the lists are still loading', async () => {
    let release: (value: Result) => void = () => undefined;
    const mock = api({ projectSiteHealth: vi.fn(() => new Promise<Result>((resolve) => { release = resolve; })) });
    const { fixture, root } = await render(mock);
    expect(root.querySelector('.is-loading')?.textContent).toContain('Loading stored sources.');
    expect(root.textContent).not.toContain('No stored source');
    expect(root.querySelector('form')).toBeNull();
    release({ status: 200, body: { project_id: 9, snapshots: [] } });
    await settle(fixture);
    expect(root.querySelector('.is-loading')).toBeNull();
    expect(root.textContent).toContain('No stored source of this kind exists yet');
  });

  it('never offers a compare-to snapshot that is dated after the chosen one, even with a smaller id', async () => {
    const mock = api({ projectSiteHealth: vi.fn(async () => ({ status: 200, body: { project_id: 9, snapshots: [
      { snapshot_id: 8, crawl_completed_at: '2026-11-08T10:00:00Z', score: 82 },
      { snapshot_id: 6, crawl_completed_at: '2026-11-09T10:00:00Z', score: 70 },
      { snapshot_id: 5, crawl_completed_at: '2026-11-01T10:00:00Z', score: 75 }] } })) });
    const { fixture, root } = await render(mock);
    await choose(fixture, 'rbc-source-0', '8');
    expect(optionTexts(select(root, 'rbc-compare-0'))).toEqual(['No comparison', '#5 · 2026-11-01 · 75']);
  });

  it('shows the fixed template as unavailable, and refuses to create, while no snapshot is stored', async () => {
    const mock = api({ projectSiteHealth: vi.fn(async () => ({ status: 200, body: { project_id: 9, snapshots: [] } })) });
    const { fixture, root } = await render(mock);
    expect(root.querySelector('.rbc-row')?.textContent).toContain('No stored source of this kind exists yet, so this widget is unavailable.');
    expect(root.querySelector('#rbc-source-0')).toBeNull();
    await typeTitle(fixture, 'Monthly');
    await submit(fixture);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Choose a stored source for every widget.');
    expect(mock.createProjectReportDocument).not.toHaveBeenCalled();
  });

  it.each([
    [404, 'A chosen source is unavailable in this project or has no stored data yet'],
    [409, 'The server refused this combination.'],
    [429, 'Too many report requests.'],
    [403, 'You cannot create report documents in this project.'],
    [401, 'You cannot create report documents in this project.'],
    [500, 'The report document could not be confirmed.'],
  ])('shows a plain message for a %s answer and creates nothing', async (status, text) => {
    const mock = api({ createProjectReportDocument: vi.fn(async () => ({ status, body: {} })) });
    const { fixture, created, root } = await render(mock);
    await choose(fixture, 'rbc-source-0', '8');
    await typeTitle(fixture, 'Monthly');
    await submit(fixture);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(text);
    expect(created).not.toHaveBeenCalled();
    expect((root.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ['another project', { project_id: 10, document: summary() }],
    ['another title', { project_id: 9, document: summary({ title: 'Different' }) }],
    ['another widget count', { project_id: 9, document: summary({ widget_count: 2 }) }],
    ['a malformed document', { project_id: 9, document: { id: 'x' } }],
  ])('treats a success answer with %s as unconfirmed', async (_name, body) => {
    const mock = api({ createProjectReportDocument: vi.fn(async () => ({ status: 201, body })) });
    const { fixture, created, root } = await render(mock);
    await choose(fixture, 'rbc-source-0', '8');
    await typeTitle(fixture, 'Monthly');
    await submit(fixture);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('could not be confirmed');
    expect(created).not.toHaveBeenCalled();
  });

  it('reads each source list strictly: another project, a bad row or a missing list is rejected', () => {
    expect(readSiteHealthSources({ project_id: 9, snapshots: [{ snapshot_id: 1, crawl_completed_at: null, score: null }] }, 9))
      .toEqual([{ id: 1, group: '', day: '', label: '#1 · ' }]);
    expect(readSiteHealthSources({ project_id: 8, snapshots: [] }, 9)).toBeNull();
    expect(readSiteHealthSources({ project_id: 9, snapshots: [{ snapshot_id: 0, crawl_completed_at: null, score: null }] }, 9)).toBeNull();
    expect(readSiteHealthSources({ project_id: 9 }, 9)).toBeNull();
    expect(readSearchConsoleSources({ project_id: 9, sources: [{ id: 2, provider: 'google_search_console', property: 'p' }, { id: 3, provider: 'x', property: 'q' }] }, 9))
      .toEqual([{ id: 2, group: '', day: '', label: 'p' }]);
    expect(readSearchConsoleSources({ project_id: 9, sources: [{ id: 2, provider: 'google_search_console' }] }, 9)).toBeNull();
    expect(readPromptSetSources({ project_id: 9, prompt_sets: [{ id: 1, label: 'L', revision: 1.5 }] }, 9)).toBeNull();
    expect(readBacklinkSources({ project_id: 9, jobs: [{ id: 1, status: 'succeeded', source_current: true, selection: null, source: null, created_at: 'x' }] }, 9)).toBeNull();
    expect(readBacklinkSources({ project_id: 9, jobs: [{ id: 1, status: 'failed', source_current: 'yes' }] }, 9)).toBeNull();
  });

  it('shows Turkish text when the saved language is Turkish', async () => {
    const { root } = await render(api(), TEMPLATES, 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toBe('Rapor belgesi oluştur');
    expect(root.querySelector('label[for="rbc-template"]')?.textContent).toBe('Şablon');
    expect(select(root, 'rbc-template').options[0].textContent?.trim()).toBe('Site sağlığı özeti');
    expect(select(root, 'rbc-source-0').options[0].textContent?.trim()).toBe('Bir kaynak seçin');
    expect(root.querySelector('button[type="submit"]')?.textContent).toBe('Rapor belgesi oluştur');
  });

  it('says so when no template is available', async () => {
    const { root } = await render(api(), []);
    expect(root.textContent).toContain('No report templates are available right now.');
    expect(root.querySelector('form')).toBeNull();
  });
});
