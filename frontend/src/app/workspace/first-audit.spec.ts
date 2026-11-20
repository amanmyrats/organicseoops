import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi, ApiResult } from '../account/account-api';
import { FirstAudit } from './first-audit';

const job = { id: 1, handler: 'crawl_site', status: 'cancelled', error_category: 'scope_revoked', estimated_units: 3,
  attempted_units: 0, cancel_requested: false, created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:01:00Z' };

async function screen(crawl: Record<string, unknown>[], performance: Record<string, unknown>[], language: 'en' | 'tr') {
  TestBed.resetTestingModule();
  const api = {
    productLanguage: vi.fn(async (): Promise<ApiResult> => ({ status: 200, body: { language, current_ui_language: 'en', current_email_language: 'en' } })),
    projectOnboarding: vi.fn(async (): Promise<ApiResult> => ({ status: 200, body: {
      project: { id: 9, organization_id: 7, name: 'Synthetic project', role: 'viewer' } } })),
    firstProjectAudit: vi.fn(async (): Promise<ApiResult> => ({ status: 200, body: {
      project_id: 9, scope: 'current_bounded_project_sources_not_a_complete_audit', crawl, performance,
      imports: [], candidates: [], candidate_state: 'available', candidates_truncated: false } })),
  };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(FirstAudit); fixture.detectChanges();
  await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false));
  await vi.waitFor(() => expect(fixture.componentInstance.uiLanguage()).toBe(language));
  fixture.detectChanges();
  return fixture;
}

describe('C06.2d2f crawl scope_revoked copy', () => {
  it.each(['en', 'tr'] as const)('explains only a scope-revoked crawl_site job in %s', async (language) => {
    const fixture = await screen([
      job,
      { ...job, id: 2, status: 'failed', error_category: 'crawl_deadline' },
      { ...job, id: 3, handler: 'audit_performance' },
    ], [{ ...job, id: 4, handler: 'audit_performance' }], language);
    const root: HTMLElement = fixture.nativeElement;
    expect(fixture.componentInstance.crawls().map((row) => row.id)).toEqual([1, 2, 3]);
    const notes = root.querySelectorAll('p.field-help');
    expect(notes).toHaveLength(1);
    expect(notes[0].textContent).toContain(language === 'tr'
      ? 'Proje kapsamı daraltıldığı veya kaldırıldığı ve sayfaları artık kapsamın içinde kalmadığı için bu tarama iptal edildi.'
      : 'This crawl was cancelled because the project scope was narrowed or removed');
    expect(notes[0].textContent).toContain(language === 'tr' ? 'yeni bir tarama başlatın' : 'Start a new crawl');
    const items = [...root.querySelectorAll('section[aria-labelledby="first-crawl-title"] .record-list > li')];
    expect(items).toHaveLength(3);
    expect(items[0].contains(notes[0])).toBe(true);
    expect([...items[0].querySelectorAll('span[lang="en"]')].map((span) => span.textContent)).toContain('scope_revoked');
    expect(items[1].textContent).toContain('crawl_deadline');
    expect(root.querySelector('section[aria-labelledby="first-performance-title"] p.field-help')).toBeNull();
    fixture.destroy();
  });
});
