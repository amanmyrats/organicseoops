import { reviewedText } from '../translation-review';
import { Component, Input, OnChanges, SimpleChanges, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { draftProductLanguage } from '../product-language';
import { SetupStep, SetupStepId, SetupStepState, setupCounts } from './setup-progress';

export const TITLES: Record<SetupStepId, string> = {
  scope: 'Website scope and goals', verify: 'Verify the website', sources: 'Connect a data source',
  audit: 'Run the first audit', keywords: 'Track keywords', competitors: 'Add competitors',
};
export const HINTS: Record<SetupStepId, string> = {
  scope: 'Set the target country, languages and business goal.',
  verify: 'Place the verification file. Search Console ownership does not replace it.',
  sources: 'Connect Google Search Console or import its CSV exports.',
  audit: 'A bounded crawl of your own site. Nothing starts until you choose to run it.',
  keywords: 'Add the search terms you want to follow, or pick them from your Search Console queries.',
  competitors: 'Review sites that repeat in your results and add only the ones you choose.',
};
export const ROUTES: Record<SetupStepId, string> = {
  scope: 'onboarding', verify: 'passive-headers', sources: 'search-console', audit: 'first-audit',
  keywords: 'rank-tracking', competitors: 'competitor-suggestions',
};
export const PILLS: Record<SetupStepState, string> = {
  done: 'Done', missing: 'To do', unavailable: 'Unavailable, not counted', restricted: 'Owner or admin only, not counted',
  not_applicable: 'Not available here, not counted',
};
const STORAGE = 'organicseoops.setup-card-hidden.';

/** C06.5a: "Finish setup N of M" card. Hiding it is a per-browser convenience only; it never changes setup state. */
@Component({
  selector: 'app-setup-card',
  imports: [RouterLink],
  template: `
    @if (steps.length) {
      @if (hidden()) {
        <p class="setup-hidden"><button type="button" class="secondary-button" (click)="setHidden(false)">{{ t("Show setup progress") }}</button></p>
      } @else {
        <section class="card setup-card" [attr.lang]="uiLanguage()" aria-labelledby="setup-title">
          <div class="setup-head">
            <h2 id="setup-title">{{ t("Finish setup") }}</h2>
            <button type="button" class="secondary-button" (click)="setHidden(true)">{{ t("Hide for now") }}</button>
          </div>
          @if (counts().total) {
            <p class="setup-count"><strong>{{ counts().done }} {{ t("of") }} {{ counts().total }}</strong> {{ t("steps done") }}</p>
            <progress class="setup-bar" [value]="counts().done" [max]="counts().total" [attr.aria-label]="t('Setup progress')"></progress>
            @if (counts().done === counts().total) { <p class="setup-note">{{ t("Every counted step is done. Steps marked not counted are listed below.") }}</p> }
          } @else {
            <p class="setup-note">{{ t("No setup step could be read, so no progress is shown. This is not a finished setup.") }}</p>
          }
          <p class="setup-guide"><a class="secondary-button" [routerLink]="['/app/setup-wizard', organizationId, projectId]">{{ t("Open the guided setup") }}</a></p>
          <ol class="setup-steps">
            @for (step of steps; track step.id) {
              <li>
                <span [class]="'status-pill ' + pillClass(step.state)">{{ t(PILLS[step.state]) }}</span>
                <a [routerLink]="['/app', ROUTES[step.id], organizationId, projectId]">{{ t(TITLES[step.id]) }}</a>
                <span class="setup-hint">{{ t(HINTS[step.id]) }}</span>
              </li>
            }
          </ol>
          <p class="setup-note">{{ t("Hiding this card does not change your setup. Viewing it never starts a crawl, audit or paid job.") }}</p>
        </section>
      }
    }
  `,
  styles: `
    .setup-card { display: grid; gap: var(--space-3); margin: 0 0 var(--space-8); }
    .setup-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
    .setup-head h2 { margin: 0; font-size: var(--text-lg); }
    .setup-count, .setup-note, .setup-guide { margin: 0; }
    .setup-note, .setup-hint { color: var(--color-text-muted); font-size: var(--text-sm); }
    .setup-bar { width: 100%; height: 0.6rem; accent-color: var(--color-accent); }
    .setup-steps { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
    .setup-steps li { display: grid; grid-template-columns: max-content 1fr; gap: var(--space-1) var(--space-3); align-items: center; }
    .setup-steps a { font-weight: var(--weight-semibold); }
    .setup-hint { grid-column: 2; overflow-wrap: anywhere; }
    .setup-hidden { margin: 0 0 var(--space-6); }
    @media (max-width: 30rem) { .setup-steps li { grid-template-columns: 1fr; } .setup-hint { grid-column: 1; } }
  `,
})
export class SetupCard implements OnChanges {
  @Input() organizationId = 0;
  @Input() projectId = 0;
  @Input() language: 'en' | 'tr' = 'en';
  @Input() steps: SetupStep[] = [];
  readonly TITLES = TITLES; readonly HINTS = HINTS; readonly ROUTES = ROUTES; readonly PILLS = PILLS;
  readonly hidden = signal(false);
  uiLanguage() { return draftProductLanguage(this.language); }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(setupTurkish, text) : text; }
  counts() { return setupCounts(this.steps); }
  pillClass(state: SetupStepState) { return state === 'done' ? 'is-success' : state === 'missing' ? '' : 'is-warning'; }

  ngOnChanges(changes: SimpleChanges) {
    if (changes['organizationId'] || changes['projectId']) this.hidden.set(this.read());
  }

  setHidden(value: boolean) {
    this.hidden.set(value);
    try {
      if (value) localStorage.setItem(this.key(), '1'); else localStorage.removeItem(this.key());
    } catch { /* Storage can be blocked; hiding then lasts until the page reloads. */ }
  }

  private key() { return `${STORAGE}${this.organizationId}.${this.projectId}`; }
  private read() {
    try { return localStorage.getItem(this.key()) === '1'; } catch { return false; }
  }
}

