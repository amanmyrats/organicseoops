import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { ThemeToggle } from './theme-toggle';

describe('Theme toggle', () => {
  beforeEach(() => { localStorage.clear(); document.documentElement.removeAttribute('data-theme'); });
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); document.documentElement.removeAttribute('data-theme'); });

  it('cycles system → light → dark → system and remembers only explicit choices', () => {
    const fixture = TestBed.createComponent(ThemeToggle); fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    expect(button.getAttribute('aria-label')).toBe('Theme: system');
    button.click(); fixture.detectChanges();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem('organicseoops-theme')).toBe('light');
    button.click(); fixture.detectChanges();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    button.click(); fixture.detectChanges();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    expect(localStorage.getItem('organicseoops-theme')).toBeNull();
    expect(button.getAttribute('aria-label')).toBe('Theme: system');
  });

  it('restores a stored theme, ignores unknown values and survives blocked storage', () => {
    localStorage.setItem('organicseoops-theme', 'dark');
    const fixture = TestBed.createComponent(ThemeToggle); fixture.componentRef.setInput('language', 'tr'); fixture.detectChanges();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(fixture.nativeElement.querySelector('button').getAttribute('aria-label')).toBe('Tema: koyu');
    fixture.destroy(); document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('organicseoops-theme', 'neon');
    const unknown = TestBed.createComponent(ThemeToggle); unknown.detectChanges();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    unknown.nativeElement.querySelector('button').click(); unknown.detectChanges();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });
});
