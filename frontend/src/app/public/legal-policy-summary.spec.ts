import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { LegalPolicySummary } from './legal-policy-summary';

const labels = { backups: 'Encrypted backups', export_copies: 'Completed private export copies' };
const draft = { state: 'pending_legal_confirmation', label: 'Draft', version: null, retention_days: { backups: 35, export_copies: 7 },
  retention_labels: labels, organization_closure_enabled: false, account_closure_enabled: false, legal_entity: null };

async function render(body: unknown, ok = true) {
  vi.spyOn(window, 'fetch').mockResolvedValue({ ok, json: async () => body } as Response);
  const fixture = TestBed.createComponent(LegalPolicySummary); fixture.detectChanges();
  await vi.waitFor(() => expect(window.fetch).toHaveBeenCalled()); await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('Legal and retention policy summary', () => {
  afterEach(() => vi.restoreAllMocks());

  it('labels draft defaults and keeps closure unavailable', async () => {
    const root = await render(draft);
    expect(root.querySelector('[role="status"]')?.textContent).toContain('Draft defaults pending legal confirmation');
    expect([...root.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent?.trim()).join(' ')))
      .toEqual(['Encrypted backups 35', 'Completed private export copies 7']);
    expect(root.textContent).toContain('Self-service organization closure: not available');
  });

  it('shows the published version and legal identity', async () => {
    const root = await render({ ...draft, state: 'published', label: null, version: 2, effective_at: '2026-11-01T00:00:00+00:00',
      organization_closure_enabled: true, legal_entity: { name: 'Example Ltd', address: '', jurisdiction: 'TR',
        legal_contact_email: 'legal@example.com', privacy_contact_email: null } });
    expect(root.querySelector('.status-pill')?.textContent).toContain('Published v2');
    expect(root.querySelector('a[href="mailto:legal@example.com"]')).not.toBeNull();
    expect(root.textContent).toContain('Self-service organization closure: available');
  });

  it('never renders malformed or non-positive retention values', async () => {
    const root = await render({ ...draft, retention_days: { backups: 0 } });
    expect(root.querySelector('table')).toBeNull();
    expect(root.textContent).toContain('could not be loaded');
  });
});
