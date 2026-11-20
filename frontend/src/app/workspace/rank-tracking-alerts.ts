import { reviewedText } from '../translation-review';
import { Component, DestroyRef, effect, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccountApi } from '../account/account-api';
import type { Markets, TrackedKeyword } from './project-rank-tracking';

/** C03.6e `rank_alert_source.recent_alerts`: the digest's alert conditions over the last 30 days of stored samples. */
export type RankAlert = { observation_id: number; keyword_id: number; kind: string; period_start: string; recorded_at: string;
  position: number | null; previous_observation_id: number | null; previous_period_start: string | null; previous_position: number | null;
  target_position: number | null; landing_variant_of_target: boolean | null; keyword: string; location_code: number; language_code: string;
  device: string; landing_url: string | null; target_url: string | null };
export type RecentAlerts = { window_days: number; window_start: string; window_end: string; counts: Record<string, number>;
  alerts: RankAlert[]; alerts_total: number; has_more: boolean; candidates_truncated: boolean; max_alerts: number; max_candidates: number };

export const ALERT_KINDS: Record<string, string> = {
  lost: 'Fell out of the returned top 10',
  outranked: 'Another of our URLs ranked best',
};
const DEVICES: Record<string, string> = { desktop: 'Desktop', mobile: 'Mobile' };

