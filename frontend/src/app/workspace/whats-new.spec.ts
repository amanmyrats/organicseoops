import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { WHATS_NEW, WHATS_NEW_SHOWN, visibleWhatsNew } from './method-disclosure';
import { WHATS_NEW_STORAGE, WhatsNewCard } from './whats-new';

function render(language: 'en' | 'tr' = 'en') {
  const fixture = TestBed.createComponent(WhatsNewCard);
  fixture.componentRef.setInput('language', language);
  fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement };
}

describe('WHATS_NEW (C24.1d)', () => {
  it('has unique ids, real ISO dates, EN and TR text, and no price or promise wording', () => {
    expect(WHATS_NEW.length).toBeGreaterThan(0);
    expect(new Set(WHATS_NEW.map((entry) => entry.id)).size).toBe(WHATS_NEW.length);
    for (const entry of WHATS_NEW) {
      expect(entry.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(entry.since))).toBe(false);
      expect(entry.en.length).toBeGreaterThan(40);
      expect(entry.tr.length).toBeGreaterThan(40);
      expect(`${entry.en} ${entry.tr}`).not.toMatch(/\$|€|guarantee|garanti/i);
    }
  });

  it('lists the undismissed entries newest first, at most the shown limit', () => {
    const all = visibleWhatsNew([]);
    expect(all.length).toBe(Math.min(WHATS_NEW.length, WHATS_NEW_SHOWN));
    expect(all.map((entry) => entry.since)).toEqual(all.map((entry) => entry.since).sort().reverse());
    const hidden = visibleWhatsNew([WHATS_NEW[0].id]);
    expect(hidden.some((entry) => entry.id === WHATS_NEW[0].id)).toBe(false);
    expect(visibleWhatsNew(WHATS_NEW.map((entry) => entry.id))).toEqual([]);
  });
});

describe('WhatsNewCard', () => {
  beforeEach(() => localStorage.removeItem(WHATS_NEW_STORAGE));
  afterEach(() => localStorage.removeItem(WHATS_NEW_STORAGE));

  it('shows dated entries in English with a dismiss button each', () => {
    const { root } = render();
    const card = root.querySelector('section.whats-new')!;
    expect(card.getAttribute('lang')).toBe('en');
    expect(card.querySelector('h2')?.textContent).toContain("What's new");
    const items = card.querySelectorAll('li');
    expect(items.length).toBe(visibleWhatsNew([]).length);
    expect(items[0].querySelector('time')?.getAttribute('datetime')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(items[0].querySelector('time')?.textContent).toBe('Nov 23, 2026');
    const button = items[0].querySelector('button')!;
    expect(button.textContent?.trim()).toBe('Dismiss');
    expect(root.querySelector('#' + button.getAttribute('aria-describedby'))?.textContent).toContain('Nov 23, 2026');
  });

  it('shows Turkish text and dates', () => {
    const { root } = render('tr');
    expect(root.querySelector('section')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('h2')?.textContent).toContain('Yenilikler');
    expect(root.querySelector('time')?.textContent).toBe('23 Kas 2026');
    expect(root.querySelector('button')?.textContent?.trim()).toBe('Kapat');
  });

  it('dismisses one entry, remembers it for a new card, and hides the card when none is left', () => {
    const { fixture, root } = render();
    const before = root.querySelectorAll('li').length;
    const firstId = visibleWhatsNew([])[0].id;
    root.querySelector<HTMLButtonElement>('li button')!.click();
    fixture.detectChanges();
    expect(root.querySelectorAll('li').length).toBe(Math.min(WHATS_NEW.length - 1, before));
    expect(JSON.parse(localStorage.getItem(WHATS_NEW_STORAGE)!)).toEqual([firstId]);
    expect(root.querySelector(`#whats-new-${firstId}`)).toBeNull();

    // A new card in the same browser starts from the stored dismissal.
    expect(render().root.querySelector(`#whats-new-${firstId}`)).toBeNull();

    localStorage.setItem(WHATS_NEW_STORAGE, JSON.stringify(WHATS_NEW.map((entry) => entry.id)));
    expect(render().root.querySelector('section')).toBeNull();
  });

  it('ignores malformed stored values and survives blocked storage', () => {
    localStorage.setItem(WHATS_NEW_STORAGE, '{not json');
    expect(render().root.querySelectorAll('li').length).toBe(visibleWhatsNew([]).length);
    localStorage.setItem(WHATS_NEW_STORAGE, JSON.stringify({ id: 'method-panels' }));
    expect(render().root.querySelectorAll('li').length).toBe(visibleWhatsNew([]).length);
    localStorage.setItem(WHATS_NEW_STORAGE, JSON.stringify([7, null, 'method-panels']));
    expect(render().root.querySelector('#whats-new-method-panels')).toBeNull();

    localStorage.removeItem(WHATS_NEW_STORAGE);
    const { fixture, root } = render();
    const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    root.querySelector<HTMLButtonElement>('li button')!.click();
    fixture.detectChanges();
    expect(blocked).toHaveBeenCalled();
    blocked.mockRestore();
    expect(root.querySelectorAll('li').length).toBe(Math.min(WHATS_NEW.length - 1, visibleWhatsNew([]).length));
  });
});
