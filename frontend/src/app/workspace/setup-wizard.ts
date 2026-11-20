import { reviewedText } from '../translation-review';
import { Title } from '@angular/platform-browser';
import { Component, DestroyRef, ElementRef, OnInit, computed, effect, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { HINTS, PILLS, ROUTES, TITLES, setupTurkish } from './setup-card';
import { SetupRaw, SetupStep, SetupStepId, SetupStepState, buildSetupSteps, canReadVerifications, setupCounts } from './setup-progress';

/** What each step is for, in plain words. */
const WHY: Record<SetupStepId, string> = {
  scope: 'Every report is read against your target country, languages and business goal, so they come first.',
  verify: 'Verification shows that you control this website. A Search Console connection does not replace it.',
  sources: 'Search Console data shows how people already find you. Importing it reads your own exports and changes nothing on your site.',
  audit: 'The first audit crawls a bounded number of pages of your own site and lists what to fix first.',
  keywords: 'Tracked keywords are the search terms whose positions are followed over time.',
  competitors: 'Suggested competitors are sites that repeat in the results of your tracked keywords. You decide which ones to add.',
};
/** Slow steps tell the person how long to expect and that leaving the page is safe. */
const SLOW: Partial<Record<SetupStepId, string>> = {
  sources: 'Importing Search Console data re-checks one by one, up to 20 checks of about 5 seconds each, so it can take close to two minutes. Keep that page open until it says it has finished.',
  audit: 'A crawl runs in the background and can take several minutes. You can leave that page and come back: this step turns to done once a crawl has finished.',
  competitors: 'The optional AI same-business check usually takes about a minute. It uses one AI unit only when you run it, and nothing is added without your choice.',
};
const STATE_NOTE: Partial<Record<SetupStepState, string>> = {
  unavailable: 'This step could not be read just now, so it is not counted. Refresh the progress to try again.',
  restricted: 'Only an owner or admin can read this step, so it is not counted for your role.',
  not_applicable: 'This step is not available in this setup, so it is not counted.',
};

const wizardTurkish: Readonly<Record<string, string>> = {
  'Guided setup': 'Rehberli kurulum',
  'Setup guide': 'Kurulum rehberi',
  'Project evidence': 'Proje kanıtları',
  'Loading the guided setup.': 'Rehberli kurulum yükleniyor.',
  'The guided setup is unavailable or access was revoked.': 'Rehberli kurulum kullanılamıyor veya erişim iptal edildi.',
  'Walk through the six setup steps one at a time. Skipping a step here only moves you on: it never changes your setup, and nothing starts until you run it on that step’s own screen.': 'Altı kurulum adımını sırayla ilerleyin. Burada bir adımı atlamak yalnızca sizi ilerletir: kurulumunuzu değiştirmez ve adımın kendi ekranında siz çalıştırmadıkça hiçbir şey başlamaz.',
  'Step': 'Adım',
  'of': '/',
  'steps done': 'adım tamamlandı',
  'Steps': 'Adımlar',
  'Setup steps': 'Kurulum adımları',
  'Setup progress': 'Kurulum ilerlemesi',
  'No setup step could be read, so no progress is shown. This is not a finished setup.': 'Hiçbir kurulum adımı okunamadığı için ilerleme gösterilmiyor. Bu, kurulumun bittiği anlamına gelmez.',
  'Why this step': 'Bu adım neden var',
  'Open this step': 'Bu adımı açın',
  'Back': 'Geri',
  'Next': 'İleri',
  'Skip this step': 'Bu adımı atla',
  'Finish': 'Bitir',
  'Refresh progress': 'İlerlemeyi yenile',
  'Skipping only moves you on. Your setup stays as it is.': 'Atlamak yalnızca sizi ilerletir. Kurulumunuz olduğu gibi kalır.',
  'You reached the last step. Steps you skipped stay open, and you can come back to this guide at any time.': 'Son adıma geldiniz. Atladığınız adımlar açık kalır ve bu rehbere istediğiniz zaman dönebilirsiniz.',
  'What to expect': 'Neler beklemeli',
  'This step could not be read just now, so it is not counted. Refresh the progress to try again.': 'Bu adım şu anda okunamadı, bu yüzden sayılmadı. Yeniden denemek için ilerlemeyi yenileyin.',
  'Only an owner or admin can read this step, so it is not counted for your role.': 'Bu adımı yalnızca sahip veya yönetici okuyabilir, bu yüzden rolünüz için sayılmaz.',
  'This step is not available in this setup, so it is not counted.': 'Bu adım bu kurulumda kullanılamıyor, bu yüzden sayılmaz.',
  'Every report is read against your target country, languages and business goal, so they come first.': 'Her rapor hedef ülkenize, dillerinize ve işletme hedefinize göre okunur; bu yüzden önce onlar gelir.',
  'Verification shows that you control this website. A Search Console connection does not replace it.': 'Doğrulama, bu web sitesini sizin yönettiğinizi gösterir. Search Console bağlantısı bunun yerine geçmez.',
  'Search Console data shows how people already find you. Importing it reads your own exports and changes nothing on your site.': 'Search Console verileri insanların sizi zaten nasıl bulduğunu gösterir. İçe aktarma kendi dışa aktarmalarınızı okur ve sitenizde hiçbir şeyi değiştirmez.',
  'The first audit crawls a bounded number of pages of your own site and lists what to fix first.': 'İlk denetim kendi sitenizin sınırlı sayıda sayfasını tarar ve önce neyi düzeltmeniz gerektiğini listeler.',
  'Tracked keywords are the search terms whose positions are followed over time.': 'İzlenen anahtar kelimeler, sıraları zaman içinde takip edilen arama terimleridir.',
  'Suggested competitors are sites that repeat in the results of your tracked keywords. You decide which ones to add.': 'Önerilen rakipler, izlenen anahtar kelimelerinizin sonuçlarında tekrar eden sitelerdir. Hangilerini ekleyeceğinize siz karar verirsiniz.',
  'Importing Search Console data re-checks one by one, up to 20 checks of about 5 seconds each, so it can take close to two minutes. Keep that page open until it says it has finished.': 'Search Console verilerini içe aktarma kontrolleri tek tek yeniden yapar; her biri yaklaşık 5 saniye süren en fazla 20 kontrol olduğundan iki dakikaya yakın sürebilir. O sayfa bittiğini söyleyene kadar açık kalsın.',
  'A crawl runs in the background and can take several minutes. You can leave that page and come back: this step turns to done once a crawl has finished.': 'Tarama arka planda çalışır ve birkaç dakika sürebilir. O sayfadan ayrılıp geri dönebilirsiniz: bir tarama bittiğinde bu adım tamamlandı olur.',
  'The optional AI same-business check usually takes about a minute. It uses one AI unit only when you run it, and nothing is added without your choice.': 'İsteğe bağlı yapay zekâ aynı iş kolu kontrolü genellikle yaklaşık bir dakika sürer. Bir yapay zekâ birimini yalnızca siz çalıştırdığınızda kullanır ve sizin seçiminiz olmadan hiçbir şey eklenmez.',
};

/** C06.5b: a guided walk through the six C06.5a setup facts. It only reads and links; it never starts work or changes setup. */
@Component({
  selector: 'app-setup-wizard',
  imports: [RouterLink],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="setup-wizard-title">
      <h1 id="setup-wizard-title">{{ t("Guided setup") }}</h1>
      @if (name()) { <p class="wiz-project"><span lang="">{{ name() }}</span></p> }
      <p class="page-context-links"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Project evidence") }}</a></p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading the guided setup.") }}</p> }
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (steps().length) {
        <p>{{ t("Walk through the six setup steps one at a time. Skipping a step here only moves you on: it never changes your setup, and nothing starts until you run it on that step’s own screen.") }}</p>
        @if (counts().total) {
          <p class="wiz-count"><strong>{{ counts().done }} {{ t("of") }} {{ counts().total }}</strong> {{ t("steps done") }}</p>
          <progress class="wiz-bar" [value]="counts().done" [max]="counts().total" [attr.aria-label]="t('Setup progress')"></progress>
        } @else {
          <p class="wiz-note">{{ t("No setup step could be read, so no progress is shown. This is not a finished setup.") }}</p>
        }
        <nav [attr.aria-label]="t('Setup steps')">
          <ol class="wiz-nav">
            @for (item of steps(); track item.id; let position = $index) {
              <li>
                <button type="button" class="wiz-nav-button" [class.is-current]="position === index()"
                        [attr.aria-current]="position === index() ? 'step' : null" (click)="go(position)">
                  <span class="wiz-number">{{ position + 1 }}</span>
                  <span>{{ t(TITLES[item.id]) }}</span>
                  <span [class]="'status-pill ' + pillClass(item.state)">{{ t(PILLS[item.state]) }}</span>
                </button>
              </li>
            }
          </ol>
        </nav>
        @if (current(); as step) {
          <article class="card wiz-step" aria-labelledby="setup-step-title">
            <p class="wiz-position">{{ t("Step") }} {{ index() + 1 }} {{ t("of") }} {{ steps().length }}</p>
            <h2 id="setup-step-title" tabindex="-1">{{ t(TITLES[step.id]) }}</h2>
            <p><span [class]="'status-pill ' + pillClass(step.state)">{{ t(PILLS[step.state]) }}</span></p>
            <h3>{{ t("Why this step") }}</h3>
            <p>{{ t(WHY[step.id]) }}</p>
            <p class="wiz-note">{{ t(HINTS[step.id]) }}</p>
            @if (stateNote(step.state); as note) { <p class="wiz-note" role="status">{{ t(note) }}</p> }
            @if (slow(step.id); as slowText) {
              <h3>{{ t("What to expect") }}</h3>
              <p>{{ t(slowText) }}</p>
            }
            <p><a class="secondary-button" [routerLink]="['/app', ROUTES[step.id], organizationId, projectId]">{{ t("Open this step") }}</a></p>
            <div class="wiz-actions">
              <button type="button" class="secondary-button" [disabled]="index() === 0" (click)="go(index() - 1)">{{ t("Back") }}</button>
              @if (index() < steps().length - 1) {
                <button type="button" [class.secondary-button]="step.state !== 'done'" (click)="go(index() + 1)">{{ t(step.state === 'done' ? 'Next' : 'Skip this step') }}</button>
              } @else {
                <a class="secondary-button" [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Finish") }}</a>
              }
              <button type="button" class="secondary-button" [disabled]="loading()" (click)="load()">{{ t("Refresh progress") }}</button>
            </div>
            @if (index() === steps().length - 1) { <p class="wiz-note">{{ t("You reached the last step. Steps you skipped stay open, and you can come back to this guide at any time.") }}</p> }
            @else if (step.state !== 'done') { <p class="wiz-note">{{ t("Skipping only moves you on. Your setup stays as it is.") }}</p> }
          </article>
        }
      }
    </section>
  `,
  styles: `
    .wiz-project, .wiz-count, .wiz-note, .wiz-position { margin: 0; }
    .wiz-project { color: var(--color-text-muted); }
    .wiz-note, .wiz-position { color: var(--color-text-muted); font-size: var(--text-sm); }
    .wiz-bar { width: 100%; height: 0.6rem; margin-block: var(--space-2) var(--space-4); accent-color: var(--color-accent); }
    .wiz-nav { display: grid; gap: var(--space-2); margin: 0 0 var(--space-6); padding: 0; list-style: none; }
    .wiz-nav-button { display: grid; grid-template-columns: max-content 1fr max-content; align-items: center; gap: var(--space-3); width: 100%;
      padding: var(--space-2) var(--space-3); text-align: start; border: 1px solid var(--color-border); border-radius: var(--radius-md);
      background: var(--color-surface); color: var(--color-text); }
    .wiz-nav-button.is-current { border-color: var(--color-accent-border); background: var(--color-surface-muted); font-weight: var(--weight-semibold); }
    .wiz-number { display: inline-grid; place-items: center; width: 1.75rem; height: 1.75rem; border-radius: 50%; border: 1px solid var(--color-border-strong); }
    .wiz-step { display: grid; gap: var(--space-3); }
    .wiz-step > * { margin: 0; }
    .wiz-step h2 { font-size: var(--text-lg); }
    .wiz-step h2:focus { outline: none; }
    .wiz-step h2:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 3px; }
    .wiz-step h3 { font-size: var(--text-base); }
    .wiz-actions { display: flex; flex-wrap: wrap; gap: var(--space-3); }
    @media (max-width: 30rem) { .wiz-nav-button { grid-template-columns: max-content 1fr; } .wiz-nav-button .status-pill { grid-column: 2; justify-self: start; } }
  `,
})
export class SetupWizard implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText({ ...setupTurkish, ...wizardTurkish }, text) : text; }
  readonly TITLES = TITLES; readonly HINTS = HINTS; readonly ROUTES = ROUTES; readonly PILLS = PILLS; readonly WHY = WHY;
  organizationId = 0; projectId = 0; private generation = 0;
  readonly loading = signal(true); readonly error = signal(''); readonly name = signal('');
  readonly steps = signal<SetupStep[]>([]); readonly index = signal(0);
  readonly current = computed(() => this.steps()[this.index()] ?? null);
  readonly counts = computed(() => setupCounts(this.steps()));

  constructor(private readonly route: ActivatedRoute, private readonly api: AccountApi, private readonly destroy: DestroyRef,
              private readonly host: ElementRef<HTMLElement>, title: Title) {
    effect(() => title.setTitle(`${this.t('Guided setup')} — OrganicSEOOps`));
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId')); this.projectId = Number(params.get('projectId'));
      this.index.set(0); this.steps.set([]); this.name.set(''); void this.load();
    });
    this.destroy.onDestroy(() => ++this.generation);
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  pillClass(state: SetupStepState) { return state === 'done' ? 'is-success' : state === 'missing' ? '' : 'is-warning'; }
  stateNote(state: SetupStepState) { return STATE_NOTE[state] ?? ''; }
  slow(id: SetupStepId) { return SLOW[id] ?? ''; }

  /** Moving between steps is a view change only: nothing is stored and nothing is requested. */
  go(position: number) {
    if (position < 0 || position >= this.steps().length) return;
    this.index.set(position);
    setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>('#setup-step-title')?.focus());
  }

  async load() {
    const generation = ++this.generation;
    this.loading.set(true); this.error.set('');
    if (!(Number.isSafeInteger(this.organizationId) && this.organizationId > 0 && Number.isSafeInteger(this.projectId) && this.projectId > 0)) {
      this.steps.set([]); this.name.set(''); this.loading.set(false);
      this.error.set('The guided setup is unavailable or access was revoked.'); return;
    }
    try {
      const onboarding = await this.api.projectOnboarding(this.organizationId, this.projectId);
      if (generation !== this.generation) return;
      const details = onboarding.body['project'] as Record<string, unknown> | undefined;
      if (onboarding.status !== 200 || details?.['id'] !== this.projectId || details['organization_id'] !== this.organizationId
          || typeof details['name'] !== 'string') throw new Error();
      // Each read fails on its own: a failed one is "unavailable", never a missing step.
      const raw = async (call: () => Promise<SetupRaw>): Promise<SetupRaw> => { try { return await call(); } catch { return null; } };
      const [sources, audit, rank, verifications] = await Promise.all([
        raw(() => this.api.projectSources(this.organizationId, this.projectId)),
        raw(() => this.api.firstProjectAudit(this.organizationId, this.projectId)),
        raw(() => this.api.projectRankTracking(this.organizationId, this.projectId)),
        canReadVerifications(details['role']) ? raw(() => this.api.originVerifications(this.organizationId, this.projectId))
          : Promise.resolve('skipped' as const),
      ]);
      if (generation !== this.generation) return;
      this.name.set(details['name']);
      this.steps.set(buildSetupSteps({ project: this.projectId, onboarding, sources, audit, rank, verifications }));
    } catch {
      if (generation === this.generation) {
        this.steps.set([]); this.name.set(''); this.error.set('The guided setup is unavailable or access was revoked.');
      }
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }
}