export const setupTurkish: Readonly<Record<string, string>> = {
  "Finish setup": "Kurulumu tamamlayın",
  "Open the guided setup": "Rehberli kurulumu açın",
  "of": "/",
  "steps done": "adım tamamlandı",
  "Setup progress": "Kurulum ilerlemesi",
  "Hide for now": "Şimdilik gizle",
  "Show setup progress": "Kurulum ilerlemesini göster",
  "Every counted step is done. Steps marked not counted are listed below.": "Sayılan her adım tamamlandı. Sayılmadı olarak işaretlenen adımlar aşağıda listelenir.",
  "No setup step could be read, so no progress is shown. This is not a finished setup.": "Hiçbir kurulum adımı okunamadığı için ilerleme gösterilmiyor. Bu, kurulumun bittiği anlamına gelmez.",
  "Hiding this card does not change your setup. Viewing it never starts a crawl, audit or paid job.": "Bu kartı gizlemek kurulumunuzu değiştirmez. Kartı görüntülemek hiçbir tarama, denetim veya ücretli iş başlatmaz.",
  "Website scope and goals": "Web sitesi kapsamı ve hedefleri",
  "Verify the website": "Web sitesini doğrulayın",
  "Connect a data source": "Bir veri kaynağı bağlayın",
  "Run the first audit": "İlk denetimi çalıştırın",
  "Track keywords": "Anahtar kelimeleri izleyin",
  "Add competitors": "Rakip ekleyin",
  "Set the target country, languages and business goal.": "Hedef ülkeyi, dilleri ve işletme hedefini belirleyin.",
  "Place the verification file. Search Console ownership does not replace it.": "Doğrulama dosyasını yerleştirin. Search Console sahipliği bunun yerine geçmez.",
  "Connect Google Search Console or import its CSV exports.": "Google Search Console’u bağlayın veya CSV dışa aktarmalarını içe aktarın.",
  "A bounded crawl of your own site. Nothing starts until you choose to run it.": "Kendi sitenizin sınırlı bir taraması. Siz çalıştırmayı seçmedikçe hiçbir şey başlamaz.",
  "Add the search terms you want to follow, or pick them from your Search Console queries.": "Takip etmek istediğiniz arama terimlerini ekleyin veya Search Console sorgularınızdan seçin.",
  "Review sites that repeat in your results and add only the ones you choose.": "Sonuçlarınızda tekrar eden siteleri inceleyin ve yalnızca seçtiklerinizi ekleyin.",
  "Done": "Tamamlandı",
  "To do": "Yapılacak",
  "Unavailable, not counted": "Kullanılamıyor, sayılmadı",
  "Owner or admin only, not counted": "Yalnızca sahip veya yönetici, sayılmadı",
  "Not available here, not counted": "Burada kullanılamıyor, sayılmadı",
};
