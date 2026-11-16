import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectSiteApi, slugify } from './project-site-api';

const connector = { id: 3, name: 'Airport blog', site_url: 'https://airport.example.com', api_host: 'backend.example.net',
  languages: ['en', 'de', 'ru', 'tr'], default_author: 'Airport team', revision: 2, verified_at: '2026-10-23T10:00:00+00:00',
  assigned_at: '2026-10-23T10:00:00+00:00', status: 'ready' };
const approved = { id: 21, item_id: 4, revision: 3, title: 'Antalya in October', kind: 'blog', meta_description: 'Plan October.',
  approved_at: '2026-10-22T10:00:00+00:00' };
const publication = { id: 11, connector_id: 3, connector_name: 'Airport blog', site_url: 'https://airport.example.com',
  content_revision_id: 21, item_id: 4, title: 'Antalya in October', source_language: 'en', canonical_slug: 'antalya-in-october',
  state: 'succeeded', error_category: '', remote_errors: [], provider_post_id: 42, admin_link: 'https://airport.example.com/admin/blog-posts/42',
  translation_readiness: {}, document_sha256: 'a'.repeat(64), created_at: '2026-10-23T10:00:00+00:00',
  sent_at: '2026-10-23T10:00:01+00:00', completed_at: '2026-10-23T10:00:02+00:00', can_reconcile: false };
const pack = { language: 'en', slugs: { en: 'antalya-in-october', de: 'antalya-im-oktober', ru: 'antalya-v-oktyabre', tr: 'ekim-ayinda-antalya' },
  short_description: 'Plan October.', seo_title: 'Antalya in October', author: 'Airport team' };
const prepared = { connector_id: 3, revision_id: 21, document_sha256: 'b'.repeat(64), package: pack,
  document: { translations: [{ language: 'en', slug: 'antalya-in-october', title: '<b>Antalya</b> in October' }, { language: 'de', slug: 'antalya-im-oktober' }],
    sections: [{ order: 10, section_type: 'text', translations: [{ heading: 'Weather', body: '<p>Warm</p>' }] },
      { order: 20, section_type: 'faq', translations: [{ heading: 'FAQ' }], faqs: [{ translations: [{ question: 'Swim?' }] }] }] },
  checks: [{ code: 'faq_present', ok: true, value: 1 }, { code: 'word_count', ok: false, value: 120 }] };
function overview(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, enabled: true, can_approve: true, connectors: [connector], approved_revisions: [approved],
    publications: [publication], next_before: null, ...overrides };
}

async function setup(body: Record<string, unknown> = overview()) {
  const api = { productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    siteApiOverview: vi.fn(async () => ({ status: 200, body })),
    siteApiPreview: vi.fn(async () => ({ status: 200, body: { project_id: 9, preview: prepared } as Record<string, unknown> })),
    siteApiValidate: vi.fn(async () => ({ status: 200, body: { validation: { ...prepared, valid: false,
      errors: ['translations[1].slug: Slug exists.'], translation_readiness: {} } } as Record<string, unknown> })),
    publishSiteApi: vi.fn(async () => ({ status: 202, body: { publication: { ...publication, state: 'queued' } } as Record<string, unknown> })),
    reconcileSiteApi: vi.fn() };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectSiteApi);
  fixture.detectChanges(); await vi.waitFor(() => expect(api.siteApiOverview).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('Website API publishing', () => {
  it('suggests Latin slugs from native titles', () => {
    expect(slugify('Ekim ayında Antalya: hava durumu')).toBe('ekim-ayinda-antalya-hava-durumu');
    expect(slugify('Antalya im Oktober: Strände & Spaß')).toBe('antalya-im-oktober-strande-spass');
  });

  it('shows assigned websites, history links and an empty state without assignment', async () => {
    const { root } = await setup();
    expect(root.textContent).toContain('Airport blog');
    expect(root.querySelector('a[href="https://airport.example.com/admin/blog-posts/42"]')?.getAttribute('rel')).toContain('noopener');
    TestBed.resetTestingModule();
    const empty = await setup(overview({ connectors: [], publications: [] }));
    expect(empty.root.textContent).toContain('No website connector assigned');
    expect(empty.root.textContent).not.toContain('Prepare for the website');
  });

  it('prepares, previews literally, shows site rejections and queues the previewed document', async () => {
    const { api, component, fixture, root } = await setup();
    component.select(approved); fixture.detectChanges();
    const form = root.querySelector('form') as HTMLFormElement;
    expect((form.querySelector('#site-api-slug-en') as HTMLInputElement).value).toBe('antalya-in-october');
    for (const [code, slug] of Object.entries(pack.slugs)) (form.querySelector(`#site-api-slug-${code}`) as HTMLInputElement).value = slug;
    await component.showPreview({ preventDefault() {}, target: form } as unknown as Event); fixture.detectChanges();
    expect(api.siteApiPreview).toHaveBeenCalledWith(7, 9, expect.objectContaining({ connector_id: 3, content_revision_id: 21,
      package: expect.objectContaining({ language: 'en', slugs: pack.slugs }) }));
    expect(root.textContent).toContain('<b>Antalya</b> in October');
    expect(root.querySelector('b')).toBeNull();
    expect(root.textContent).toContain('Has at least 300 words');
    await component.validate(); fixture.detectChanges();
    expect(root.textContent).toContain('translations[1].slug: Slug exists.');
    await component.publish();
    expect(api.publishSiteApi).toHaveBeenCalledWith(7, 9, expect.objectContaining({ connector_revision: 2, package: pack,
      request_key: expect.any(String) }));
  });

  it('treats a malformed overview as unavailable', async () => {
    const { root } = await setup(overview({ publications: [{ ...publication, admin_link: 'javascript:alert(1)' }] }));
    expect(root.textContent).toContain('Website publishing status is unavailable');
  });
});
