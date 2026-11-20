import { Title } from '@angular/platform-browser';
import { Component, DestroyRef, OnInit, computed, effect, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { reviewedText } from '../translation-review';
import { GapCompetitors, KeywordGap } from './keyword-gap';
import { LinkGap, linkGapTurkish } from './link-gap';

const MAX_COMPETITORS = 4;

const gapsTurkish: Readonly<Record<string, string>> = {
  ...linkGapTurkish,
  'Competitor gaps': 'Rakip boşlukları',
  'Rank tracking': 'Sıralama takibi', 'Competitor suggestions': 'Rakip önerileri', 'Project evidence': 'Proje kanıtları',
  'Where competitors appear and you do not, read from data this project has already stored. Nothing is fetched from a provider and nothing is changed on this page.':
    'Rakiplerin göründüğü ve sizin görünmediğiniz yerler, bu projenin zaten sakladığı verilerden okunur. Bu sayfada sağlayıcıdan hiçbir şey alınmaz ve hiçbir şey değiştirilmez.',
  'Competitors to compare': 'Karşılaştırılacak rakipler',
  'Pick up to four of the competitor sites configured for this project.': 'Bu proje için yapılandırılmış rakip sitelerinden en fazla dördünü seçin.',
  'Four sites are selected. Clear one to choose another.': 'Dört site seçili. Başka birini seçmek için birini kaldırın.',
  'Compare selected sites': 'Seçili siteleri karşılaştır', 'Use the default sites': 'Varsayılan siteleri kullan',
  'No competitor site is configured for this project yet.': 'Bu proje için henüz yapılandırılmış bir rakip site yok.',
  'Review suggested competitors': 'Önerilen rakipleri incele',
  'Showing the first configured sites by default.': 'Varsayılan olarak ilk yapılandırılmış siteler gösteriliyor.',
  'Competitor selection': 'Rakip seçimi',
};

/** C07.3a/b: one screen for the keyword gap and the link gap. It only reads stored evidence; nothing starts or changes. */
@Component({
  selector: 'app-project-gaps',
  imports: [RouterLink, KeywordGap, LinkGap],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="gaps-title">
      <h1 id="gaps-title">{{ t("Competitor gaps") }}</h1>
      <p class="page-context-links"><a [routerLink]="['/app/rank-tracking', organizationId(), projectId()]">{{ t("Rank tracking") }}</a> ·
        <a [routerLink]="['/app/competitor-suggestions', organizationId(), projectId()]">{{ t("Competitor suggestions") }}</a> ·
        <a [routerLink]="['/app/dashboard', organizationId(), projectId()]">{{ t("Project evidence") }}</a></p>
      <p>{{ t("Where competitors appear and you do not, read from data this project has already stored. Nothing is fetched from a provider and nothing is changed on this page.") }}</p>
      <p class="field-help">{{ t("Research is where a person reviews sources, model and budget; a brief or an authority prospect can only start from a finished research job. No outreach is sent from here.") }}</p>
      @if (known()) {
        <form class="card gaps-picker" (submit)="$event.preventDefault(); apply()" [attr.aria-label]="t('Competitor selection')">
          @if (configured().length) {
            <fieldset>
              <legend>{{ t("Competitors to compare") }}</legend>
              <p class="field-help">{{ t("Pick up to four of the competitor sites configured for this project.") }}
                @if (applied() === null) { {{ t("Showing the first configured sites by default.") }} }</p>
              <ul class="gaps-sites">
                @for (site of configured(); track site) {
                  <li>
                    <label>
                      <input type="checkbox" [checked]="draft().includes(site)" [disabled]="!draft().includes(site) && draft().length >= max"
                             (change)="toggle(site, $any($event.target).checked)">
                      <span lang="">{{ site }}</span>
                    </label>
                  </li>
                }
              </ul>
              @if (draft().length >= max) { <p class="field-help">{{ t("Four sites are selected. Clear one to choose another.") }}</p> }
            </fieldset>
            <div class="gaps-actions">
              <button type="submit" [disabled]="!draft().length || !changed()">{{ t("Compare selected sites") }}</button>
              @if (applied() !== null) { <button type="button" class="secondary-button" (click)="reset()">{{ t("Use the default sites") }}</button> }
            </div>
          } @else {
            <p>{{ t("No competitor site is configured for this project yet.") }}</p>
            <p><a class="secondary-button" [routerLink]="['/app/competitor-suggestions', organizationId(), projectId()]">{{ t("Review suggested competitors") }}</a></p>
          }
        </form>
      }
      <app-keyword-gap [organizationId]="organizationId()" [projectId]="projectId()" [language]="uiLanguage()"
                       [competitors]="applied()" (loaded)="onLoaded($event)" />
      <app-link-gap [organizationId]="organizationId()" [projectId]="projectId()" [language]="uiLanguage()"
                    [competitors]="applied()" (loaded)="onLoaded($event)" />
    </section>
  `,
  styles: `
    .gaps-picker { display: grid; gap: var(--space-3); }
    .gaps-picker fieldset { display: grid; gap: var(--space-2); margin: 0; padding: 0; border: 0; }
    .gaps-picker legend { padding: 0; font-weight: var(--weight-semibold); }
    .gaps-picker p { margin: 0; }
    .gaps-sites { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr)); gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .gaps-sites label { display: inline-flex; align-items: center; gap: var(--space-2); overflow-wrap: anywhere; }
    .gaps-actions { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  `,
})
export class ProjectGaps implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(gapsTurkish, text) : text; }
  readonly max = MAX_COMPETITORS;
  readonly organizationId = signal(0); readonly projectId = signal(0);
  /** What the sections are asked for: `null` = the server's default sites, otherwise the exact applied set. */
  readonly applied = signal<string[] | null>(null);
  readonly draft = signal<string[]>([]);
  readonly configured = signal<string[]>([]);
  readonly known = signal(false);
  private readonly selected = signal<string[]>([]);
  readonly changed = computed(() => {
    const draft = this.draft(), now = this.selected();
    return draft.length !== now.length || draft.some((site) => !now.includes(site));
  });

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Competitor gaps')} — OrganicSEOOps`));
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId.set(Number(params.get('organizationId'))); this.projectId.set(Number(params.get('projectId')));
      // Another project never inherits the previous project's picker.
      this.applied.set(null); this.draft.set([]); this.selected.set([]); this.configured.set([]); this.known.set(false);
    });
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  /** A good answer tells the picker which sites exist and which were compared; a failed one leaves the picker as it was. */
  onLoaded(competitors: GapCompetitors | null) {
    if (!competitors) return;
    this.configured.set([...competitors.configured]); this.selected.set([...competitors.selected]);
    this.draft.set([...competitors.selected]); this.known.set(true);
  }

  toggle(site: string, checked: boolean) {
    const now = this.draft();
    if (checked) { if (!now.includes(site) && now.length < MAX_COMPETITORS) this.draft.set([...now, site]); }
    else this.draft.set(now.filter((item) => item !== site));
  }

  apply() { if (this.draft().length && this.changed()) this.applied.set([...this.draft()]); }
  reset() { this.applied.set(null); }
}
