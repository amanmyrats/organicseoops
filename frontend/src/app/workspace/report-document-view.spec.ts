import { TestBed } from '@angular/core/testing';
import { environment } from '../../environments/environment';
import { readReportDocument, ReportDocument, ReportDocumentView } from './report-document-view';

const widget = (overrides: Record<string, unknown> = {}) => ({
  kind: 'site_health', method: 'project-report-widgets-v1/site_health/x', as_of: '2026-11-02',
  evidence_label: 'crawl_stored_facts_deterministic_check_not_ranking_proof', source: { site_health_snapshot_id: 5 },
  data: { score: 81.5, band: 'good', stored_score: null, score_exact: true, pages_evaluated: 1234,
    areas: { technical: { state: 'ok', score: 90, band: 'good' } },
    issues: [{ issue_type: '<b>missing_title</b>', area: 'content', severity: 'high', affected_urls: 12, active_urls: 10 }],
    issues_total: 25, suppressions_applied: 0 },
  limitations: ['Score from facts one crawl stored.'], ...overrides });

const siteComparison = (score_change: unknown = 4) => ({ method: 'project-report-compare-v1/site_health/y', previous_as_of: '2026-10-01',
  previous_source: { site_health_snapshot_id: 3 }, evidence_label: 'crawl_stored_facts_two_crawl_compare_not_ranking_proof',
  data: { previous_score: 70, previous_band: 'fair', score_change, totals: { new: 2, fixed: 1 },
    issue_types: [{ issue_type: 'a', state: 'not_comparable', reason: 'method_changed', base_affected: null, target_affected: 3 }],
    issue_types_total: 1 }, limitations: ['Compared stored crawls only.'] });

const documentBody = (overrides: Record<string, unknown> = {}) => ({ id: 11, template: 'site_health_overview', title: '<i>Monthly</i> report',
  widget_count: 1, widget_kinds: ['site_health'], size_bytes: 900, created_at: '2026-11-03T08:00:00Z', branded: false,
  content_sha256: 'a'.repeat(64), state: 'frozen_document', widgets: [widget()], branding: null, ...overrides });

function render(doc: unknown, language: 'en' | 'tr' = 'en') {
  const parsed = readReportDocument(doc) as ReportDocument;
  expect(parsed).not.toBeNull();
  TestBed.configureTestingModule({});
  const fixture = TestBed.createComponent(ReportDocumentView);
  fixture.componentRef.setInput('document', parsed);
  fixture.componentRef.setInput('organizationId', 7);
  fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('language', language);
  fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement };
}

