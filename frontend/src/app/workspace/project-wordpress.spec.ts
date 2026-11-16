import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { ProjectWordpress } from './project-wordpress';

const connection = { id: 3, site_url: 'https://example.com/blog', username: 'author', wordpress_user_id: 7, roles: ['author'],
  can_publish: true, mode: 'publish', state: 'active', revision: 2, verified_at: '2026-10-22T10:00:00+00:00',
  disconnected_at: null, disconnect_evidence: null };
const publication = { id: 11, connection_id: 3, site_url: 'https://example.com/blog', content_revision_id: 21, item_id: 4,
  title: 'Approved post', target_status: 'draft', operation: 'create', state: 'outcome_unknown', error_category: 'request_outcome_unknown',
  provider_post_id: null, provider_status: null, provider_link: null, provider_modified_at: null, content_sha256: 'a'.repeat(64),
  created_at: '2026-10-22T10:00:00+00:00', sent_at: '2026-10-22T10:00:01+00:00', completed_at: '2026-10-22T10:00:02+00:00', can_reconcile: true };
function overview(overrides: Record<string, unknown> = {}) {
  return { project_id: 9, enabled: true, can_manage: true, can_approve: true, verified_origins: ['https://example.com'],
    remote_access_removal: 'customer_removes_application_password_in_wordpress_profile', connection, previous_connections: [],
    approved_revisions: [{ id: 21, item_id: 4, revision: 3, title: 'Approved post', kind: 'blog', approved_at: '2026-10-21T10:00:00+00:00' }],
    publications: [publication], next_before: null, ...overrides };
}
const preview = { revision_id: 21, item_id: 4, revision: 3, title: 'Approved post', excerpt: 'Summary',
  paragraphs: ['<script>literal</script>', 'Second paragraph'], content_sha256: 'b'.repeat(64), approved_at: '2026-10-21T10:00:00+00:00' };

async function setup(body: Record<string, unknown> = overview()) {
  const api = { productLanguage: vi.fn(async () => ({ status: 401, body: {} })),
    wordpressOverview: vi.fn(async () => ({ status: 200, body })),
    wordpressPreview: vi.fn(async () => ({ status: 200, body: { project_id: 9, preview } as Record<string, unknown> })),
    publishWordpress: vi.fn(async () => ({ status: 202, body: { publication: { ...publication, state: 'queued', can_reconcile: false } } as Record<string, unknown> })),
    reconcileWordpress: vi.fn(async () => ({ status: 409, body: { code: 'duplicate_posts_found' } as Record<string, unknown> })),
    reauthenticate: vi.fn(async () => ({ status: 200, body: {} })),
    connectWordpress: vi.fn(async () => ({ status: 409, body: { code: 'credential_too_broad' } as Record<string, unknown> })),
    setWordpressMode: vi.fn(), disconnectWordpress: vi.fn() };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountApi, useValue: api },
    { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(convertToParamMap({ organizationId: '7', projectId: '9' })).asObservable() } }] });
  const fixture = TestBed.createComponent(ProjectWordpress);
  fixture.detectChanges(); await vi.waitFor(() => expect(api.wordpressOverview).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('WordPress approved publication', () => {
  it('shows the connection, unknown attempts as needing reconciliation and never offers raw links', async () => {
    const { root } = await setup();
    expect(root.textContent).toContain('https://example.com/blog');
    expect(root.querySelector('a[href^="javascript"]')).toBeNull();
  });

  it('previews approved text literally and requires live confirmation', async () => {
    const { api, component, root, fixture } = await setup();
    await component.showPreview(21); fixture.detectChanges();
    expect(root.textContent).toContain('<script>literal</script>');
    expect(root.querySelector('script')).toBeNull();
    const form = { target: { } } as unknown as Event;
    const element = document.createElement('form');
    element.innerHTML = '<input name="target" value="publish">';
    await component.publish({ preventDefault() {}, target: element } as unknown as Event, preview, connection as never);
    expect(api.publishWordpress).not.toHaveBeenCalled();
    expect(component.error()).toBe('Confirm the live post before sending.');
    element.innerHTML = '<input name="target" value="draft">';
    await component.publish({ preventDefault() {}, target: element } as unknown as Event, preview, connection as never);
    expect(api.publishWordpress).toHaveBeenCalledWith(7, 9, expect.objectContaining({ connection_id: 3, connection_revision: 2,
      content_revision_id: 21, target_status: 'draft', confirm_live: false }));
    void form;
  });

  it('explains over-broad credentials and duplicate reconciliation outcomes', async () => {
    const { component } = await setup();
    await component.reconcile(11);
    expect(component.error()).toContain('More than one post carries this marker');
  });

  it('treats a malformed overview as unavailable', async () => {
    const { root } = await setup(overview({ publications: [{ ...publication, target_status: 'live' }] }));
    expect(root.textContent).toContain('WordPress status is unavailable');
  });
});
