import { reviewedText } from '../translation-review';
import { Component, DestroyRef, OnInit, computed, effect, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage, isProductLanguageResult } from '../product-language';
import { TrackSuggestion, readTrackSuggestion } from './keyword-handoff';
import { MethodNoticeBanner } from './method-notice';
import { RankTrackingAlerts } from './rank-tracking-alerts';
import { RankTrackingCampaign } from './rank-tracking-campaign';
import { RankTrackingHistory } from './rank-tracking-history';
import { RankTrackingImport } from './rank-tracking-import';
import { RankTrackingKeywords } from './rank-tracking-keywords';
import { RankTrackingMetrics } from './rank-tracking-metrics';
import { RankTrackingTitleRewrites } from './rank-tracking-title-rewrites';
import { RankTrackingVolatility } from './rank-tracking-volatility';
import { UsageForecast } from './usage-forecast';
import { urlChoice, urlId, viewQuery, writeView } from './url-state';

export type Actor = 'you' | 'another_member' | null;
export type Campaign = { cadence: string; interval_days: number; monthly_budget_usd: string; reserved_this_month_usd: string;
  stop_reason: string | null; enabled: boolean; enabled_by: Actor; enabled_at: string | null; created_by: Actor; updated_at: string };
export type TrackedKeyword = { keyword_id: number; keyword: string; location_code: number; language_code: string; device: string;
  tags: string[]; target_url: string | null; market_supported: boolean | null; created_by: Actor; created_at: string };
export type Markets = { locations: Record<string, string>; languages: Record<string, string> };
export type Limits = { max_keywords: number; max_tags: number; max_tag_length: number; cadences: string[]; devices: string[];
  max_monthly_budget_usd: string; max_bulk_rows: number; max_gsc_candidates: number };
export type Settings = { campaign: Campaign | null; keywords: TrackedKeyword[]; provider_available: boolean; markets: Markets | null; limits: Limits };
/** C23.1d: the child views kept in the address. Never the tag filter: a tag is customer text. */
type RankLinks = { overview_device: string | null; volatility_device: string | null; history: number | null; serp: number | null };
const LINK_KEYS = ['overview_device', 'volatility_device', 'history', 'serp'] as const;
/** `rank_tracking.DEVICES`; a child still checks a linked device against the served `limits.devices`. */
const LINK_DEVICES = ['desktop', 'mobile'];

