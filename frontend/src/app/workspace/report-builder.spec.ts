import { TestBed } from '@angular/core/testing';
import { Title } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ReportBuilder } from './report-builder';

type Result = { status: number; body: Record<string, unknown> };

const summary = (id: number, overrides: Record<string, unknown> = {}) => ({ id, template: 'site_health_overview', title: `Report ${id}`,
  widget_count: 1, widget_kinds: ['site_health'], size_bytes: 800, content_sha256: 'a'.repeat(64), created_at: '2026-11-03T08:00:00Z',
  branded: false, state: 'frozen_document', ...overrides });
const detail = (id: number, overrides: Record<string, unknown> = {}) => ({ ...summary(id), branding: null, widgets: [{
  kind: 'site_health', method: 'm', as_of: '2026-11-02', evidence_label: 'crawl_stored_facts_deterministic_check_not_ranking_proof',
  source: { site_health_snapshot_id: 1 }, data: { score: 80 }, limitations: [] }], ...overrides });

function api(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    productLanguage: vi.fn(async () => ({ status: 200, body: { language: 'en', current_ui_language: 'en', current_email_language: 'en' } })),
    projectOnboarding: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project: { id: 9, organization_id: 7, role: 'viewer' } } })),
    projectReportDocuments: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, method: 'project-report-documents-v1',
      templates: [{ key: 'site_health_overview', widget_kinds: ['site_health'], max_widgets: 12 }, { key: 'custom', widget_kinds: null, max_widgets: 12 }],
      documents: [summary(12), summary(11, { title: '<b>Older</b>', branded: true })], has_more: false } })),
    projectReportDocument: vi.fn(async (_o: number, _p: number, id: number): Promise<Result> => ({ status: 200,
      body: { project_id: 9, method: 'project-report-documents-v1', document: detail(id) } })),
    organizationReportBranding: vi.fn(async (): Promise<Result> => ({ status: 200, body: { organization_id: 7, method: 'organization-report-branding-v1',
      branding: null, can_edit: false, rules: { display_name_max_length: 80, min_contrast_ratio: '4.5', logo_max_bytes: 262144, logo_max_side_px: 2048 } } })),
    projectReportLiveShares: vi.fn(async (): Promise<Result> => ({ status: 403, body: {} })),
    projectReportDeliveries: vi.fn(async (): Promise<Result> => ({ status: 200, body: { method: 'report-email-delivery-v1', enabled: false,
      can_send: false, deliveries: [], has_more: false, disclosure: 'An approved report email leaves your organization.' } })),
    projectReportSummaries: vi.fn(async (): Promise<Result> => ({ status: 200, body: { method: 'report-summary-v1',
      draft_method: 'report-summary-draft-v1', can_review: false, rules: ['A draft joins no email until an owner or admin approves its exact sentences.'],
      summaries: [], has_more: false, drafts: [], drafts_has_more: false } })),
    projectReportSchedules: vi.fn(async (): Promise<Result> => ({ status: 200, body: { method: 'report-schedule-v1', enabled: false,
      can_manage: false, rules: ['Nothing is emailed until an owner or admin previews and approves each recipient\'s message.'],
      limits: { max_enabled: 5, max_recipients: 10, cadences: ['weekly', 'monthly'] },
      schedules: [{ id: 3, template: 'site_health_overview', widget_kinds: ['site_health'], title: 'Weekly', language: 'en', cadence: 'weekly',
        recipient_count: 2, recipients: null, enabled: true, next_run_at: '2026-11-24T08:00:00+00:00', last_run_at: null, skipped_occurrences: 0,
        last_error_category: '', created_by: 'another_member', created_at: '2026-11-20T08:00:00+00:00' }],
      has_more: false, runs: [], runs_has_more: false, pending: [], pending_has_more: false,
      disclosure: 'An approved report email leaves your organization.' } })),
    projectResearch: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, models: [], accounts: [] } })),
    projectSiteHealth: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, snapshots: [
      { snapshot_id: 8, crawl_completed_at: '2026-11-08T10:00:00Z', score: 82 }] } })),
    projectSources: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, sources: [] } })),
    visibilityPrompts: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, prompt_sets: [] } })),
    backlinks: vi.fn(async (): Promise<Result> => ({ status: 200, body: { project_id: 9, jobs: [] } })),
    createProjectReportDocument: vi.fn(async (): Promise<Result> => ({ status: 201, body: { project_id: 9, document: summary(13, { title: 'Fresh' }) } })),
    ...overrides,
  };
}

