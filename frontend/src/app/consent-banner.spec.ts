import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { AnalyticsConsent } from './analytics-consent';
import { ConsentBanner } from './consent-banner';

const policy = { state: 'pending_legal_confirmation', label: 'Draft', version: null,
  categories: { necessary: 'Needed to run the service.', analytics: 'First-party usage measurement.', marketing: 'Not used.' } };

function respond(body: unknown, status = 200) { return Promise.resolve({ ok: status < 400, status, json: async () => body } as Response); }

async function setup(policyResponse: Promise<Response> = respond(policy)) {
  const posts: { url: string; body: unknown }[] = [];
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/public/consent-policy/') return policyResponse;
    if (url === '/api/public/consent/csrf/') return respond({ csrfToken: 'token' });
    posts.push({ url, body: JSON.parse(String(init?.body)) });
    return respond({ key: 'k'.repeat(43), policy_version: null, analytics: true }, 201);
  });
  const analytics = { choose: vi.fn() };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AnalyticsConsent, useValue: analytics }] });
  const fixture = TestBed.createComponent(ConsentBanner);
  fixture.detectChanges();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement, posts, fetcher, analytics };
}

describe('First-party consent banner', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

  it('shows nothing and stores nothing without a consent policy', async () => {
    const { root, analytics } = await setup(respond({}, 503));
    expect(root.textContent?.trim()).toBe('');
    expect(localStorage.length).toBe(0);
    expect(analytics.choose).not.toHaveBeenCalled();
  });

  it('labels a draft policy and records an explicit rejection without enabling analytics', async () => {
    const { root, fixture, posts, analytics } = await setup();
    expect(root.querySelector('.status-pill')?.textContent).toContain('Draft consent policy pending legal confirmation');
    const reject = [...root.querySelectorAll('button')].find(button => button.textContent === 'Reject optional')!;
    reject.click(); await vi.waitFor(() => expect(localStorage.getItem('organicseoops.consent')).not.toBeNull()); fixture.detectChanges();
    expect(posts).toEqual([{ url: '/api/public/consent/', body: { analytics: false, policy_version: null, previous_key: null } }]);
    expect(JSON.parse(localStorage.getItem('organicseoops.consent')!).analytics).toBe(false);
    expect(analytics.choose).toHaveBeenCalledWith(false);
    expect(root.querySelector('.consent-banner')).toBeNull();
    expect(root.querySelector('.consent-reopen')).not.toBeNull();
  });

  it('allows analytics only after the explicit choice and keeps marketing unavailable', async () => {
    const { root, fixture, posts, analytics } = await setup();
    expect(analytics.choose).not.toHaveBeenCalled();
    [...root.querySelectorAll('button')].find(button => button.textContent === 'Customize')!.click(); fixture.detectChanges();
    const boxes = root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect([...boxes].map(box => box.disabled)).toEqual([true, false, true]);
    [...root.querySelectorAll('button')].find(button => button.textContent === 'Save choices')!.click();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts.at(-1)?.body).toEqual({ analytics: false, policy_version: null, previous_key: null });  // customize starts unchecked
  });

  it('does not reopen the banner for a stored choice under the same policy version', async () => {
    localStorage.setItem('organicseoops.consent', JSON.stringify({ policy_version: null, analytics: false, key: 'k'.repeat(43), decided_at: 'x' }));
    const { root } = await setup();
    expect(root.querySelector('.consent-banner')).toBeNull();
    expect(root.querySelector('.consent-reopen')?.textContent).toBe('Privacy choices');
  });
});