@Component({
  selector: 'app-rank-tracking-alerts',
  imports: [RouterLink],
  template: `
    <section class="rta" aria-labelledby="rta-title">
      <h2 id="rta-title" tabindex="-1">{{ t("Recent rank alerts") }}</h2>
      <p class="muted">{{ t("Changes in the stored samples that the optional daily digest reports. This list is read from the samples, not a record of mail sent, and nothing is requested to show it.") }}</p>
      @if (!keywords().length) {
        <p class="rta-empty">{{ t("No keyword is tracked yet, so there are no rank alerts.") }}</p>
      } @else {
        @if (error()) { <p role="alert">{{ t(error()) }}</p> }
        @if (loading()) { <p role="status" class="is-loading">{{ t("Loading recent rank alerts.") }}</p> }
        @if (data(); as d) {
          <p class="muted">{{ fill("Samples recorded in the last {days} days: {start} – {end}.", { days: d.window_days, start: day(d.window_start), end: day(d.window_end) }) }}</p>
          <ul class="rta-counts" [attr.aria-label]="t('Alerts by kind')">
            @for (kind of kinds; track kind) {
              <li><span class="rta-count">{{ d.candidates_truncated ? fill("at least {count}", { count: d.counts[kind] ?? 0 }) : (d.counts[kind] ?? 0) }}</span>&ngsp;<span>{{ t(kindLabel(kind)) }}</span></li>
            }
          </ul>
          @if (d.candidates_truncated) {
            <p class="rta-note">{{ fill("Only the newest {count} samples were read, so older days in the window were not read. The counts cover those samples only.", { count: d.max_candidates }) }}</p>
          }
          @if (d.has_more) {
            <p class="rta-note">{{ fill(d.candidates_truncated ? "Showing the newest {shown} of at least {total} alerts." : "Showing the newest {shown} of {total} alerts.", { shown: d.alerts.length, total: d.alerts_total }) }}</p>
          }
          @if (!d.alerts_total && !d.candidates_truncated) {
            <p class="rta-empty">{{ fill("No keyword fell out of the returned top 10 or was outranked by another of our URLs in the stored samples of the last {days} days.", { days: d.window_days }) }}</p>
          } @else if (!d.alerts.length && d.alerts_total) {
            <p class="rta-empty">{{ t("The keywords of these alerts are no longer tracked.") }}</p>
          }
          @if (d.alerts.length) {
            <ul class="rta-list">
              @for (alert of d.alerts; track alert.observation_id) {
                <li class="rta-item">
                  <p class="rta-head"><span class="badge" [class.rta-lost]="alert.kind === 'lost'">{{ t(kindLabel(alert.kind)) }}</span>
                    <strong class="rta-keyword" lang="">{{ alert.keyword }}</strong>
                    <span class="rta-sub">{{ marketText(alert) }} · {{ t(deviceLabel(alert.device)) }}</span></p>
                  @if (alert.kind === 'lost') {
                    <p>{{ t("Not observed in the returned top 10 of this sample. That is not the same as unranked: samples stop at position 10.") }}
                      @if (alert.previous_position !== null) { {{ fill("Previous position: {position}.", { position: alert.previous_position }) }} }</p>
                  } @else if (alert.kind === 'outranked') {
                    <p>{{ t("Another of our URLs ranked best instead of the target page.") }}
                      @if (alert.position !== null) { {{ fill("Our best position: {position}.", { position: alert.position }) }} }
                      {{ alert.target_position === null ? t("Target page not in the returned top 10.") : fill("Target page position: {position}.", { position: alert.target_position }) }}</p>
                    <dl class="rta-urls">
                      <dt>{{ t("Best URL") }}</dt><dd>@if (alert.landing_url) { <span lang="">{{ alert.landing_url }}</span> } @else { — }</dd>
                      <dt>{{ t("Target page") }}</dt><dd>@if (alert.target_url) { <span lang="">{{ alert.target_url }}</span> } @else { — }</dd>
                    </dl>
                    @if (alert.landing_variant_of_target) {
                      <p class="rta-flag">{{ t("The best URL differs from the target only by host, scheme or a trailing slash. Search engines index those as separate URLs: a canonicalization signal.") }}</p>
                    }
                    @if (alert.previous_observation_id === null) { <p class="rta-sub">{{ t("First sample of this keyword, so there is no earlier one to compare.") }}</p> }
                  } @else {
                    <p>{{ t("A rank change this page does not describe yet.") }}</p>
                  }
                  <p class="rta-sub">{{ fill("Period from {period}, recorded {recorded}.", { period: day(alert.period_start), recorded: day(alert.recorded_at) }) }}
                    @if (alert.previous_period_start) { {{ fill("Compared with the period from {period}.", { period: day(alert.previous_period_start) }) }} }</p>
                </li>
              }
            </ul>
          }
          <p class="muted">{{ t("Whether these conditions reach you by email is set in the daily digest preference on the") }}
            <a [routerLink]="['/app/reports', organizationId(), projectId()]">{{ t("Reports page") }}</a>.</p>
        }
      }
    </section>`,
  styles: `
    .rta { display: grid; gap: var(--space-3); margin-bottom: var(--space-6); } .rta > * { margin: 0; }
    .rta-counts { display: flex; flex-wrap: wrap; gap: var(--space-3); list-style: none; padding: 0; margin: 0; }
    .rta-counts li { display: grid; flex: 1 1 12rem; padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); }
    .rta-count { font-size: var(--text-xl); font-weight: 600; }
    .rta-list { display: grid; gap: var(--space-2); list-style: none; padding: 0; margin: 0; }
    .rta-item { display: grid; gap: var(--space-1); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rta-item p, .rta-urls { margin: 0; }
    .rta-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); }
    .rta-keyword, .rta-urls dd { overflow-wrap: anywhere; } .rta-urls dd { margin: 0 0 var(--space-1); }
    .rta-urls dt { color: var(--color-text-muted); font-size: var(--text-xs); }
    .rta-sub { color: var(--color-text-muted); font-size: var(--text-xs); }
    .rta-lost { font-weight: 600; }
  `,
})
export class RankTrackingAlerts {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly keywords = input<TrackedKeyword[]>([]);
  readonly markets = input<Markets | null>(null);
  readonly kinds = Object.keys(ALERT_KINDS);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly data = signal<RecentAlerts | null>(null);
  private generation = 0;

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef) {
    // A keyword added, edited or removed can change which alerts exist, so read again.
    effect(() => {
      this.keywords(); this.projectId(); this.organizationId();
      untracked(() => void this.load());
    });
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(alertsTurkish, text) : text; }
  /** Translates a sentence first, then fills its `{name}` slots. */
  fill(text: string, values: Record<string, string | number>) {
    return Object.entries(values).reduce((result, [key, value]) => result.replace(`{${key}}`, this.count(value)), this.t(text));
  }

  async load() {
    const generation = ++this.generation, project = this.projectId();
    this.error.set('');
    if (!this.keywords().length) { this.data.set(null); this.loading.set(false); return; }
    this.loading.set(true);
    try {
      const result = await this.api.projectRankTrackingAlerts(this.organizationId(), project);
      if (generation !== this.generation || this.destroy.destroyed) return;
      const data = result.status === 200 ? readAlerts(result.body, project) : null;
      if (!data) throw new Error();
      this.data.set(data);
    } catch {
      if (generation === this.generation) { this.data.set(null); this.error.set('Recent rank alerts are unavailable right now.'); }
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  kindLabel(kind: string) { return ALERT_KINDS[kind] ?? 'Rank alert'; }
  deviceLabel(value: string) { return DEVICES[value] ?? value; }
  marketText(alert: RankAlert) {
    const markets = this.markets();
    const location = markets?.locations[String(alert.location_code)], language = markets?.languages[alert.language_code];
    return `${location ?? `${this.t('location')} ${alert.location_code}`} · ${language ?? alert.language_code}`;
  }
  private locale() { return this.language() === 'tr' ? 'tr-TR' : 'en-GB'; }
  private count(value: string | number) { return typeof value === 'number' ? new Intl.NumberFormat(this.locale()).format(value) : value; }
  day(value: string) {
    const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isText = (value: unknown): value is string => typeof value === 'string';
const orNull = (value: unknown, check: (item: unknown) => boolean) => value === null || check(value);
const isPosition = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 100;

function isAlert(value: unknown): value is RankAlert {
  return isRecord(value) && isId(value['observation_id']) && isId(value['keyword_id']) && isText(value['kind'])
    && isText(value['period_start']) && isText(value['recorded_at']) && orNull(value['position'], isPosition)
    && orNull(value['previous_observation_id'], isId) && orNull(value['previous_period_start'], isText)
    && orNull(value['previous_position'], isPosition) && orNull(value['target_position'], isPosition)
    && [true, false, null].includes(value['landing_variant_of_target'] as boolean | null)
    && isText(value['keyword']) && Number.isSafeInteger(value['location_code']) && isText(value['language_code'])
    && isText(value['device']) && orNull(value['landing_url'], isText) && orNull(value['target_url'], isText);
}

/** The recent alerts of this project; a malformed body is rejected whole. Fewer rows than the total may be served
 * (a keyword deleted between the two reads), and an unknown kind is tolerated with a generic label. */
export function readAlerts(body: Record<string, unknown>, project: number): RecentAlerts | null {
  const counts = body['counts'], alerts = body['alerts'];
  if (body['project_id'] !== project || body['method_version'] !== 'rank-alerts-recent-v1' || !isId(body['window_days'])
    || !isText(body['window_start']) || !isText(body['window_end']) || !isRecord(counts) || !Object.values(counts).every(isCount)
    || !Array.isArray(alerts) || !alerts.every(isAlert) || !isCount(body['alerts_total']) || typeof body['has_more'] !== 'boolean'
    || typeof body['candidates_truncated'] !== 'boolean' || !isId(body['max_alerts']) || !isId(body['max_candidates'])
    || alerts.length > (body['max_alerts'] as number) || alerts.length > (body['alerts_total'] as number)) return null;
  return body as unknown as RecentAlerts;
}

export const alertsTurkish: Readonly<Record<string, string>> = {
  'Recent rank alerts': 'Son sıralama uyarıları',
  'Changes in the stored samples that the optional daily digest reports. This list is read from the samples, not a record of mail sent, and nothing is requested to show it.': 'İsteğe bağlı günlük özetin bildirdiği, kayıtlı örneklerdeki değişiklikler. Bu liste örneklerden okunur; gönderilen e-postaların kaydı değildir ve bunu göstermek için hiçbir istek yapılmaz.',
  'No keyword is tracked yet, so there are no rank alerts.': 'Henüz takip edilen anahtar kelime yok; bu yüzden sıralama uyarısı da yok.',
  'Loading recent rank alerts.': 'Son sıralama uyarıları yükleniyor.',
  'Recent rank alerts are unavailable right now.': 'Son sıralama uyarıları şu anda kullanılamıyor.',
  'Samples recorded in the last {days} days: {start} – {end}.': 'Son {days} günde kaydedilen örnekler: {start} – {end}.',
  'Alerts by kind': 'Türe göre uyarılar',
  'at least {count}': 'en az {count}',
  'Fell out of the returned top 10': 'Dönen ilk 10’dan düştü',
  'Another of our URLs ranked best': 'Başka bir URL’miz en iyi sırada',
  'Rank alert': 'Sıralama uyarısı',
  'Only the newest {count} samples were read, so older days in the window were not read. The counts cover those samples only.': 'Yalnızca en yeni {count} örnek okundu; bu yüzden aralıktaki daha eski günler okunmadı. Sayılar yalnızca bu örnekleri kapsar.',
  'Showing the newest {shown} of {total} alerts.': '{total} uyarının en yeni {shown} tanesi gösteriliyor.',
  'Showing the newest {shown} of at least {total} alerts.': 'En az {total} uyarının en yeni {shown} tanesi gösteriliyor.',
  'No keyword fell out of the returned top 10 or was outranked by another of our URLs in the stored samples of the last {days} days.': 'Son {days} günün kayıtlı örneklerinde hiçbir anahtar kelime dönen ilk 10’dan düşmedi ya da başka bir URL’mizin gerisinde kalmadı.',
  'The keywords of these alerts are no longer tracked.': 'Bu uyarıların anahtar kelimeleri artık takip edilmiyor.',
  'Desktop': 'Masaüstü',
  'Mobile': 'Mobil',
  'location': 'konum',
  'Not observed in the returned top 10 of this sample. That is not the same as unranked: samples stop at position 10.': 'Bu örnekte dönen ilk 10’da görülmedi. Bu, sıralamada olmamakla aynı şey değildir: örnekler 10. konumda durur.',
  'Previous position: {position}.': 'Önceki konum: {position}.',
  'Another of our URLs ranked best instead of the target page.': 'Hedef sayfa yerine başka bir URL’miz en iyi sırada yer aldı.',
  'Our best position: {position}.': 'En iyi konumumuz: {position}.',
  'Target page not in the returned top 10.': 'Hedef sayfa dönen ilk 10’da değil.',
  'Target page position: {position}.': 'Hedef sayfanın konumu: {position}.',
  'Best URL': 'En iyi URL',
  'Target page': 'Hedef sayfa',
  'The best URL differs from the target only by host, scheme or a trailing slash. Search engines index those as separate URLs: a canonicalization signal.': 'En iyi URL hedeften yalnızca ana makine, şema veya sondaki eğik çizgiyle ayrılıyor. Arama motorları bunları ayrı URL’ler olarak dizine ekler: bu bir kanonikleştirme sinyalidir.',
  'First sample of this keyword, so there is no earlier one to compare.': 'Bu anahtar kelimenin ilk örneği; karşılaştırılacak daha eski bir örnek yok.',
  'A rank change this page does not describe yet.': 'Bu sayfanın henüz açıklamadığı bir sıralama değişikliği.',
  'Period from {period}, recorded {recorded}.': 'Dönem başlangıcı {period}, kayıt tarihi {recorded}.',
  'Compared with the period from {period}.': 'Karşılaştırılan dönem başlangıcı: {period}.',
  'Whether these conditions reach you by email is set in the daily digest preference on the': 'Bu durumların size e-postayla ulaşıp ulaşmayacağı, günlük özet tercihinden ayarlanır:',
  'Reports page': 'Raporlar sayfası',
};
