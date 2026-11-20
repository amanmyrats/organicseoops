import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { domainOrigin, GSC_IMPORT_MESSAGES, GSC_IMPORT_STATES, GscBulkImport, gscImportTurkish } from './gsc-bulk-import';

type Row = { site_url: string; permission_level: string; kind: 'url_prefix' | 'domain'; origin: string | null;
  domain: string | null; state: string };

function prefix(host: string, state = 'importable', permission = 'siteOwner'): Row {
  return { site_url: `https://${host}/`, permission_level: permission, kind: 'url_prefix', origin: `https://${host}`, domain: null, state };
}

function listing(properties: Row[], extra: Record<string, unknown> = {}) {
  const counts = Object.fromEntries(GSC_IMPORT_STATES.map(state => [state, properties.filter(row => row.state === state).length]));
  return { status: 200, body: { method: 'gsc-bulk-import-candidates-v1', project_id: 9, grant_id: 12, as_of: '2026-11-17T08:30:00+00:00',
    listing_evidence: 'sites_list_only_rechecked_on_import', live_verified: false, properties, counts, duplicates_merged: 1,
    rules: ['English-only server rule'], ...extra } };
}

const rows: Row[] = [
  prefix('a.example'),
  { site_url: 'sc-domain:shop.example', permission_level: 'siteOwner', kind: 'domain', origin: null, domain: 'shop.example', state: 'domain_property' },
  prefix('b.example', 'already_configured'),
  prefix('c.example', 'not_site_owner', 'siteFullUser'),
  { site_url: 'https://d.example/blog/', permission_level: 'siteOwner', kind: 'url_prefix', origin: null, domain: null, state: 'path_prefix_or_invalid' },
];

function created(items: { site_url: string; origin: string; kind: string }[]) {
  return { status: 201, body: { method: 'gsc-bulk-import-v1', project_id: 9, grant_id: 12, live_verified: false,
    imported: items.map((item, index) => ({ project_id: 40 + index, name: new URL(item.origin).host, canonical_origin: item.origin,
      site_url: item.site_url, property_kind: item.kind, permission_level: 'siteOwner', observed_at: '2026-11-17T08:31:00+00:00' })),
    rules: ['English-only server rule'] } };
}

function refusal(status: number, code?: string) {
  return { status, body: { errors: [{ message: 'Server English text', ...(code ? { code } : {}) }] } };
}

function setup(language: 'en' | 'tr' = 'en') {
  const api = { googleImportCandidates: vi.fn(async () => listing(rows) as { status: number; body: Record<string, unknown> }),
    importGoogleProperties: vi.fn(async (..._args: unknown[]) => ({ status: 500, body: {} }) as { status: number; body: Record<string, unknown> }) };
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }, provideRouter([])] });
  const fixture = TestBed.createComponent(GscBulkImport), component = fixture.componentInstance;
  fixture.componentRef.setInput('organizationId', 7); fixture.componentRef.setInput('projectId', 9);
  fixture.componentRef.setInput('grantId', 12); fixture.componentRef.setInput('language', language);
  const seen = new Set<string>(), translate = component.t.bind(component);
  component.t = (text: string) => { seen.add(text); return translate(text); };
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const render = async () => { await fixture.whenStable(); fixture.detectChanges(); };
  const button = (label: string) => [...element.querySelectorAll('button')].find(item => item.textContent?.includes(label))!;
  const boxes = () => [...element.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  return { api, fixture, component, element, render, button, boxes, seen };
}

