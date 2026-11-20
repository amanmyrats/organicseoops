import { Title } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { AccountApi, ApiResult } from '../account/account-api';
import { VisibilityDiscoverability } from './visibility-discoverability';
import { DiscoverabilityAiReadiness, readinessTurkish } from './discoverability-ai-readiness';
import { environment } from '../../environments/environment';

class DiscoverabilityApi {
  preference: ApiResult | Error = { status: 200, body: { language: 'en', current_ui_language: 'en', current_email_language: 'en' } };
  async productLanguage(): Promise<ApiResult> { if (this.preference instanceof Error) throw this.preference; return this.preference; }
  role: unknown = 'owner'; current = true; revision = 0; records = 0; requests: unknown[][] = []; pending: Promise<ApiResult> | null = null; foreign = false;
  projectOnboarding(org: number, project: number) { return Promise.resolve({ status: 200, body: { project: { id: project, organization_id: org, name: 'Synthetic project', role: this.role } } }); }
  robots: unknown = 'default'; llms: unknown = 'default'; health: ApiResult | Error | null = null; healthCalls: number[] = []; noDiagnostics = false;
  matrix(diagnostics = 3, crawl = 2, cell: unknown = { state: 'no_rule', effective: 'disallowed' }) { return { method: 'ai-robots-v1', diagnostics_id: diagnostics,
    crawl_run_id: crawl, crawl_completed_at: '2026-10-01T00:00:00Z', purposes_confirmed: false, tokens: [], rules: ['served English rule'],
    origins: [{ origin: 'https://example.invalid', robots_url: 'https://example.invalid/robots.txt', robots_status: 'available', paths: ['/', '/private?q=<b>'],
      agents: [{ agent: 'GPTBot', operator: 'openai', purpose: 'training', cells: [{ state: 'disallowed', effective: 'disallowed' }, { state: 'disallowed', effective: 'disallowed' }] },
        { agent: 'OAI-SearchBot', operator: 'openai', purpose: 'search', cells: [{ state: 'no_rule', effective: 'allowed' }, cell] },
        { agent: 'CCBot', operator: 'common_crawl', purpose: 'open_dataset', cells: [{ state: 'allowed', effective: 'allowed' }, { state: 'robots_unavailable', effective: null }] }],
      inconsistencies: [{ operator: 'openai', path: '/', allowed: ['OAI-SearchBot'], disallowed: ['GPTBot'] }] }] }; }
  llmsFacts(diagnostics = 3, crawl = 2) { return { method: 'llms-txt-v1', origin: 'https://example.invalid', url: 'https://example.invalid/llms.txt', state: 'not_llms_txt',
    reason: 'html', status_code: 200, final_url: 'https://example.invalid/llms.txt', bytes: 512, content_type: 'text/html', diagnostics_id: diagnostics, crawl_run_id: crawl,
    crawl_completed_at: '2026-10-01T00:00:00Z', convention: 'emerging_not_standard' }; }
  healthBody(project: number, crawl: number, notRun = ['ai_stale_last_modified_candidate', 'orphan_page_candidate'], rows = true) { return { project_id: project,
    method_version: 'site-health-v1', snapshot: { crawl_run_id: crawl }, coverage: { state: 'complete', checks_not_run: notRun },
    areas: { ai_readiness: { state: 'evaluated', score: 100, band: 'excellent' } }, issues: rows ? [
      { issue_type: 'ai_llms_txt_missing_candidate', area: 'ai_readiness', severity: 'notice', active_urls: 1, suppressed_urls: 0, type_suppressed: false,
        urls: ['https://example.invalid/llms.txt'], urls_truncated: false },
      { issue_type: 'ai_no_json_ld_candidate', area: 'ai_readiness', severity: 'notice', active_urls: 0, suppressed_urls: 2, type_suppressed: true,
        urls: ['https://example.invalid/a', 'https://example.invalid/b'], urls_truncated: true },
      { issue_type: 'title_missing_candidate', area: 'on_page', severity: 'error' }] : [] }; }
  projectSiteHealthDetail(_org: number, project: number, crawl: number) {
    this.healthCalls.push(crawl); if (this.health instanceof Error) return Promise.reject(this.health);
    return Promise.resolve(this.health ?? { status: 200, body: this.healthBody(project, crawl) });
  }
  page(project = 9, id: number | null = null): ApiResult { return { status: 200, body: {
    method: 'visibility-discoverability-v1', project_id: project, selected_diagnostics_id: id, has_more: false,
    ...(this.robots === 'omit' ? {} : { ai_robots: this.robots === 'default' ? this.matrix() : this.robots }),
    ...(this.llms === 'omit' ? {} : { llms_txt: this.llms === 'default' ? this.llmsFacts() : this.llms }),
    diagnostics: this.noDiagnostics ? [] : [{ id: 3, project_id: project, crawl_run_id: 2, observed_at: '2026-10-01T00:00:00Z', coverage: 'partial', source_current: this.current }],
    proposals: id === 3 ? [{ id: 4, project_id: this.foreign ? project + 100 : project, subject: 'https://example.invalid/service', detector: 'schema_invalid_syntax_candidate',
      evidence: { snapshot_id: 3, untrusted: '<script>literal</script>' }, source_current: this.current, proposal: 'Review verified facts; no citation guarantee.',
      detected_at: '2026-10-01T00:00:00Z', approval: 'requires_separate_exact_human_action_approval',
      review: this.revision ? { id: 5, revision: this.revision, priority: 'medium', reason: 'Human evidence rationale.' } : null }] : [],
    human_factual_concerns: [{ project_id: project, job_id: 8, review_id: 7, review_revision: 2, reviewed_at: '2026-10-01T01:00:00Z',
      collected_at: '2026-09-30T10:00:00Z', source_current: false, text: '<script>Unverified factual answer</script>', note: 'Check original records.', proposal: 'Human concern, not factual truth.' }],
    content_revisions: [{ project_id: project, item_id: 6, revision_id: 9, revision: 3, title: 'Human current draft', state: 'draft', brief_id: 11,
      reviewed_revision_id: null, created_at: '2026-10-01T01:00:00Z', proposal: 'Review exact sources and expertise; no verified live-page quality.' }],
  } }; }
  visibilityDiscoverability(_org: number, project: number, id: number | null) { return this.pending || Promise.resolve(this.page(project, id)); }
  recordTechnicalFindings(_org: number, project: number, _id: number) { this.records++; return Promise.resolve({ status: 201, body: { project_id: project } }); }
  reviewFinding(...data: unknown[]) { this.requests.push(data); this.revision++; return Promise.resolve({ status: 201, body: { project_id: data[1], approved_action: null } }); }
}