async function render(mock: ReturnType<typeof api>, language: 'en' | 'tr' = 'en') {
  if (language === 'tr') {
    mock.productLanguage = vi.fn(async () => ({ status: 200, body: { language: 'tr', current_ui_language: 'tr', current_email_language: 'tr' } }));
  }
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: mock },
    provideRouter([{ path: 'app/report-builder/:organizationId/:projectId', component: ReportBuilder }])] });
  const harness = await RouterTestingHarness.create('/app/report-builder/7/9');
  await harness.fixture.whenStable(); harness.detectChanges();
  await harness.fixture.whenStable(); harness.detectChanges();
  return { harness, root: harness.routeNativeElement as HTMLElement };
}

describe('ReportBuilder', () => {
  it('lists the newest documents with frozen-source wording, opens one by id and shows it read-only', async () => {
    const mock = api();
    const { harness, root } = await render(mock);
    expect(mock.projectReportDocuments).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(TestBed.inject(Title).getTitle()).toBe('Report builder — OrganicSEOOps');
    expect(root.textContent).toContain('never recomputes live data');
    const rows = Array.from(root.querySelectorAll('.rb-docs li'));
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Report 12');
    expect(rows[0].textContent).toContain('2026-11-03');
    expect(rows[0].textContent).toContain('Site health overview');
    expect(rows[0].textContent).toContain('not branded');
    // Stored titles are text, never markup.
    expect(rows[1].querySelector('strong')?.textContent).toBe('<b>Older</b>');
    expect(root.querySelector('.rb-docs b')).toBeNull();
    expect(root.querySelector('app-report-document-view')).toBeNull();
    (rows[0].querySelector('button') as HTMLButtonElement).click();
    await harness.fixture.whenStable(); harness.detectChanges();
    expect(mock.projectReportDocument).toHaveBeenCalledExactlyOnceWith(7, 9, 12);
    expect(root.querySelector('app-report-document-view h2')?.textContent).toBe('Report 12');
    expect(root.querySelector('.rb-docs li.is-open')?.textContent).toContain('Report 12');
    expect(root.querySelector('.rb-docs li.is-open button')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('creates a document from the form, puts it first in the list and opens it by id', async () => {
    const mock = api();
    const { harness, root } = await render(mock);
    expect(root.querySelector('app-report-document-create')).not.toBeNull();
    expect(root.querySelector('app-report-branding h2')?.textContent).toBe('Report branding');
    expect(mock.projectReportLiveShares).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(root.querySelector('app-report-live-shares')?.textContent).toContain('managed by owners and admins');
    expect(mock.projectReportDeliveries).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(root.querySelector('app-report-email-deliveries h2')?.textContent).toBe('Report emails');
    expect(root.querySelector('app-report-email-deliveries')?.textContent).toContain('off on this platform until it is configured');
    expect(root.querySelector('app-report-email-deliveries form')).toBeNull();
    expect(mock.projectReportSummaries).toHaveBeenCalledExactlyOnceWith(7, 9);
    expect(root.querySelector('app-report-summaries h2')?.textContent).toBe('AI report summaries');
    expect(root.querySelector('app-report-summaries')?.textContent).toContain('requested, approved, rejected and withdrawn by owners and admins');
    // A viewer gets no draft form, so the model choices are never asked for.
    expect(root.querySelector('app-report-summaries form')).toBeNull();
    expect(mock.projectResearch).not.toHaveBeenCalled();
    // A viewer reads the schedules without addresses, a create form or pause buttons.
    expect(mock.projectReportSchedules).toHaveBeenCalledExactlyOnceWith(7, 9);
    const schedules = root.querySelector('app-report-schedules') as HTMLElement;
    expect(schedules.querySelector('h2')?.textContent).toBe('Report schedules');
    expect(schedules.textContent).toContain('2 recipients');
    expect(schedules.textContent).not.toContain('@');
    expect(schedules.querySelector('form')).toBeNull();
    expect(Array.from(schedules.querySelectorAll('button')).map((item) => item.textContent?.trim())).toEqual(['Refresh schedules']);
    const pick = async (id: string, value: string) => {
      const element = root.querySelector(`#${id}`) as HTMLSelectElement;
      element.value = value; element.dispatchEvent(new Event('change'));
      await harness.fixture.whenStable(); harness.detectChanges();
    };
    await pick('rbc-source-0', '8');
    const title = root.querySelector('#rbc-title-input') as HTMLInputElement;
    title.value = 'Fresh'; title.dispatchEvent(new Event('input'));
    harness.detectChanges();
    (root.querySelector('button[type="submit"]') as HTMLButtonElement).click();
    for (let i = 0; i < 4; i++) { await new Promise((resolve) => setTimeout(resolve)); await harness.fixture.whenStable(); harness.detectChanges(); }
    expect(mock.createProjectReportDocument).toHaveBeenCalledOnce();
    expect(mock.projectReportDocument).toHaveBeenCalledExactlyOnceWith(7, 9, 13);
    const rows = Array.from(root.querySelectorAll('.rb-docs li'));
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('Fresh');
    expect(rows[0].classList.contains('is-open')).toBe(true);
    expect(root.querySelector('app-report-document-view h2')?.textContent).toBe('Report 13');
  });

  it('shows an empty state without claiming there is nothing to report, and the 50-row bound', async () => {
    const empty = api({ projectReportDocuments: vi.fn(async () => ({ status: 200, body: { project_id: 9, method: 'project-report-documents-v1',
      templates: [], documents: [], has_more: false } })) });
    const first = await render(empty);
    expect(first.root.textContent).toContain('No report documents yet');
    expect(first.root.textContent).toContain('does not mean there is nothing to report');
    TestBed.resetTestingModule();
    const more = api({ projectReportDocuments: vi.fn(async () => ({ status: 200, body: { project_id: 9, method: 'project-report-documents-v1',
      templates: [], documents: [summary(3)], has_more: true } })) });
    expect((await render(more)).root.textContent).toContain('Only the newest 50 documents are listed.');
  });

  it.each([
    ['another project in the answer', { project_id: 10, method: 'project-report-documents-v1', templates: [], documents: [], has_more: false }],
    ['another method version', { project_id: 9, method: 'other', templates: [], documents: [], has_more: false }],
    ['a malformed row', { project_id: 9, method: 'project-report-documents-v1', templates: [], documents: [{ id: 'x' }], has_more: false }],
    ['a missing bound flag', { project_id: 9, method: 'project-report-documents-v1', templates: [], documents: [] }],
  ])('shows an error state and no documents for %s', async (_name, body) => {
    const { root } = await render(api({ projectReportDocuments: vi.fn(async () => ({ status: 200, body })) }));
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Report documents are unavailable right now.');
    expect(root.querySelector('.rb-docs')).toBeNull();
  });

  it('refuses a project the role check does not confirm and a document answer that is not the one chosen', async () => {
    const wrongProject = api({ projectOnboarding: vi.fn(async () => ({ status: 200, body: { project: { id: 99, organization_id: 7, role: 'owner' } } })) });
    const first = await render(wrongProject);
    expect(first.root.querySelector('[role="alert"]')).not.toBeNull();
    expect(wrongProject.projectReportDocuments).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    const swapped = api({ projectReportDocument: vi.fn(async () => ({ status: 200,
      body: { project_id: 9, method: 'project-report-documents-v1', document: detail(11) } })) });
    const second = await render(swapped);
    (second.root.querySelector('.rb-docs button') as HTMLButtonElement).click();
    await second.harness.fixture.whenStable(); second.harness.detectChanges();
    expect(second.root.querySelector('app-report-document-view')).toBeNull();
    expect(second.root.textContent).toContain('This document is unavailable right now.');
    TestBed.resetTestingModule();
    const gone = api({ projectReportDocument: vi.fn(async () => ({ status: 404, body: {} })) });
    const third = await render(gone);
    (third.root.querySelector('.rb-docs button') as HTMLButtonElement).click();
    await third.harness.fixture.whenStable(); third.harness.detectChanges();
    expect(third.root.querySelector('app-report-document-view')).toBeNull();
    expect(third.root.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('shows Turkish text and a Turkish date when the saved language is Turkish', async () => {
    const { root } = await render(api(), 'tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h1')?.textContent).toBe('Rapor oluşturucu');
    expect(root.querySelector('.rb-docs li')?.textContent).toContain('03.11.2026');
    expect(root.querySelector('.rb-docs li')?.textContent).toContain('Site sağlığı özeti');
    expect(root.querySelector('.rb-docs li')?.textContent).toContain('markasız');
    expect(TestBed.inject(Title).getTitle()).toBe('Rapor oluşturucu — OrganicSEOOps');
  });
});