@Component({
  selector: 'app-project-rank-tracking',
  imports: [RouterLink, RankTrackingCampaign, UsageForecast, RankTrackingMetrics, RankTrackingVolatility, RankTrackingTitleRewrites, RankTrackingHistory, RankTrackingAlerts, RankTrackingKeywords, RankTrackingImport, MethodNoticeBanner],
  template: `
    <section class="workspace-panel" [attr.lang]="uiLanguage()" aria-labelledby="rt-title">
      <header class="page-header">
        <p class="back-link"><a [routerLink]="['/app/dashboard', organizationId, projectId]">{{ t("Return to project dashboard") }}</a></p>
        <span class="eyebrow">{{ t("Market research") }}</span>
        <h1 id="rt-title" tabindex="-1">{{ t("Rank tracking") }}</h1>
        <p class="lead">{{ t("Track chosen keywords with repeated paid search result samples on a schedule you set, under a monthly budget cap. Each sample is the returned top 10 for one market and device, not a universal rank.") }}</p>
      </header>
      <app-method-notice segment="rank-tracking" [language]="uiLanguage()" />
      @if (error()) { <p role="alert">{{ t(error()) }}</p> }
      @if (loading()) {
        <div class="stack" aria-hidden="true"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-text"></span><span class="skeleton skeleton-short"></span></div>
        <p role="status" class="is-loading">{{ t("Loading rank tracking for this project.") }}</p>
      }
      @if (settings(); as data) {
        @if (!data.provider_available) {
          <p class="alert">{{ t("Search result collection is not available on this platform right now, so no sample is requested and costs cannot be estimated. You can still prepare keywords; they are checked against the reviewed markets once collection is available.") }}</p>
        }
        <app-rank-tracking-campaign [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
          [canManage]="canManage()" [campaign]="data.campaign" [limits]="data.limits" [keywordCount]="data.keywords.length"
          (changed)="reload()" />
        @if (canManage()) {
          <app-usage-forecast [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()" />
        }
        <app-rank-tracking-metrics [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
          [keywords]="data.keywords" [markets]="data.markets" [limits]="data.limits"
          [linkedDevice]="links().overview_device" [linkedSerp]="links().serp"
          (devicePicked)="pick({ overview_device: $event })" (serpPicked)="pick({ serp: $event })" />
        <app-rank-tracking-volatility [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
          [keywords]="data.keywords" [markets]="data.markets" [limits]="data.limits"
          [linkedDevice]="links().volatility_device" (devicePicked)="pick({ volatility_device: $event })" />
        <app-rank-tracking-title-rewrites [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
          [keywords]="data.keywords" [markets]="data.markets" />
        <app-rank-tracking-history [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
          [keywords]="data.keywords" [markets]="data.markets" (changed)="reload()"
          [linked]="links().history" (picked)="pick({ history: $event })" />
        <app-rank-tracking-alerts [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
          [keywords]="data.keywords" [markets]="data.markets" />
        <app-rank-tracking-keywords [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
          [canManage]="canManage()" [keywords]="data.keywords" [markets]="data.markets" [limits]="data.limits"
          [suggestion]="suggestion()" (changed)="reload()" />
        @if (canManage()) {
          <app-rank-tracking-import [organizationId]="organizationId" [projectId]="projectId" [language]="uiLanguage()"
            [keywords]="data.keywords" [markets]="data.markets" [limits]="data.limits" (changed)="reload()" />
        }
      }
    </section>
  `,
})
export class ProjectRankTracking implements OnInit {
  readonly productLanguage = signal<'en' | 'tr'>('en');
  readonly uiLanguage = computed(() => draftProductLanguage(this.productLanguage()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(rankTrackingTurkish, text) : text; }
  organizationId = 0;
  projectId = 0;
  private generation = 0;
  readonly loading = signal(false);
  readonly error = signal('');
  readonly settings = signal<Settings | null>(null);
  readonly role = signal('');
  /** C13.3c: keywords from a keyword cluster; they only prefill the add form. */
  readonly suggestion = signal<TrackSuggestion | null>(null);
  readonly canManage = computed(() => ['owner', 'admin'].includes(this.role()));
  /**
   * C23.1d: the children's view choices. The page is the only writer of their keys, so one address write always carries
   * all four. Read once when the project param arrives; each child applies its value on its first list and corrects one
   * it cannot show. D435: a linked history keyword is also read, as a pick would (a stored-sample GET, no provider call).
   */
  readonly links = signal<RankLinks>({ overview_device: null, volatility_device: null, history: null, serp: null });

  constructor(private readonly route: ActivatedRoute, private readonly router: Router, private readonly api: AccountApi,
              private readonly destroy: DestroyRef, title: Title) {
    effect(() => title.setTitle(`${this.t('Rank tracking')} — OrganicSEOOps`));
  }

  ngOnInit() {
    void this.loadProductLanguage();
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroy)).subscribe((params) => {
      this.organizationId = Number(params.get('organizationId'));
      this.projectId = Number(params.get('projectId'));
      this.settings.set(null); this.role.set('');
      const query = this.route.snapshot.queryParamMap;
      this.suggestion.set(readTrackSuggestion(query));
      const device = (key: string) => urlChoice(query, key, LINK_DEVICES, '') || null;
      this.links.set({ overview_device: device('overview_device'), volatility_device: device('volatility_device'),
        history: urlId(query, 'history'), serp: urlId(query, 'serp') });
      void this.load();
    });
  }

  /** A child's choice, or its correction of a linked value it could not show; the address changes only when a key does. */
  pick(change: Partial<RankLinks>) {
    const current = this.links(), next = { ...current, ...change };
    if (LINK_KEYS.every((key) => next[key] === current[key])) return;
    this.links.set(next);
    writeView(this.router, viewQuery({ ...next }), this.destroy);
  }

  private async loadProductLanguage() {
    try {
      const result = await this.api.productLanguage();
      if (!this.destroy.destroyed && result.status === 200 && isProductLanguageResult(result.body)) this.productLanguage.set(result.body['language']);
    } catch { /* Keep English when the private preference is unavailable. */ }
  }

  /** A child saved something: read the settings again in place, keeping the page on screen. */
  reload() { void this.load(true); }

  async load(inPlace = false) {
    const generation = ++this.generation, organization = this.organizationId, project = this.projectId;
    this.error.set('');
    if (![organization, project].every((id) => Number.isSafeInteger(id) && id > 0)) { this.error.set('Choose a valid organization and project.'); return; }
    if (!inPlace) { this.settings.set(null); this.loading.set(true); }
    try {
      const [result, organizations] = await Promise.allSettled([this.api.projectRankTracking(organization, project), this.api.organizations()]);
      if (generation !== this.generation) return;
      const data = result.status === 'fulfilled' && result.value.status === 200 ? readSettings(result.value.body, project) : null;
      if (!data) throw new Error();
      if (organizations.status === 'fulfilled' && organizations.value.status === 200 && Array.isArray(organizations.value.body['organizations'])) {
        const row = (organizations.value.body['organizations'] as Record<string, unknown>[]).find((item) => item?.['id'] === organization);
        this.role.set(row && row['is_suspended'] !== true && typeof row['role'] === 'string' ? row['role'] : '');
      }
      this.settings.set(data);
    } catch {
      if (generation === this.generation) { this.settings.set(null); this.error.set('Rank tracking is unavailable for this project.'); }
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }
}

