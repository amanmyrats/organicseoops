import { Title } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { environment } from '../../environments/environment';
import { AIText } from './ai-text';

describe('Exact project AI catalog tier and account source', () => {
  it.each(['en', 'tr'] as const)('rejects enum arrays and preserves scalar unknown disabled and free consent controls without launching a job in %s', async (language) => {
    const api = {
      productLanguage: vi.fn(async () => ({ status: 200, body: { language, current_ui_language: 'en', current_email_language: 'en' } })),
      projects: vi.fn(async () => ({ status: 200, body: { projects: [{ id: 9, organization_id: 7, name: 'Synthetic project', role: 'member' }] } })),
      projectAITextCatalog: vi.fn(),
      projectAIRouting: vi.fn(async () => ({ status: 200, body: { policy: null, effective: null } })),
      aiTextHistory: vi.fn(async () => ({ status: 200, body: { jobs: [], has_more: false } })),
      createAIText: vi.fn(),
    };
    TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ organizationId: '7', projectId: '9' })) } }] });
    const screen = async (tier: unknown, source: unknown) => {
      api.projectAITextCatalog.mockResolvedValue({ status: 200, body: {
        models: [{ id: 3, provider_id: 5, name: 'Synthetic model', identifier: 'fixture', max_output_tokens: 200,
          access_tier: tier, price_known: true, privacy_policy_url: 'https://policy.example.invalid' }],
        accounts: [{ id: 4, provider_id: 5, label: 'Synthetic account', source }], cost_status: 'unknown',
      } });
      const fixture = TestBed.createComponent(AIText); fixture.detectChanges();
      await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false)); fixture.detectChanges();
      expect(TestBed.inject(Title).getTitle()).toBe(language === 'tr' ? 'Yapay zekâ metin işi — OrganicSEOOps' : 'AI text job — OrganicSEOOps');
      return fixture;
    };
    for (const [tier, source] of [
      [['unknown'], 'organization'], [['standard'], 'organization'], [['free'], 'organization'],
      ['standard', ['platform']], ['standard', ['organization']],
    ]) {
      const fixture = await screen(tier, source);
      expect(fixture.componentInstance.models()).toEqual([]); expect(fixture.componentInstance.accounts()).toEqual([]);
      expect(fixture.nativeElement.querySelector('form')).toBeNull();
      expect(fixture.nativeElement.textContent).toContain(language === 'tr' ? 'yapay zekâ kataloğu kullanılamıyor' : 'AI catalog is unavailable'); fixture.destroy();
    }
    for (const [tier, source] of [['unknown', 'platform'], ['standard', 'organization'], ['free', 'organization']]) {
      const fixture = await screen(tier, source);
      const model = fixture.nativeElement.querySelector('#ai-model') as HTMLSelectElement;
      expect(model.querySelector<HTMLOptionElement>('option[value="3"]')!.disabled).toBe(tier === 'unknown');
      expect(model.getAttribute('aria-describedby')).toBe('ai-model-help');
      expect(fixture.nativeElement.querySelector('#ai-model-help').textContent).toContain(language === 'tr' ? 'Önerilen: Bu kısa yanıtlar için claude-haiku-5-5' : 'Recommended: claude-haiku-5-5');
      model.value = '3'; model.dispatchEvent(new Event('change')); fixture.detectChanges();
      const consent = fixture.nativeElement.querySelector('#ai-free-consent') as HTMLInputElement | null;
      expect(consent?.required ?? false).toBe(tier === 'free');
      expect(fixture.nativeElement.querySelector('section').getAttribute('lang')).toBe(language);
      expect(model.querySelector('option[value="3"]')!.getAttribute('lang')).toBe('');
      if (consent) {
        expect(consent.checked).toBe(false);
        expect(fixture.nativeElement.querySelector('label[for="ai-free-consent"]').textContent).toContain(language === 'tr' ? 'açıkça onay veriyorum' : 'explicitly opt in');
        expect(fixture.nativeElement.querySelector('a[target="_blank"]').href).toBe('https://policy.example.invalid/');
        const form = consent.closest('form')!;
        form.querySelector<HTMLSelectElement>('#ai-account')!.value = '4';
        form.querySelector<HTMLTextAreaElement>('#ai-prompt')!.value = 'Synthetic notes';
        form.querySelector<HTMLInputElement>('#ai-max-cost')!.value = '0.010000';
        expect(form.checkValidity()).toBe(false);
        form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
        await fixture.whenStable(); expect(api.createAIText).not.toHaveBeenCalled();
        consent.checked = true; expect(form.checkValidity()).toBe(true);
      }
      expect(fixture.nativeElement.querySelector('#ai-account').textContent).toContain(source);
      const component = fixture.componentInstance, reads = api.projectAITextCatalog.mock.calls.length;
      const prompt = fixture.nativeElement.querySelector('#ai-prompt') as HTMLTextAreaElement;
      prompt.value = 'Synthetic private notes';
      component.productLanguage.set(language === 'tr' ? 'en' : 'tr'); fixture.detectChanges();
      expect(TestBed.inject(Title).getTitle()).toBe(language === 'tr' ? 'AI text job — OrganicSEOOps' : 'Yapay zekâ metin işi — OrganicSEOOps');
      expect(fixture.nativeElement.querySelector('#ai-model')).toBe(model);
      expect(model.value).toBe('3'); expect(prompt.value).toBe('Synthetic private notes');
      expect(consent?.checked ?? false).toBe(tier === 'free');
      expect(api.projectAITextCatalog).toHaveBeenCalledTimes(reads); expect(api.createAIText).not.toHaveBeenCalled();
      fixture.destroy();
      TestBed.inject(Title).setTitle('Next route — OrganicSEOOps');
      component.productLanguage.set(language); TestBed.tick();
      expect(TestBed.inject(Title).getTitle()).toBe('Next route — OrganicSEOOps');
    }
    expect(api.createAIText).not.toHaveBeenCalled();
  });
  it('C22.1n checks the exact explicit-model AI text input and stays quiet on the default route and outside the validator', async () => {
    const estimateCalls: Record<string, unknown>[] = [];
    const policy = { id: 2, project_id: 9, model_id: 3, account_id: 4, fallback_model_ids: [], max_output_tokens: 100,
      max_cost_usd: '1.00', timeout_seconds: 30, revision: 1 };
    const api = {
      productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
      projects: vi.fn(async () => ({ status: 200, body: { projects: [{ id: 9, organization_id: 7, name: 'Synthetic project', role: 'member' }] } })),
      projectAITextCatalog: vi.fn(async () => ({ status: 200, body: {
        models: [{ id: 3, provider_id: 5, name: 'Synthetic model', identifier: 'fixture', max_output_tokens: 200,
          access_tier: 'standard', price_known: true, privacy_policy_url: '' }],
        accounts: [{ id: 4, provider_id: 5, label: 'Synthetic account', source: 'organization' }], cost_status: 'unknown' } })),
      projectAIRouting: vi.fn(async () => ({ status: 200, body: { policy, effective: policy } })),
      aiTextHistory: vi.fn(async () => ({ status: 200, body: { jobs: [], has_more: false } })),
      createAIText: vi.fn(async () => ({ status: 202, body: { job: { id: 11, project_id: 9, status: 'queued', error_category: '', text: '',
        attempted_units: 0, cancel_requested: false, updated_at: '2026-11-23T10:00:00+00:00', estimated_max_cost_usd: '0.01',
        routing_source: 'explicit', fallback_index: 0, usage: null } } })),
      projectUsageEstimate: vi.fn(async (_org: number, project: number, request: Record<string, unknown>) => {
        estimateCalls.push(structuredClone(request));
        return { status: 200, body: { project_id: project, estimate: { method: 'usage-forecast-v1', as_of: '2026-11-23T10:00:00+00:00',
          handler: request['handler'], provider: 'ai', units: 1, fits: true, blocked_by: [], commercial: { available: false, reason: 'trial_unavailable' },
          internal_month: { starts_on: '2026-11-01', ends_at: '2026-12-01T00:00:00+00:00', scopes: [{ scope: 'internal_project', unit_limit: 10,
            used_units: 2, remaining_units: 8, active_jobs: 0, active_job_limit: 5, fits_units: true, fits_active_jobs: true }] }, rules: [] } } };
      }),
    };
    TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ organizationId: '7', projectId: '9' })) } }] });
    const fixture = TestBed.createComponent(AIText); fixture.detectChanges();
    await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false)); fixture.detectChanges();
    const component = fixture.componentInstance, native = fixture.nativeElement as HTMLElement;
    const form = native.querySelector('form') as HTMLFormElement, model = form.querySelector('#ai-model') as HTMLSelectElement;
    const field = <T extends HTMLElement>(id: string) => form.querySelector(id) as T;
    async function edit(node: HTMLElement) {
      node.dispatchEvent(new Event('change', { bubbles: true })); fixture.detectChanges();
      await new Promise((resolve) => setTimeout(resolve)); fixture.detectChanges();
    }
    model.value = 'default'; await edit(model);
    field<HTMLTextAreaElement>('#ai-prompt').value = 'Synthetic notes'; field<HTMLInputElement>('#ai-max-cost').value = '0.5';
    await edit(field('#ai-prompt'));
    expect(form.checkValidity()).toBe(true); expect(component.textEstimateInput()).toBeNull(); // the default route: the server picks the model
    model.value = '3'; await edit(model); field<HTMLSelectElement>('#ai-account').value = '4'; await edit(field('#ai-account'));
    const input = { model_id: 3, account_id: 4, prompt: 'Synthetic notes', max_output_tokens: 100, max_cost_usd: '0.5', allow_free: false };
    expect(component.textEstimateInput()).toEqual(input);
    await vi.waitFor(() => expect(estimateCalls).toHaveLength(1));
    expect(estimateCalls[0]).toEqual({ handler: 'ai_text', input });
    await vi.waitFor(() => { fixture.detectChanges(); expect(native.querySelector('#ai-text-usage-check')?.textContent).toContain('This run would reserve 1 usage unit and fits'); });
    expect(native.querySelector('button[aria-describedby=ai-text-usage-check]')?.textContent).toContain('Reserve one unit and request text');
    for (const cost of ['0', '0.000000', '100.000001', '999']) { // the HTML pattern accepts these; the validator wants 0 < USD ≤ 100
      field<HTMLInputElement>('#ai-max-cost').value = cost; await edit(field('#ai-max-cost'));
      expect(component.textEstimateInput(), cost).toBeNull();
    }
    field<HTMLInputElement>('#ai-max-cost').value = '0.5'; await edit(field('#ai-max-cost'));
    expect(component.textEstimateInput()).toEqual(input);
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true })); await fixture.whenStable(); fixture.detectChanges();
    expect(api.createAIText).toHaveBeenCalledOnce();
    const [, , sent] = api.createAIText.mock.calls[0] as unknown as [number, number, Record<string, unknown>];
    const { idempotency_key, ...body } = sent; expect(typeof idempotency_key).toBe('string'); expect(body).toEqual(input);
    expect(component.textEstimateInput()).toBeNull(); // the launch resets the form and the draft
    fixture.destroy();
  });
  it('keeps invalid or unavailable personal AI-text preference and fresh production rendering English', async () => {
    const api = {
      productLanguage: vi.fn(),
      projects: vi.fn(async () => ({ status: 200, body: { projects: [] } })),
      projectAITextCatalog: vi.fn(async () => ({ status: 503, body: {} })),
      projectAIRouting: vi.fn(async () => ({ status: 200, body: { policy: null, effective: null } })),
      aiTextHistory: vi.fn(async () => ({ status: 200, body: { jobs: [], has_more: false } })),
    };
    TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ organizationId: '7', projectId: '9' })) } }] });
    const buildEnvironment = environment as { production: boolean }, production = buildEnvironment.production;
    try {
      for (const body of [{}, { language: ['tr'], current_ui_language: 'en', current_email_language: 'en' },
        { language: 'tr', current_ui_language: 'de', current_email_language: 'tr' },
        { language: 'en', current_ui_language: 'en', current_email_language: 'tr' }]) {
        api.productLanguage.mockResolvedValue({ status: 200, body });
        const fixture = TestBed.createComponent(AIText); fixture.detectChanges();
        await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false)); await fixture.whenStable(); fixture.detectChanges();
        expect(TestBed.inject(Title).getTitle()).toBe('AI text job — OrganicSEOOps');
        expect(fixture.componentInstance.productLanguage()).toBe('en');
        expect(fixture.nativeElement.querySelector('section').getAttribute('lang')).toBe('en'); fixture.destroy();
      }
      for (const failure of ['status', 'transport']) {
        if (failure === 'status') api.productLanguage.mockResolvedValue({ status: 503, body: { language: 'tr', current_ui_language: 'en', current_email_language: 'en' } });
        else api.productLanguage.mockRejectedValue(new Error('private transport detail'));
        const fixture = TestBed.createComponent(AIText); fixture.detectChanges();
        await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false)); await fixture.whenStable(); fixture.detectChanges();
        expect(TestBed.inject(Title).getTitle()).toBe('AI text job — OrganicSEOOps');
        expect(fixture.componentInstance.productLanguage()).toBe('en');
        expect(fixture.nativeElement.textContent).not.toContain('private transport detail'); fixture.destroy();
      }
      buildEnvironment.production = true;
      api.productLanguage.mockResolvedValue({ status: 200, body: { language: 'tr', current_ui_language: 'en', current_email_language: 'en' } });
      const fixture = TestBed.createComponent(AIText); fixture.detectChanges();
        await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false)); await fixture.whenStable(); fixture.detectChanges();
      expect(TestBed.inject(Title).getTitle()).not.toBe('AI text job — OrganicSEOOps');
      expect(fixture.componentInstance.productLanguage()).toBe('tr');
      expect(fixture.nativeElement.querySelector('section').getAttribute('lang')).toBe('tr');
      expect(fixture.nativeElement.querySelector('h1').textContent).not.toBe('Select a model for this project');
      expect(fixture.nativeElement.textContent).toContain(fixture.componentInstance.t('Project or AI catalog is unavailable.'));
      expect(fixture.nativeElement.textContent).not.toContain('incelenmemiş'); fixture.destroy();
    } finally { buildEnvironment.production = production; }
  });
});
