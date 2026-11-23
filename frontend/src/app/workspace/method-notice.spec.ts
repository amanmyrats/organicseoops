import { TestBed } from '@angular/core/testing';
import { METHOD_NOTICES, NoticeSegment, noticesFor } from './method-disclosure';
import { MethodNoticeBanner } from './method-notice';

function render(segment: NoticeSegment, language: 'en' | 'tr') {
  const fixture = TestBed.createComponent(MethodNoticeBanner);
  fixture.componentRef.setInput('segment', segment);
  fixture.componentRef.setInput('language', language);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('METHOD_NOTICES (C24.1c)', () => {
  it('has a real ISO date and non-empty English and Turkish text for every notice, and no price or promise wording', () => {
    expect(METHOD_NOTICES.length).toBeGreaterThan(0);
    for (const notice of METHOD_NOTICES) {
      expect(notice.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(notice.since))).toBe(false);
      expect(notice.en.length).toBeGreaterThan(40);
      expect(notice.tr.length).toBeGreaterThan(40);
      expect(`${notice.en} ${notice.tr}`).not.toMatch(/\$|€|guarantee|garanti/i);
      // Every notice says older figures are not comparable.
      expect(notice.en).toMatch(/not (directly )?comparable|would not be comparable/);
      expect(notice.tr).toMatch(/karşılaştırılamaz/);
    }
  });

  it('returns only the notices of the asked page, newest first', () => {
    for (const segment of ['site-health', 'rank-tracking', 'ai-visibility'] as const) {
      const notices = noticesFor(segment);
      expect(notices.length).toBeGreaterThan(0);
      expect(notices.every((notice) => notice.segment === segment)).toBe(true);
      expect(notices.map((notice) => notice.since)).toEqual(notices.map((notice) => notice.since).sort().reverse());
    }
    expect(noticesFor('rank-tracking').map((notice) => notice.en).join(' ')).not.toContain('site-health-v1');
  });
});

describe('MethodNoticeBanner', () => {
  it('shows a dated note with the change text in English', () => {
    const root = render('rank-tracking', 'en');
    const note = root.querySelector('aside.method-notice')!;
    expect(note.getAttribute('role')).toBe('note');
    expect(note.getAttribute('lang')).toBe('en');
    expect(note.querySelector('.alert-title')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Method change · since Nov 16, 2026');
    expect(note.querySelector('time')?.getAttribute('datetime')).toBe('2026-11-16');
    expect(note.querySelector('p')?.textContent).toContain('Desktop and mobile are tracked as separate series');
    expect(root.querySelectorAll('aside').length).toBe(1);
  });

  it('shows the Turkish text with a Turkish date', () => {
    const root = render('ai-visibility', 'tr');
    const note = root.querySelector('aside.method-notice')!;
    expect(note.getAttribute('lang')).toBe('tr');
    expect(note.getAttribute('aria-label')).toBe('Yöntem değişikliği');
    expect(note.querySelector('.alert-title')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Yöntem değişikliği · 17 Kas 2026 tarihinden beri');
    expect(note.querySelector('p')?.textContent).toContain('Rakip marka adları');
  });

  it('shows nothing when the page has no notice', () => {
    const fixture = TestBed.createComponent(MethodNoticeBanner);
    fixture.componentRef.setInput('segment', 'unknown-page' as NoticeSegment);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('aside')).toBeNull();
  });
});