describe('ReportDocumentView', () => {
  it('shows a frozen widget with its date, evidence label, limits and bounded issue table, and renders stored text as data', () => {
    const { root } = render(documentBody());
    expect(root.querySelector('h2')?.textContent).toBe('<i>Monthly</i> report');
    expect(root.querySelector('h2 i, td b, td a, a[href]')).toBeNull();
    expect(root.textContent).toContain('Site health');
    expect(root.textContent).toContain('As of 2026-11-02');
    expect(root.textContent).toContain('Stored crawl facts checked by fixed rules; not proof of rankings');
    expect(root.textContent).toContain('81.5');
    expect(root.textContent).toContain('1,234');
    // A missing stored score is "not available", never 0.
    const stored = Array.from(root.querySelectorAll('dl div')).find((row) => row.querySelector('dt')?.textContent === 'Stored score');
    expect(stored?.querySelector('dd')?.textContent).toBe('not available');
    // The capped list says how many of the total it shows, and a code-shaped value is worded, not hidden.
    expect(root.querySelector('caption')?.textContent).toContain('showing 1 of 25');
    expect(root.querySelector('td')?.textContent).toBe('<b>missing_title</b>');
    expect(root.textContent).toContain('Score from facts one crawl stored.');
    expect(root.textContent).toContain('Frozen: these figures never change after creation.');
  });

  it('orders keys explicitly, keeps every stored column and labels base/target as previous/current, whatever order storage returns', () => {
    // The real `issue_types` row has these 12 keys; PostgreSQL returns JSON keys in its own (shuffled) order.
    const row = { target_affected: 3, persisting: 2, state: 'comparable', severity: 'high', not_reevaluated: 0, reason: null,
      new: 1, issue_type: 'missing_title', fixed: 0, exact: true, base_affected: 4, area: 'content' };
    expect(Object.keys(row)).toHaveLength(12);
    const { root } = render(documentBody({ widgets: [widget({ comparison: { ...siteComparison(), data: { score_change: 4, issue_types: [row], issue_types_total: 1 } } })] }));
    const headers = Array.from(root.querySelectorAll('.rdv-compare th')).map((cell) => cell.textContent);
    expect(headers).toHaveLength(12);
    expect(headers[0]).toBe('Issue type');
    expect(headers).toContain('Previous affected');
    expect(headers).toContain('Current affected');
    expect(headers.indexOf('Previous affected')).toBeLessThan(headers.indexOf('Current affected'));
    const cells = Array.from(root.querySelectorAll('.rdv-compare tbody td')).map((cell) => cell.textContent);
    expect(cells[0]).toBe('missing title');
    expect(cells[headers.indexOf('Previous affected')]).toBe('4');
    expect(cells[headers.indexOf('Current affected')]).toBe('3');
  });

  it('shows nested AI visibility groups with numerators and denominators, Search Console rows as stored text, and says what a bound leaves out', () => {
    const rate = { numerator: 3, denominator: 8, rate: 0.375 };
    const ai = widget({ kind: 'ai_visibility', evidence_label: 'human_reviewed_api_text_samples_not_consumer_visibility',
      data: { surface: 'api_text', has_more: false, groups_total: 12, groups: Array.from({ length: 12 }, (_, index) => ({
        requested_model: `model_${index}`, samples: 8, mention_rate: rate, citation_rate: { unavailable: 'no_citation_capable_samples' },
        statuses: { complete: 8 } })) } });
    const first = render(documentBody({ widget_kinds: ['ai_visibility'], widgets: [ai] })).root;
    expect(first.textContent).toContain('Groups · 1 · Mention rate · Numerator3');
    expect(first.textContent).toContain('Groups · 1 · Mention rate · Denominator8');
    expect(first.textContent).not.toContain('Groups · 11');
    expect(first.textContent).toContain('no citation capable samples');
    expect(first.textContent).not.toMatch(/\d+ items/);
    // Twelve groups, ten shown: the two left out are counted visibly, never silently dropped. Stored text is not reworded.
    expect(first.querySelector('.rdv-note')?.textContent).toContain('Some stored figures are not shown here: 2');
    expect(first.textContent).toContain('model_0');
    TestBed.resetTestingModule();
    const gsc = widget({ kind: 'search_console_summary', evidence_label: 'search_console_stored_provider_totals_top_rows_only',
      data: { clicks: 10, previous: null, change: null, top_queries: { source: 'api_sync', rows: [{ key: 'night_bus', clicks: 4, impressions: 90, position: 3.2 }] } } });
    const second = render(documentBody({ widget_kinds: ['search_console_summary'], widgets: [gsc] })).root;
    expect(second.querySelector('tbody td')?.textContent).toBe('night_bus');
    const previous = Array.from(second.querySelectorAll('dl div')).find((row) => row.querySelector('dt')?.textContent === 'Previous');
    expect(previous?.querySelector('dd')?.textContent).toBe('not available');
    expect(second.querySelector('.rdv-note')).toBeNull();
  });

  it('puts the branded colour band behind white text only for a branded document and never colours text with the accent', () => {
    const plain = render(documentBody()).root;
    expect(plain.querySelector('.rdv-head')?.classList.contains('rdv-branded')).toBe(false);
    TestBed.resetTestingModule();
    const branded = documentBody({ branded: true, branding: { method: 'organization-report-branding-v1', display_name: 'Acme',
      primary_color: '#112233', accent_color: '#445566', logo: null } });
    const root = render(branded).root;
    expect(root.querySelector('.rdv-head')?.classList.contains('rdv-branded')).toBe(true);
    expect((root.querySelector('.rdv-widget') as HTMLElement).style.color).toBe('');
  });

  it('shows the comparison beside its widget: previous date, unknown score change, not-comparable reason, backlink wording', () => {
    const sited = documentBody({ widgets: [widget({ comparison: siteComparison(null) })] });
    const { root } = render(sited);
    const compare = root.querySelector('.rdv-compare') as HTMLElement;
    expect(compare.textContent).toContain('Compared with 2026-10-01');
    expect(compare.textContent).toContain('Two stored crawls compared; not proof of rankings');
    expect(compare.textContent).toContain('The score change is not available because one of the two scores is unknown.');
    const change = Array.from(compare.querySelectorAll('dl div')).find((row) => row.querySelector('dt')?.textContent === 'Score change');
    expect(change?.querySelector('dd')?.textContent).toBe('not available');
    expect(compare.textContent).toContain('method changed');
    expect(compare.textContent).toContain('Compared stored crawls only.');
    TestBed.resetTestingModule();
    const backlinks = documentBody({ widget_kinds: ['backlink_sample'], widgets: [widget({ kind: 'backlink_sample',
      evidence_label: 'provider_index_sample_first20_not_complete_profile', data: { retained_rows: 20 },
      comparison: { method: 'm', previous_as_of: null, previous_source: { job_id: 1 },
        evidence_label: 'provider_index_sample_membership_compare_not_link_gain_or_loss',
        data: { referring_pages: { entered: 3, left: 1, unchanged: 16 } }, limitations: [] } })] });
    const second = render(backlinks).root.querySelector('.rdv-compare') as HTMLElement;
    expect(second.textContent).toContain('an earlier source of unknown date');
    expect(second.textContent).toContain('entered or left the stored sample');
    expect(second.textContent).toContain('not links gained or lost');
    expect(second.textContent).not.toMatch(/gained: |lost: /);
  });

  it('applies frozen branding only when valid, loads the logo from the document route, and rejects malformed documents', () => {
    const branded = documentBody({ branded: true, branding: { method: 'organization-report-branding-v1', display_name: 'Acme <Studio>',
      primary_color: '#112233', accent_color: '#445566', logo: { content_type: 'image/png', width: 120, height: 40, sha256: 'b'.repeat(64), size_bytes: 10 } } });
    const { root } = render(branded);
    expect(root.querySelector('.rdv-brand')?.textContent).toBe('Acme <Studio>');
    expect((root.querySelector('article') as HTMLElement).style.getPropertyValue('--rdv-primary')).toBe('#112233');
    const logo = root.querySelector('img') as HTMLImageElement;
    expect(logo.getAttribute('src')).toBe(`${environment.apiBase}/organizations/7/projects/9/report-documents/11/logo/`);
    expect(logo.getAttribute('alt')).toBe('Logo of Acme <Studio>');
    expect(readReportDocument(documentBody({ branded: true, branding: { method: 'm', display_name: 'x', primary_color: 'red', accent_color: '#445566', logo: null } }))).toBeNull();
    expect(readReportDocument(documentBody({ branded: true }))).toBeNull();
    expect(readReportDocument(documentBody({ widgets: [{ ...widget(), extra: 1 }] }))).toBeNull();
    expect(readReportDocument(documentBody({ widgets: [{ ...widget(), comparison: { method: 'm' } }] }))).toBeNull();
    expect(readReportDocument(documentBody({ widget_count: -1 }))).toBeNull();
    expect(readReportDocument(documentBody({ widgets: [widget({ data: [] })] }))).toBeNull();
    // No branded logo on an unbranded document.
    TestBed.resetTestingModule();
    expect(render(documentBody()).root.querySelector('img')).toBeNull();
  });

  it('uses a checked logo source instead of the project route when one is given, and never invents one', () => {
    const branded = documentBody({ branded: true, branding: { method: 'organization-report-branding-v1', display_name: 'Acme',
      primary_color: '#112233', accent_color: '#445566', logo: { content_type: 'image/png', width: 120, height: 40 } } });
    const parsed = readReportDocument(branded) as ReportDocument;
    TestBed.configureTestingModule({});
    const fixture = TestBed.createComponent(ReportDocumentView);
    fixture.componentRef.setInput('document', parsed);
    fixture.componentRef.setInput('logoSrc', '/api/reports/live/t/documents/11/logo/');
    fixture.detectChanges();
    const logo = (fixture.nativeElement as HTMLElement).querySelector('img') as HTMLImageElement;
    expect(logo.getAttribute('src')).toBe('/api/reports/live/t/documents/11/logo/');
    expect(logo.getAttribute('referrerpolicy')).toBe('no-referrer');
    // An empty source (a bearer page whose document has no logo route) shows no image at all.
    fixture.componentRef.setInput('logoSrc', '');
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('img')).toBeNull();
  });

  it('shows Turkish frame text, evidence labels and dates, and marks untranslated keys as English', () => {
    const { root } = render(documentBody({ widgets: [widget({ comparison: siteComparison() })] }), 'tr');
    expect(root.querySelector('article')?.getAttribute('lang')).toBe('tr');
    expect(root.textContent).toContain('Site sağlığı');
    expect(root.textContent).toContain('Tarih 02.11.2026');
    expect(root.textContent).toContain('Kayıtlı tarama verileri sabit kurallarla denetlendi; sıralama kanıtı değildir');
    expect(root.textContent).toContain('Karşılaştırılan tarih: 01.10.2026');
    expect(root.textContent).toContain('Dondurulmuş: bu rakamlar oluşturulduktan sonra değişmez.');
    expect(root.textContent).toContain('karşılaştırılamaz');
    // A code value with no Turkish entry stays English text and says so for screen readers.
    const english = Array.from(root.querySelectorAll('td[lang="en"]')).map((node) => node.textContent);
    expect(english).toContain('method changed');
    expect(root.querySelector('dd')?.textContent).toBe('81,5');
  });
});