describe('Source-supported human discoverability consumer', () => {
  let api: DiscoverabilityApi;
  beforeEach(() => { api = new DiscoverabilityApi(); TestBed.configureTestingModule({ providers: [
    provideRouter([{ path: 'guidance/:organizationId/:projectId', component: VisibilityDiscoverability }]), { provide: AccountApi, useValue: api }] }); });
  async function screen(preference: ApiResult | Error = { status: 200, body: { language: 'en', current_ui_language: 'en', current_email_language: 'en' } }) {
    api.preference = preference;
    const harness = await RouterTestingHarness.create(); const component = await harness.navigateByUrl('/guidance/7/9', VisibilityDiscoverability);
    await harness.fixture.whenStable(); harness.detectChanges(); return { harness, component };
  }
  it('rejects malformed visibility roles before source reads and preserves scalar role permissions', async () => {
    const { component, harness } = await screen(); await component.load(3); const source = vi.spyOn(api, 'visibilityDiscoverability');
    for (const role of ['owner', 'admin', 'member', 'viewer']) {
      const reads = source.mock.calls.length; api.role = [role]; await component.load(3); harness.detectChanges();
      expect(component.canReview()).toBe(false); expect(component.evidence()).toBeNull(); expect(component.error()).not.toBe('');
      expect(source.mock.calls).toHaveLength(reads); expect(harness.routeNativeElement?.querySelector('form')).toBeNull();
      await component.materialize(); expect(api.records).toBe(0);
      api.role = role; await component.load(3); expect(component.error()).toBe(''); expect(component.evidence()?.proposals).toHaveLength(1);
      expect(component.canReview()).toBe(role === 'owner' || role === 'admin');
    }
    expect(api.requests).toEqual([]); source.mockRestore();
  });

  it.each(['en', 'tr'] as const)('separates bot purposes and unknown access, exact human/content sources and untrusted literal evidence in %s', async (language) => {
    const { harness, component } = await screen({ status: 200, body: { language, current_ui_language: 'en', current_email_language: 'en' } }); await component.load(3); harness.detectChanges();
    const text = harness.routeNativeElement!.textContent!;
    expect(TestBed.inject(Title).getTitle()).toBe(language === 'tr' ? 'Özel keşfedilebilirlik önerileri — OrganicSEOOps' : 'Private discoverability proposals — OrganicSEOOps');
    expect(text).toContain(language === 'tr' ? 'GPTBot: olası eğitim' : 'GPTBot: potential training'); expect(text).toContain(language === 'tr' ? 'robots kuralları geçerli olmayabilir' : 'robots rules may not apply');
    expect(text).toContain(language === 'tr' ? 'her aracın kendi robots.txt kuralları aşağıda gösterilir' : "each agent's own robots.txt rules from the chosen crawl are shown below"); expect(text).toContain(language === 'tr' ? 'Onaylanmış iş gerçeği kaydı yok' : 'No approved business-fact registry');
    expect(text).not.toContain('do not preserve agent-specific robots rules'); expect(text).not.toContain('access evidence unavailable');
    expect(text).toContain(language === 'tr' ? 'yalnızca OpenAI araçlarını kapsar' : 'covers OpenAI agents only');
    expect(text).toContain('<script>literal</script>'); expect(harness.routeNativeElement!.querySelector('script')).toBeNull();
    expect(harness.routeNativeElement!.querySelector('details pre')!.getAttribute('lang')).toBe('');
    expect(harness.routeNativeElement!.querySelector('a[href="/app/visibility-samples/7/9/8"]')).not.toBeNull();
    expect(text).toContain(language === 'tr' ? 'Bağlı brief 11' : 'Linked brief 11'); expect(api.records).toBe(0); expect(api.requests).toEqual([]);
    expect(harness.routeNativeElement!.querySelector('h1')!.textContent).toBe(language === 'tr' ? 'Kaynakla desteklenen keşfedilebilirlik önerileri' : 'Source-supported discoverability proposals');
    expect(harness.routeNativeElement!.querySelector('section')!.getAttribute('lang')).toBe(language);
    const source = harness.routeNativeElement!.querySelector<HTMLSelectElement>('#discoverability-source')!;
    expect(source.value).toBe('3'); expect(source.querySelector('option[value="3"]')!.getAttribute('lang')).toBe('en');
    expect(source.querySelector('option[value="3"]')!.textContent).toContain('Diagnostics 3');
    await vi.waitFor(() => expect(api.healthCalls).toEqual([2, 2]));
    const retained = component.evidence(), reads = vi.spyOn(api, 'visibilityDiscoverability'), table = harness.routeNativeElement!.querySelector('table');
    component.productLanguage.set(language === 'tr' ? 'en' : 'tr'); harness.detectChanges(); await harness.fixture.whenStable();
    expect(api.healthCalls).toEqual([2, 2]); expect(harness.routeNativeElement!.querySelector('table')).toBe(table);
    expect(TestBed.inject(Title).getTitle()).toBe(language === 'tr' ? 'Private discoverability proposals — OrganicSEOOps' : 'Özel keşfedilebilirlik önerileri — OrganicSEOOps');
    expect(component.evidence()).toBe(retained); expect(component.selectedId).toBe(3);
    expect(harness.routeNativeElement!.querySelector('#discoverability-source')).toBe(source); expect(source.value).toBe('3');
    expect(reads).not.toHaveBeenCalled(); expect(api.records).toBe(0); expect(api.requests).toEqual([]); reads.mockRestore();
    component.productLanguage.set(language); harness.detectChanges();
    harness.fixture.destroy(); TestBed.inject(Title).setTitle('Next route — OrganicSEOOps');
    component.productLanguage.set(language === 'tr' ? 'en' : 'tr'); TestBed.tick();
    expect(TestBed.inject(Title).getTitle()).toBe('Next route — OrganicSEOOps');
  });
  it.each(['en', 'tr'] as const)('explicitly records technical candidates and human priority, leaving exact action approval separate in %s', async (language) => {
    const { harness, component } = await screen({ status: 200, body: { language, current_ui_language: 'en', current_email_language: 'en' } }); await component.load(3); await component.materialize(); harness.detectChanges();
    expect(api.records).toBe(1);
    const form = harness.routeNativeElement!.querySelector<HTMLFormElement>('form')!;
    (form.elements.namedItem('reason') as HTMLTextAreaElement).value = 'Human evidence rationale.';
    (form.elements.namedItem('priority') as HTMLSelectElement).value = 'medium';
    expect(form.querySelector('label')!.textContent).toBe(language === 'tr' ? 'İnsan önceliği' : 'Human priority');
    expect(form.querySelector('option[value=medium]')!.textContent).toBe(language === 'tr' ? 'Orta' : 'Medium');
    const rationale = form.elements.namedItem('reason') as HTMLTextAreaElement;
    expect(rationale.required).toBe(true); expect(rationale.maxLength).toBe(240); expect(rationale.getAttribute('lang')).toBe('');
    const retained = component.evidence(), reads = vi.spyOn(api, 'visibilityDiscoverability');
    component.productLanguage.set(language === 'tr' ? 'en' : 'tr'); harness.detectChanges();
    expect(harness.routeNativeElement!.querySelector('form')).toBe(form); expect(form.elements.namedItem('reason')).toBe(rationale);
    expect(rationale.value).toBe('Human evidence rationale.'); expect((form.elements.namedItem('priority') as HTMLSelectElement).value).toBe('medium');
    expect((form.elements.namedItem('effort') as HTMLSelectElement).value).toBe('unknown'); expect((form.elements.namedItem('value') as HTMLSelectElement).value).toBe('unknown');
    expect(component.evidence()).toBe(retained); expect(reads).not.toHaveBeenCalled(); expect(api.records).toBe(1); expect(api.requests).toEqual([]); reads.mockRestore();
    component.productLanguage.set(language); harness.detectChanges();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(component.evidence()?.proposals[0].review?.revision).toBe(1)); harness.detectChanges();
    expect(api.requests[0]).toEqual([7, 9, 4, 0, 'medium', 'unknown', 'unknown', 'Human evidence rationale.']);
    expect(harness.routeNativeElement!.textContent).toContain(language === 'tr' ? 'Bu onaylanmış web sitesi değişikliği değildir' : 'This is not an approved website change');
    expect(harness.routeNativeElement!.querySelector('a[href="/app/actions/7/9"]')).not.toBeNull();
  });
  it('keeps viewer/stale scope read-only and clears foreign or late scope evidence', async () => {
    api.role = 'viewer'; const { harness, component } = await screen(); await component.load(3); harness.detectChanges();
    expect(harness.routeNativeElement!.querySelector('form')).toBeNull(); await component.materialize(); expect(api.records).toBe(0);
    api.role = 'owner'; api.current = false; await component.load(3); harness.detectChanges();
    expect(harness.routeNativeElement!.querySelector('form')).toBeNull();
    let resolve!: (value: ApiResult) => void; api.pending = new Promise((done) => resolve = done);
    const late = component.load(3); await Promise.resolve(); await Promise.resolve(); api.pending = null;
    await harness.navigateByUrl('/guidance/7/10', VisibilityDiscoverability); resolve(api.page(9, 3)); await late;
    await harness.fixture.whenStable(); expect(component.evidence()?.project_id).toBe(10);
    api.foreign = true; await component.load(3); expect(component.evidence()).toBeNull(); expect(component.error()).toContain('unavailable');
  });
  it('keeps invalid incompatible denied unavailable and production discoverability preferences English', async () => {
    const buildEnvironment = environment as { production: boolean }, production = buildEnvironment.production;
    try {
      for (const mode of ['invalid', 'incompatible', 'signed-out', 'unavailable'] as const) {
        TestBed.resetTestingModule(); api = new DiscoverabilityApi();
        TestBed.configureTestingModule({ providers: [provideRouter([{ path: 'guidance/:organizationId/:projectId', component: VisibilityDiscoverability }]), { provide: AccountApi, useValue: api }] });
        buildEnvironment.production = false;
        const preference: ApiResult | Error = mode === 'unavailable' ? new Error('private preference error') : mode === 'signed-out' ? { status: 401, body: {} }
          : { status: 200, body: { language: mode === 'invalid' ? ['tr'] : 'tr', current_ui_language: mode === 'incompatible' ? 'de' : 'en', current_email_language: 'en' } };
        const { harness, component } = await screen(preference);
        expect(TestBed.inject(Title).getTitle()).toBe('Private discoverability proposals — OrganicSEOOps');
        expect(component.uiLanguage()).toBe('en'); expect(harness.routeNativeElement!.querySelector('section')!.getAttribute('lang')).toBe('en');
        expect(harness.routeNativeElement!.querySelector('h1')!.textContent).toBe('Source-supported discoverability proposals');
        expect(harness.routeNativeElement!.textContent).not.toContain('incelenmemiş Türkçe'); expect(harness.routeNativeElement!.textContent).not.toContain('private preference error');
        api.foreign = true; await component.load(3); harness.detectChanges();
        expect(harness.routeNativeElement!.querySelector('[role=alert]')!.textContent).toBe('Discoverability source evidence unavailable or access revoked. Refresh current scope.');
        expect(component.evidence()).toBeNull(); expect(api.records).toBe(0); expect(api.requests).toEqual([]); harness.fixture.destroy();
      }
    } finally { buildEnvironment.production = production; }
  });

  it.each(['en', 'tr'] as const)('shows the stored AI robots matrix, llms.txt facts and the crawl’s readiness rows as text in %s', async (language) => {
    const words = vi.spyOn(DiscoverabilityAiReadiness.prototype, 't');
    const { harness } = await screen({ status: 200, body: { language, current_ui_language: 'en', current_email_language: 'en' } });
    const root = harness.routeNativeElement!, tr = language === 'tr';
    await vi.waitFor(() => { harness.detectChanges(); expect(root.querySelector('app-discoverability-ai-readiness .record-list strong')).not.toBeNull(); });
    const text = root.textContent!;
    const region = root.querySelector('app-discoverability-ai-readiness [role=region]')!;
    expect(region.getAttribute('tabindex')).toBe('0'); expect(region.getAttribute('aria-label')).toContain('https://example.invalid');
    expect(region.querySelector('caption')!.textContent).toContain(tr ? 'robots.txt okundu' : 'robots.txt read');
    expect(region.querySelectorAll('th[scope=col]')).toHaveLength(3); expect(region.querySelectorAll('th[scope=row]')).toHaveLength(3);
    expect(region.querySelector('thead th[lang=""]')!.textContent).toBe('/');
    expect([...region.querySelectorAll('td')].map((cell) => cell.textContent!.trim())).toEqual(tr
      ? ['Engelli', 'Engelli', 'Kendi kuralı yok → izinli', 'Kendi kuralı yok → engelli', 'İzinli', 'Bilinmiyor']
      : ['Blocked', 'Blocked', 'No own rule → allowed', 'No own rule → blocked', 'Allowed', 'Unknown']);
    expect(text).toContain(tr ? 'Model eğitimi (Doğrulanmayı bekliyor)' : 'Model training (Pending confirmation)');
    expect(text).toContain(tr ? 'Araç amaçları, her sağlayıcının belgelerine göre doğrulanmayı bekliyor' : 'Agent purposes are pending confirmation');
    expect(text).toContain(tr ? 'OpenAI araçları şu yolda farklı: /' : 'OpenAI agents differ on /'); expect(text).toContain('Common Crawl');
    expect(text).toContain(tr ? 'Listelenen en son tarama gösteriliyor' : 'The latest listed crawl is shown');
    expect(text).not.toContain('served English rule'); expect(text).toContain(tr ? 'eşitlikte Allow kazanır' : 'Allow wins a tie');
    expect(text).toContain(tr ? 'llms.txt (yeni ortaya çıkan kural, standart değil)' : 'llms.txt (emerging convention, not a standard)');
    expect(text).toContain(tr ? 'Bir HTML sayfası döndürdü.' : 'It returned an HTML page.');
    expect(root.querySelector('.air-facts dd')!.getAttribute('lang')).toBe('');
    expect(root.querySelector('a[href*="example.invalid"]')).toBeNull(); expect(root.querySelector('b')).toBeNull();
    const rows = [...root.querySelectorAll('app-discoverability-ai-readiness .record-list > li')];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(tr ? 'llms.txt dosyası yok' : 'No llms.txt file');
    expect(rows[0].textContent).toContain(tr ? 'site düzeyinde bir dosya' : 'A site-level file, not a page');
    expect(rows[1].textContent).toContain(tr ? 'tüm proje için bastırıldı' : 'Suppressed for the whole project');
    expect(rows[1].textContent).toContain(tr ? 'Yalnızca listelenen ilk URL’ler' : 'Only the first listed URLs');
    expect(text).toContain(tr ? 'Eski Last-Modified tarihi' : 'Old Last-Modified date'); expect(text).not.toContain('orphan_page_candidate');
    expect(root.querySelector('a[href="/app/site-health/7/9"]')).not.toBeNull();
    if (tr) {
      const missing = [...new Set(words.mock.calls.map(([key]) => key))].filter((key) => !Object.hasOwn(readinessTurkish, key));
      expect(missing).toEqual([]);
    }
    words.mockRestore();
  });

  it('never reads missing, mismatched or unscored evidence as allowed, present or clean', async () => {
    const words = vi.spyOn(DiscoverabilityAiReadiness.prototype, 't');
    const { harness, component } = await screen(); const root = harness.routeNativeElement!;
    const settle = async (expected: string) => { await vi.waitFor(() => { harness.detectChanges(); expect(root.textContent).toContain(expected); }); return root.textContent!; };
    api.robots = null; api.llms = null; await component.load(3);
    let text = await settle('Did not run in this crawl');
    expect(text).toContain('No robots.txt evidence is stored for this crawl'); expect(text).toContain('Not checked for this crawl'); expect(root.querySelector('table')).toBeNull();
    expect(text).not.toContain('The latest listed crawl is shown');
    for (const robots of ['omit', api.matrix(99, 2), api.matrix(3, 99), api.matrix(3, 2, { state: 'allowed', effective: null }),
      api.matrix(3, 2, { state: 'no_rule', effective: null }), { ...api.matrix(), method: 'ai-robots-v2' }]) {
      api.robots = robots; api.llms = robots === 'omit' ? 'omit' : api.llmsFacts(3, 99); await component.load(3);
      text = await settle('Unavailable: the stored robots.txt evidence could not be read');
      expect(text).toContain('Unavailable: the stored llms.txt facts could not be read'); expect(root.querySelector('table')).toBeNull();
    }
    api.robots = 'default'; api.llms = 'default';
    api.health = { status: 404, body: {} }; await component.load(3);
    text = await settle('No health score for this crawl yet. This is not a clean result.');
    expect(root.querySelector('a[href="/app/site-health/7/9"]')!.textContent).toContain('Open Site health');
    for (const health of [{ status: 500, body: {} }, { status: 200, body: api.healthBody(10, 2) }, { status: 200, body: api.healthBody(9, 5) },
      { status: 200, body: { ...api.healthBody(9, 2), method_version: 'site-health-v2' } }, new Error('network')]) {
      api.health = health; await component.load(3);
      await settle('AI-readiness issues are unavailable right now. This is not a clean result.');
    }
    api.health = { status: 200, body: api.healthBody(9, 2, ['ai_js_dependent_content_candidate', 'ai_heavy_raw_html_candidate', 'ai_no_json_ld_candidate',
      'ai_stale_last_modified_candidate', 'ai_llms_txt_missing_candidate'], false) }; await component.load(3);
    await settle('No AI-readiness check ran for this crawl. This is not a clean result.');
    api.health = { status: 200, body: api.healthBody(9, 2, [], false) }; await component.load(3);
    text = await settle('No AI-readiness issue among the checks that ran.'); expect(text).not.toContain('Did not run in this crawl');
    const missing = [...new Set(words.mock.calls.map(([key]) => key))].filter((key) => !Object.hasOwn(readinessTurkish, key));
    expect(missing).toEqual([]); words.mockRestore();
    const calls = api.healthCalls.length; api.noDiagnostics = true; api.robots = null; api.llms = null; await component.load(); harness.detectChanges();
    await harness.fixture.whenStable(); harness.detectChanges();
    expect(root.textContent).toContain('No completed stored diagnostics'); expect(root.querySelector('app-discoverability-ai-readiness')).toBeNull();
    expect(api.healthCalls).toHaveLength(calls);
  });

});
