import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { SupportHours } from './support-hours';

const draft = { state: 'pending_confirmation', label: 'Draft', timezone: 'Europe/Istanbul',
  weekly_hours: { mon: [['09:00', '17:00']], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
  response_target_business_hours: { job: 24, other: 72 }, channels: ['in_app'], languages: ['en'] };

async function render(body: unknown, ok = true, language: 'en' | 'tr' = 'en') {
  vi.spyOn(window, 'fetch').mockResolvedValue({ ok, json: async () => body } as Response);
  const fixture = TestBed.createComponent(SupportHours);
  fixture.componentRef.setInput('language', language); fixture.detectChanges();
  await vi.waitFor(() => expect(window.fetch).toHaveBeenCalled()); await new Promise(resolve => setTimeout(resolve)); fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('Configured support hours', () => {
  afterEach(() => vi.restoreAllMocks());

  it('labels draft hours and shows closed days and target goals', async () => {
    const root = await render(draft);
    expect(window.fetch).toHaveBeenCalledWith('/api/public/support-operations/', expect.objectContaining({ credentials: 'omit' }));
    expect(root.querySelector('.status-pill')?.textContent).toContain('Draft — pending confirmation');
    expect(root.querySelectorAll('.hours li')).toHaveLength(7);
    expect(root.querySelector('.hours li')?.textContent).toContain('09:00–17:00');
    expect(root.textContent).toContain('Closed');
    expect(root.textContent).toContain('goals rather than guarantees');
  });

  it('renders Turkish day names and stays hidden instead of guessing on errors', async () => {
    expect((await render(draft, true, 'tr')).textContent).toContain('Pazartesi');
    TestBed.resetTestingModule(); vi.restoreAllMocks();
    expect((await render({ state: 'unknown' })).textContent?.trim()).toBe('');
    TestBed.resetTestingModule(); vi.restoreAllMocks();
    expect((await render(draft, false)).textContent?.trim()).toBe('');
  });
});