const ACTORS: unknown[] = ['you', 'another_member', null];
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string' && item !== '');
const isMoney = (value: unknown): value is string => typeof value === 'string' && /^\d{1,7}(?:\.\d{1,6})?$/.test(value);
const isLabels = (value: unknown) => isRecord(value) && Object.keys(value).length <= 1000 && Object.values(value).every((item) => typeof item === 'string');

function isCampaign(value: unknown): value is Campaign {
  return isRecord(value) && typeof value['cadence'] === 'string' && isId(value['interval_days']) && isMoney(value['monthly_budget_usd'])
    && isMoney(value['reserved_this_month_usd']) && (value['stop_reason'] === null || typeof value['stop_reason'] === 'string')
    && typeof value['enabled'] === 'boolean' && ACTORS.includes(value['enabled_by']) && ACTORS.includes(value['created_by'])
    && (value['enabled_at'] === null || typeof value['enabled_at'] === 'string') && typeof value['updated_at'] === 'string';
}

function isKeyword(value: unknown): value is TrackedKeyword {
  return isRecord(value) && isId(value['keyword_id']) && typeof value['keyword'] === 'string' && value['keyword'] !== ''
    && isId(value['location_code']) && typeof value['language_code'] === 'string' && typeof value['device'] === 'string'
    && isNames(value['tags']) && (value['target_url'] === null || typeof value['target_url'] === 'string')
    && [true, false, null].includes(value['market_supported'] as boolean | null) && ACTORS.includes(value['created_by'])
    && typeof value['created_at'] === 'string';
}

function readLimits(value: unknown): Limits | null {
  if (!isRecord(value) || !['max_keywords', 'max_tags', 'max_tag_length', 'max_bulk_rows', 'max_gsc_candidates'].every((key) => isId(value[key]))
    || !isNames(value['cadences']) || !(value['cadences'] as string[]).length || !isNames(value['devices']) || !(value['devices'] as string[]).length
    || !isMoney(value['max_monthly_budget_usd'])) return null;
  return value as unknown as Limits;
}

/** The settings read for this project; anything malformed is rejected whole rather than shown half-true. */
export function readSettings(body: Record<string, unknown>, project: number): Settings | null {
  const limits = readLimits(body['limits']), campaign = body['campaign'], keywords = body['keywords'], markets = body['markets'];
  const available = body['provider_available'];
  if (body['project_id'] !== project || !limits || typeof available !== 'boolean' || (campaign !== null && !isCampaign(campaign))
    || !Array.isArray(keywords) || keywords.length > limits.max_keywords || !keywords.every(isKeyword)
    || new Set(keywords.map((item) => item.keyword_id)).size !== keywords.length) return null;
  // Markets are served exactly when collection is available.
  if (available ? !(isRecord(markets) && isLabels(markets['locations']) && isLabels(markets['languages'])) : markets !== null) return null;
  return { campaign: campaign as Campaign | null, keywords, provider_available: available, markets: markets as Markets | null, limits };
}

export const rankTrackingTurkish: Readonly<Record<string, string>> = {
  'Return to project dashboard': 'Proje panosuna dön',
  'Market research': 'Pazar araştırması',
  'Rank tracking': 'Sıralama takibi',
  'Track chosen keywords with repeated paid search result samples on a schedule you set, under a monthly budget cap. Each sample is the returned top 10 for one market and device, not a universal rank.': 'Seçtiğiniz anahtar kelimeleri, belirlediğiniz bir takvimde ve aylık bütçe üst sınırı altında, tekrarlanan ücretli arama sonucu örnekleriyle takip edin. Her örnek, tek bir pazar ve cihaz için dönen ilk 10 sonuçtur; evrensel bir sıralama değildir.',
  'Loading rank tracking for this project.': 'Bu projenin sıralama takibi yükleniyor.',
  'Search result collection is not available on this platform right now, so no sample is requested and costs cannot be estimated. You can still prepare keywords; they are checked against the reviewed markets once collection is available.': 'Arama sonucu toplama şu anda bu platformda kullanılamıyor; bu yüzden örnek istenmiyor ve maliyet tahmin edilemiyor. Anahtar kelimeleri yine de hazırlayabilirsiniz; toplama kullanılabilir olduğunda incelenmiş pazarlara göre kontrol edilirler.',
  'Choose a valid organization and project.': 'Geçerli bir kuruluş ve proje seçin.',
  'Rank tracking is unavailable for this project.': 'Bu proje için sıralama takibi kullanılamıyor.',
};
