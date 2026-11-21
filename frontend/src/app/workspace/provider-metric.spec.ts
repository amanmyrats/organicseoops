import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { PROVIDER_METRICS, ProviderMetric, ProviderMetricId, providerMetricText } from './provider-metric';

@Component({
  imports: [ProviderMetric],
  template: `<app-provider-metric [metric]="metric()" [language]="language()" />`,
})
class Host {
  readonly metric = signal<ProviderMetricId>('keyword_difficulty');
  readonly language = signal('en');
}

describe('ProviderMetric', () => {
  function render() {
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    return fixture;
  }

  it('names the provider metric, labels it an estimate and links the provider definition in a new tab', () => {
    const fixture = render();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.badge')?.textContent).toBe('Provider estimate');
    expect(root.querySelector('.pm-name')?.textContent).toBe('DataForSEO keyword difficulty · 0–100, logarithmic');
    const link = root.querySelector('a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://dataforseo.com/help-center/what-is-keyword-difficulty-and-how-is-it-calculated');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    expect(link.textContent).toContain('opens a new tab');
  });

  it('switches to Turkish text and marks the language', () => {
    const fixture = render();
    fixture.componentInstance.language.set('tr');
    fixture.componentInstance.metric.set('spam_score');
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.pm')?.getAttribute('lang')).toBe('tr');
    expect(root.querySelector('.badge')?.textContent).toBe('Sağlayıcı tahmini');
    expect(root.querySelector('.pm-name')?.textContent).toBe('DataForSEO spam puanı · 0–100');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://dataforseo.com/help-center/what-is-spam-score-and-how-is-it-calculated');
  });

  it('keeps every metric under the provider name with a fixed https definition and text in both languages', () => {
    for (const metric of Object.keys(PROVIDER_METRICS) as ProviderMetricId[]) {
      for (const language of ['en', 'tr']) {
        const text = providerMetricText(metric, language);
        expect(text.name.startsWith('DataForSEO')).toBe(true);
        expect(text.scale.length).toBeGreaterThan(0);
        expect(text.link.length).toBeGreaterThan(0);
        expect(text.definition.startsWith('https://dataforseo.com/help-center/')).toBe(true);
      }
      expect(providerMetricText(metric, 'tr').name).not.toBe(providerMetricText(metric, 'en').name);
    }
    expect(providerMetricText('domain_rank', 'en').scale).toContain('0 means no backlinks detected');
  });
});
