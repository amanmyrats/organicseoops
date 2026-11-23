import { Component, input } from '@angular/core';
import { reviewedText } from '../translation-review';

/** The layouts a page can preview; each is plain shapes with no number, name or date in it. */
export type PreviewShape = 'score' | 'kpis' | 'clusters';

/**
 * C25.1: a static layout preview for a page that has no data yet. It draws grey placeholder shapes only (hidden from
 * assistive technology) under a visible caption that says they are not the person's data, so no figure is invented.
 * The page's own "Set up" action stays outside the component, next to the empty-state message.
 */
@Component({
  selector: 'app-setup-preview',
  template: `
    <figure class="setup-preview" [attr.lang]="language()" [attr.data-shape]="shape()">
      <div class="sp-shapes" aria-hidden="true">
        @switch (shape()) {
          @case ('score') {
            <div class="sp-card sp-score"><span class="sp-bar sp-w30"></span><span class="sp-block"></span><span class="sp-bar sp-w50"></span></div>
            <div class="sp-card sp-trend"><span class="sp-bar sp-w40"></span><svg viewBox="0 0 120 32" focusable="false"><polyline points="2,26 22,20 42,22 62,12 82,14 102,6 118,8" /></svg></div>
            <div class="sp-rows">
              @for (row of rows; track row) { <div class="sp-row"><span class="sp-dot"></span><span class="sp-bar sp-w70"></span><span class="sp-bar sp-w15"></span></div> }
            </div>
          }
          @case ('kpis') {
            <div class="sp-tiles">
              @for (tile of tiles; track tile) { <div class="sp-card"><span class="sp-bar sp-w60"></span><span class="sp-block sp-small"></span></div> }
            </div>
            <div class="sp-rows">
              @for (row of rows; track row) { <div class="sp-row"><span class="sp-bar sp-w50"></span><span class="sp-meter"></span></div> }
            </div>
          }
          @case ('clusters') {
            <div class="sp-tiles">
              @for (tile of tiles.slice(0, 3); track tile) { <div class="sp-card"><span class="sp-bar sp-w60"></span><span class="sp-block sp-small"></span></div> }
            </div>
            <div class="sp-rows">
              @for (row of rows.slice(0, 3); track row) { <div class="sp-card sp-cluster"><span class="sp-bar sp-w40"></span><span class="sp-chip"></span><span class="sp-chip"></span><span class="sp-chip"></span></div> }
            </div>
          }
        }
      </div>
      <figcaption>
        <strong>{{ t('Layout preview') }}</strong>
        <span>{{ t('Grey shapes show where your results will appear once this page has data. They are not your data and contain no figures.') }}</span>
      </figcaption>
    </figure>
  `,
  styles: `
    :host { display: block; min-width: 0; }
    .setup-preview { margin: var(--space-4) 0 0; padding: var(--space-4); border: 1px dashed var(--color-border-strong); border-radius: var(--radius-lg); background: var(--color-surface-muted); }
    .sp-shapes { display: grid; gap: var(--space-3); }
    .sp-card, .sp-row { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); }
    .sp-row { flex-direction: row; align-items: center; }
    .sp-rows { display: grid; gap: var(--space-2); }
    .sp-tiles { display: grid; gap: var(--space-3); grid-template-columns: repeat(auto-fit, minmax(7rem, 1fr)); }
    .sp-bar, .sp-block, .sp-chip, .sp-meter, .sp-dot { display: block; background: var(--color-surface-sunken); border-radius: var(--radius-sm); }
    .sp-bar { height: 0.625rem; } .sp-block { height: 2rem; width: 4rem; } .sp-small { height: 1.5rem; width: 3rem; }
    .sp-dot { flex: none; width: 0.75rem; height: 0.75rem; border-radius: var(--radius-full); }
    .sp-chip { height: 1.25rem; width: 4rem; border-radius: var(--radius-full); display: inline-block; }
    .sp-cluster { flex-direction: row; flex-wrap: wrap; align-items: center; }
    .sp-meter { flex: 1; height: 0.5rem; }
    .sp-w15 { width: 15%; } .sp-w30 { width: 30%; } .sp-w40 { width: 40%; } .sp-w50 { width: 50%; } .sp-w60 { width: 60%; } .sp-w70 { width: 70%; }
    .sp-row .sp-w70, .sp-row .sp-w50 { flex: none; }
    svg { width: 100%; height: 3rem; } polyline { fill: none; stroke: var(--color-border-strong); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; vector-effect: non-scaling-stroke; }
    figcaption { display: grid; gap: var(--space-1); margin-top: var(--space-3); color: var(--color-text-muted); font-size: var(--text-sm); }
    figcaption strong { color: inherit; }
  `,
})
export class SetupPreview {
  readonly shape = input.required<PreviewShape>();
  readonly language = input<'en' | 'tr'>('en');

  readonly rows = [1, 2, 3, 4];
  readonly tiles = [1, 2, 3, 4, 5];

  t(text: string) { return this.language() === 'tr' ? reviewedText(previewTurkish, text) : text; }
}

const previewTurkish: Readonly<Record<string, string>> = {
  'Layout preview': 'Yerleşim önizlemesi',
  'Grey shapes show where your results will appear once this page has data. They are not your data and contain no figures.':
    'Gri şekiller, bu sayfada veri olduğunda sonuçlarınızın nerede görüneceğini gösterir. Bunlar sizin verileriniz değildir ve hiçbir rakam içermez.',
};