describe('Search Console bulk import (C06.1c)', () => {
  it.each(['en', 'tr'] as const)('lists only on request, separates importable from refused properties and imports the exact selection (%s)', async (language) => {
    const { api, component, element, render, button, boxes } = setup(language);
    const tr = language === 'tr';
    expect(api.googleImportCandidates).not.toHaveBeenCalled();
    expect(element.querySelector('section')?.getAttribute('lang')).toBe(language);
    expect(element.textContent).toContain(tr ? 'etkin özelliklerin sahiplik kontrolleri yine dosya doğrulamasını kullanır'
      : 'Owner in Search Console when imported; ownership checks for active features still use the file challenge');
    button(tr ? 'Search Console mülklerini listele' : 'List Search Console properties').click(); await render();
    expect(api.googleImportCandidates).toHaveBeenCalledWith(7, 9, 12);
    expect(boxes()).toHaveLength(2);
    expect(element.textContent).toContain(tr ? 'İçe aktarılmaya hazır: 1' : 'Ready to import: 1');
    expect(element.textContent).not.toContain('English-only server rule');
    const refused = element.querySelector('details')!;
    expect(refused.textContent).toContain(tr ? 'İçe aktarılamayan mülkler (3)' : 'Properties that cannot be imported (3)');
    expect(refused.textContent).toContain(tr ? 'sahipliği değil, tam veya kısıtlı erişimi var' : 'full or restricted access, not ownership');
    expect(refused.querySelectorAll('input')).toHaveLength(0);

    boxes()[0].click(); boxes()[1].click(); await render();
    const origin = element.querySelector<HTMLInputElement>('input[type="url"]')!;
    expect(origin.value).toBe('https://shop.example');
    expect(element.querySelector(`label[for="${origin.id}"]`)).not.toBeNull();
    origin.value = 'https://www.other.example'; origin.dispatchEvent(new Event('input')); await render();
    expect(element.querySelector('.field-error')?.textContent).toContain(tr ? 'alt alan adlarından biri olmalıdır' : 'the domain or one of its subdomains');
    expect(origin.getAttribute('aria-invalid')).toBe('true');
    await component.submit(new Event('submit'));
    expect(api.importGoogleProperties).not.toHaveBeenCalled();

    origin.value = 'https://www.shop.example/'; origin.dispatchEvent(new Event('input')); await render();
    expect(element.querySelector('.field-error')).toBeNull();
    api.importGoogleProperties.mockResolvedValue(created([{ site_url: 'https://a.example/', origin: 'https://a.example', kind: 'url_prefix' },
      { site_url: 'sc-domain:shop.example', origin: 'https://www.shop.example', kind: 'domain' }]));
    element.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await render();
    expect(api.importGoogleProperties).toHaveBeenCalledTimes(1);
    expect(api.importGoogleProperties).toHaveBeenCalledWith(7, 9, 12,
      [{ site_url: 'https://a.example/' }, { site_url: 'sc-domain:shop.example', origin: 'https://www.shop.example' }]);
    const success = element.querySelector('.alert-success')!;
    expect(success.textContent).toContain(tr ? 'Oluşturulan projeler: 2' : 'Projects created: 2');
    expect([...success.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual(['/app/dashboard/7/40', '/app/dashboard/7/41']);
    expect(success.textContent).toContain('https://www.shop.example');
    expect(success.textContent).toContain('2026-11-17 08:31 UTC');
    expect(success.textContent).toContain(tr ? 'Search Console bağlantısı başlatılmadı' : 'no crawl, audit, job or Search Console connection was started');
    expect(boxes()).toHaveLength(0);
  });

  it('caps the selection at 20', async () => {
    const many = Array.from({ length: 22 }, (_, index) => prefix(`site${index}.example`));
    const { api, component, render, button, boxes } = setup();
    api.googleImportCandidates.mockResolvedValue(listing(many));
    button('List Search Console properties').click(); await render();
    for (const box of boxes()) { if (!box.disabled) box.click(); }
    await render();
    expect(component.selectedCount()).toBe(20);
    expect(boxes().filter(box => box.disabled)).toHaveLength(2);
    component.toggle(component.selectable()[21], true);
    expect(component.selectedCount()).toBe(20);
  });

  it('blocks two selected rows with the same origin', async () => {
    const twin = setup();
    twin.api.googleImportCandidates.mockResolvedValue(listing([prefix('shop.example'),
      { site_url: 'sc-domain:shop.example', permission_level: 'siteOwner', kind: 'domain', origin: null, domain: 'shop.example', state: 'domain_property' }]));
    twin.button('List Search Console properties').click(); await twin.render();
    twin.boxes()[0].click(); twin.boxes()[1].click(); await twin.render();
    expect(twin.element.querySelector('.field-error')?.textContent).toContain('Each imported project needs a different origin.');
    await twin.component.submit(new Event('submit'));
    expect(twin.api.importGoogleProperties).not.toHaveBeenCalled();
  });

  it('validates a domain property origin on the client', () => {
    expect(domainOrigin('https://shop.example', 'shop.example')).toEqual({ origin: 'https://shop.example' });
    expect(domainOrigin(' http://blog.shop.example:8080/ ', 'shop.example')).toEqual({ origin: 'http://blog.shop.example:8080' });
    for (const bad of ['ftp://shop.example', 'https://shop.example/blog', 'https://shop.example/?', 'https://u:p@shop.example', 'shop.example', '']) {
      expect(domainOrigin(bad, 'shop.example')).toEqual({ error: 'Enter an http or https origin with no path, for example https://www.example.com.' });
    }
    expect(domainOrigin('https://notshop.example', 'shop.example')).toEqual({ error: 'The origin must be the domain or one of its subdomains.' });
  });

  it.each([
    [403, undefined, 'Only the person who connected this Google account', false],
    [409, 'reconnect_required', 'needs fresh consent', true],
    [409, 'grant_not_active', 'needs fresh consent', true],
    [429, undefined, 'listing is temporarily limited', false],
    [503, 'provider_unavailable', 'Search Console is unavailable right now. Nothing was changed', false],
  ] as const)('explains a listing refusal %i %s without server text', async (status, code, message, reload) => {
    const { api, component, element, render, button } = setup();
    const changed = vi.fn(); component.grantChanged.subscribe(changed);
    api.googleImportCandidates.mockResolvedValue(refusal(status, code));
    button('List Search Console properties').click(); await render();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(element.textContent).not.toContain('Server English text');
    expect(changed).toHaveBeenCalledTimes(reload ? 1 : 0);
    expect(component.listing()).toBeNull();
  });

  it('rejects a malformed listing, keeps refusals all-or-nothing and reports an unknown import outcome', async () => {
    const { api, component, element, render, button, boxes } = setup();
    api.googleImportCandidates.mockResolvedValueOnce(listing(rows, { project_id: 10 }));
    button('List Search Console properties').click(); await render();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('could not be read');
    expect(component.listing()).toBeNull();

    button('List Search Console properties').click(); await render();
    boxes()[0].click(); await render();
    api.importGoogleProperties.mockResolvedValue(refusal(409, 'project_limit'));
    await component.submit(new Event('submit')); await render();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('reached its project limit');
    expect(component.stale()).toBe(true);
    expect(component.selectedCount()).toBe(1);
    expect(element.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    await component.submit(new Event('submit'));
    expect(api.importGoogleProperties).toHaveBeenCalledTimes(1);

    button('Refresh the property list').click(); await render();
    expect(component.stale()).toBe(false);
    boxes()[0].click(); await render();
    api.importGoogleProperties.mockResolvedValue(refusal(409, 'some_new_capacity_code'));
    await component.submit(new Event('submit')); await render();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('cannot create more projects right now');

    button('Refresh the property list').click(); await render();
    boxes()[0].click(); await render();
    let resolve!: (value: { status: number; body: Record<string, unknown> }) => void;
    api.importGoogleProperties.mockImplementation(() => new Promise(done => { resolve = done; }));
    const pending = component.submit(new Event('submit')); await render();
    expect(element.querySelector('.is-loading')?.textContent).toContain('Checking each chosen property with Search Console again');
    await component.submit(new Event('submit'));
    expect(api.importGoogleProperties).toHaveBeenCalledTimes(3);
    resolve({ status: 201, body: { method: 'gsc-bulk-import-v1', project_id: 9, grant_id: 12, live_verified: false, imported: [] } });
    await pending; await render();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('The import outcome is unknown');
    expect(component.imported()).toBeNull();
  });

  it('has Turkish text for every rendered and mapped message', async () => {
    const { api, component, render, button, boxes, seen } = setup('tr');
    button('Search Console mülklerini listele').click(); await render();
    boxes()[1].click(); await render();
    component.setOrigin(component.selectable()[1], 'nope'); await render();
    api.importGoogleProperties.mockResolvedValue(created([{ site_url: 'https://a.example/', origin: 'https://a.example', kind: 'url_prefix' }]));
    component.setOrigin(component.selectable()[1], 'https://shop.example'); boxes()[1].click(); boxes()[0].click(); await render();
    await component.submit(new Event('submit')); await render();
    for (const message of GSC_IMPORT_MESSAGES) seen.add(message);
    expect([...seen].filter(value => !Object.hasOwn(gscImportTurkish, value))).toEqual([]);
  });
});
