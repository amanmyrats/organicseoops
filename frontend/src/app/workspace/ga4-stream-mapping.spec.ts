import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountApi } from '../account/account-api';
import { Ga4StreamMapping } from './ga4-stream-mapping';

const ATTESTATION = 'I confirm this GA4 web stream collects only this verified origin.';
const active = { id: 3, connection_id: 91, property_id: '12345', stream_id: '987', origin: 'https://example.com', state: 'active',
  revision: 1, confirmed_at: '2026-10-22T10:00:00+00:00', revoked_at: null, revocation_reason: null };

async function setup(mappings: unknown[] = [], canManage = true) {
  const api = {
    ga4StreamMappings: vi.fn(async () => ({ status: 200, body: { attestation: ATTESTATION, mappings } as Record<string, unknown> })),
    reauthenticate: vi.fn(async () => ({ status: 200, body: {} })),
    confirmGa4StreamMapping: vi.fn(async () => ({ status: 201, body: {} })),
    revokeGa4StreamMapping: vi.fn(async () => ({ status: 200, body: {} })),
    ga4ConversionCandidates: vi.fn(async () => ({ status: 201, body: { count: 2 } as Record<string, unknown> })),
  };
  TestBed.configureTestingModule({ providers: [{ provide: AccountApi, useValue: api }] });
  const fixture = TestBed.createComponent(Ga4StreamMapping);
  Object.assign(fixture.componentInstance, { organizationId: 7, projectId: 9, connectionId: 91, origins: ['https://example.com'], canManage });
  fixture.componentInstance.ngOnChanges({ connectionId: {} as never });
  await vi.waitFor(() => expect(api.ga4StreamMappings).toHaveBeenCalled()); await new Promise(resolve => setTimeout(resolve));
  fixture.detectChanges();
  return { api, fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}

describe('GA4 stream to origin mapping', () => {
  it('shows unavailable landing reports until a mapping is confirmed', async () => {
    const { root } = await setup();
    expect(root.querySelector('.status-pill')?.textContent).toContain('Not confirmed');
    expect(root.textContent).toContain('No mapping confirmed');
    expect(root.querySelector('input[name="start"]')).toBeNull();
  });

  it('requires reauthentication and the exact server attestation to confirm', async () => {
    const { api, root, fixture } = await setup();
    const form = root.querySelector('form') as HTMLFormElement;
    (form.querySelector('input[name="stream_id"]') as HTMLInputElement).value = '987';
    (form.querySelector('input[name="confirmed"]') as HTMLInputElement).checked = true;
    (form.querySelector('input[name="password"]') as HTMLInputElement).value = 'secret-password';
    expect(form.textContent).toContain(ATTESTATION);
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.confirmGa4StreamMapping).toHaveBeenCalled()); fixture.detectChanges();
    expect(api.reauthenticate).toHaveBeenCalledWith('secret-password');
    expect(api.confirmGa4StreamMapping).toHaveBeenCalledWith(7, 9, { connection_id: 91, stream_id: '987', origin: 'https://example.com',
      attestation: ATTESTATION });
    expect((form.querySelector('input[name="password"]') as HTMLInputElement).value).toBe('');
  });

  it('lists only this connection and offers revocation and candidates to managers', async () => {
    const { api, root, fixture } = await setup([active, { ...active, id: 4, connection_id: 92 }]);
    expect(root.querySelectorAll('.record-list > li')).toHaveLength(1);
    const candidates = [...root.querySelectorAll('form')].find(form => form.querySelector('input[name="start"]')) as HTMLFormElement;
    (candidates.querySelector('input[name="start"]') as HTMLInputElement).value = '2026-10-01';
    (candidates.querySelector('input[name="end"]') as HTMLInputElement).value = '2026-10-07';
    candidates.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.ga4ConversionCandidates).toHaveBeenCalledWith(7, 9, 91, '2026-10-01', '2026-10-07'));
    await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
    expect(root.querySelector('[role="status"]')?.textContent).toContain('Review candidates recorded: 2');
    const revoke = root.querySelector('form.filter-bar select[name="reason"]')!.closest('form') as HTMLFormElement;
    (revoke.querySelector('select') as HTMLSelectElement).value = 'stream_serves_other_hosts';
    revoke.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(api.revokeGa4StreamMapping).toHaveBeenCalledWith(7, 9, 3, 1, 'stream_serves_other_hosts'));
  });

  it('C06.2d2: says pages outside a path or exact-URL project scope are not recorded, in English and Turkish, and only then', async () => {
    const note = 'Pages outside the project scope are not recorded.';
    const plain = await setup([active]);
    expect(plain.root.textContent).not.toContain(note);
    TestBed.resetTestingModule();
    const scoped = await setup([active]);
    const loads = scoped.api.ga4StreamMappings.mock.calls.length;
    scoped.fixture.componentRef.setInput('scopeNarrows', true); scoped.fixture.detectChanges();
    expect(scoped.root.textContent).toContain(note);
    // A scope change alone never reloads the mappings.
    await new Promise(resolve => setTimeout(resolve));
    expect(scoped.api.ga4StreamMappings.mock.calls.length).toBe(loads);
    scoped.fixture.componentRef.setInput('language', 'tr'); scoped.fixture.detectChanges();
    expect(scoped.root.textContent).toContain('Proje kapsamı dışındaki sayfalar kaydedilmez.');
  });

  it('hides management forms from readers and reports malformed responses', async () => {
    const reader = await setup([active], false);
    expect(reader.root.querySelector('form')).toBeNull();
    TestBed.resetTestingModule();
    const broken = await setup([{ ...active, state: 'pending' }]);
    expect(broken.root.querySelector('[role="alert"]')?.textContent).toContain('Stream mappings are unavailable');
  });
});
