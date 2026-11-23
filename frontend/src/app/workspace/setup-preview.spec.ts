import { TestBed } from '@angular/core/testing';
import { PreviewShape, SetupPreview } from './setup-preview';

function render(shape: PreviewShape, language: 'en' | 'tr') {
  const fixture = TestBed.createComponent(SetupPreview);
  fixture.componentRef.setInput('shape', shape);
  fixture.componentRef.setInput('language', language);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('SetupPreview (C25.1)', () => {
  it('draws shapes hidden from assistive technology under a visible "not your data" caption, with no digit anywhere', () => {
    for (const shape of ['score', 'kpis', 'clusters'] as const) {
      const root = render(shape, 'en');
      const figure = root.querySelector('figure.setup-preview')!;
      expect(figure.getAttribute('data-shape')).toBe(shape);
      const shapes = figure.querySelector('.sp-shapes')!;
      expect(shapes.getAttribute('aria-hidden')).toBe('true');
      expect(shapes.querySelectorAll('.sp-card, .sp-row').length).toBeGreaterThan(0);
      expect(figure.querySelector('figcaption')?.textContent).toContain('They are not your data and contain no figures');
      // A preview never shows a number, a name or a date: the only text is the caption.
      expect(shapes.textContent?.trim()).toBe('');
      expect(figure.textContent).not.toMatch(/\d/);
    }
  });

  it('has a different layout for each shape', () => {
    const marks = (shape: PreviewShape) => ['.sp-trend', '.sp-tiles', '.sp-cluster', '.sp-meter'].map((selector) => render(shape, 'en').querySelectorAll(selector).length);
    expect(marks('score')).toEqual([1, 0, 0, 0]);
    expect(marks('kpis')).toEqual([0, 1, 0, 4]);
    expect(marks('clusters')).toEqual([0, 1, 3, 0]);
  });

  it('shows the caption in Turkish', () => {
    TestBed.resetTestingModule();
    const root = render('score', 'tr');
    expect(root.querySelector('figure')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('figcaption strong')?.textContent).toBe('Yerleşim önizlemesi');
    expect(root.querySelector('figcaption span')?.textContent).toContain('Bunlar sizin verileriniz değildir');
  });
});
