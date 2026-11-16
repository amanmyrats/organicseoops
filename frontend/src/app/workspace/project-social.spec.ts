import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectSocial } from './project-social';

const connection = { id: 3, state: 'active', revision: 2, page_id: '111', page_name: 'Example Page', page_tasks: ['ANALYZE', 'CREATE_CONTENT'],
  instagram_user_id: null, instagram_username: null, granted_scopes: ['pages_manage_posts'], candidates: [], can_schedule: true,
  can_read_insights: true, verified_at: '2026-10-22T10:00:00+00:00' };
function overview(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, enabled: true, oauth_configured: true, can_manage: true, can_approve: true, can_collect: true, connection,
    approved_posts: [{ id: 21, item_id: 4, revision: 2, title: 'Launch post', excerpt: 'Approved text', approved_at: '2026-10-21T10:00:00+00:00' }],
    schedules: [], next_before: null, insights: [], limits: { earliest_minutes: 15, latest_days: 30, max_insight_days: 30 }, ...overrides };
}

async function setup(body: Record<string, unknown> = overview(), consentUrl = 'https://www.facebook.com/v21.0/dialog/oauth?response_type=code&state=abc') {
  const api = { productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    metaOverview: vi.fn(async () => ({ status: 200, body })),
    startMetaConsent: vi.fn(async () => ({ status: 200, body: { authorization_url: consentUrl } as Record<string, unknown> })),
    scheduleMeta: vi.fn(async (_o: number, _p: number, _data: Record<string, unknown>) => ({ status: 202, body: {} as Record<string, unknown> })),
    reauthenticate: vi.fn(), selectMetaPage: vi.fn(), disconnectMeta: vi.fn(), metaScheduleAction: vi.fn(), collectMetaInsights: vi.fn() };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectSocial);
  fixture.detectChanges(); await vi.waitFor(() => expect(api.metaOverview).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('Meta Page scheduling', () => {
  it('only follows a genuine Facebook OAuth dialog', async () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as Location);
    const { component } = await setup(overview({ connection: null }), 'https://evil.example.com/v21.0/dialog/oauth?response_type=code&state=abc');
    await component.connect();
    expect(assign).not.toHaveBeenCalled();
    expect(component.error()).toBe('Consent could not be started. Refresh access and configuration.');
    vi.restoreAllMocks();
  });

  it('queues one approved post at an explicit time with a stable request key', async () => {
    const { api, component } = await setup();
    const form = document.createElement('form');
    form.innerHTML = '<input name="when" value="2026-11-01T10:30">';
    await component.schedule({ preventDefault() {}, target: form } as unknown as Event, overview().approved_posts[0] as never);
    const payload = api.scheduleMeta.mock.calls[0][2] as Record<string, unknown>;
    expect(payload).toEqual(expect.objectContaining({ connection_id: 3, connection_revision: 2, content_revision_id: 21,
      scheduled_for: new Date('2026-11-01T10:30').toISOString() }));
    expect(typeof payload['request_key']).toBe('string');
    form.innerHTML = '<input name="when" value="">';
    await component.schedule({ preventDefault() {}, target: form } as unknown as Event, overview().approved_posts[0] as never);
    expect(component.error()).toBe('Choose a valid time.');
  });

  it('rejects non-HTTPS permalinks in history', async () => {
    const { root } = await setup(overview({ schedules: [{ id: 1, page_name: 'Example Page', content_revision_id: 21, excerpt: 'x',
      state: 'scheduled', scheduled_for: '2026-11-01T10:30:00+00:00', timezone_name: 'Europe/Istanbul', error_category: '',
      provider_post_id: '1_2', provider_permalink: 'http://facebook.com/1', created_at: '2026-10-22T10:00:00+00:00', can_cancel: true, can_reconcile: false }] }));
    expect(root.textContent).toContain('Meta status is unavailable');
  });
});
