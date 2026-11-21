import { reviewedText } from '../translation-review';
import { Component, DestroyRef, ElementRef, EventEmitter, Output, computed, input, signal } from '@angular/core';
import { AccountApi } from '../account/account-api';
import type { TrackSuggestion } from './keyword-handoff';
import type { Actor, Limits, Markets, TrackedKeyword } from './project-rank-tracking';

const DEVICES: Record<string, string> = { desktop: 'Desktop', mobile: 'Mobile' };
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;

@Component({
  selector: 'app-rank-tracking-keywords',
  template: `
    <section class="rtk" aria-labelledby="rtk-title">
      <div class="cluster rtk-head"><h2 id="rtk-title" tabindex="-1">{{ t("Tracked keywords") }}</h2>
        <span class="badge">{{ keywords().length }} / {{ limits().max_keywords }}</span></div>
      @if (message()) { <p role="status" class="alert alert-success">{{ t(message()) }}</p> }
      @if (listError()) { <p role="alert">{{ t(listError()) }}</p> }
      <ul class="record-list rtk-list">
        @for (item of keywords(); track item.keyword_id) {
          <li>
            <div class="rtk-row-head">
              <h3 lang="">{{ item.keyword }}</h3>
              @if (item.market_supported === false) { <span class="status-pill is-warning">{{ t("Market not reviewed") }}</span> }
            </div>
            <p class="muted">{{ marketText(item) }} · {{ t(deviceLabel(item.device)) }}</p>
            @if (item.market_supported === false) { <p class="field-help">{{ t("The platform has not reviewed this location and language, so this keyword is never requested and costs nothing.") }}</p> }
            @if (item.market_supported === null) { <p class="field-help">{{ t("Market not checked: search result collection is unavailable.") }}</p> }
            @if (item.tags.length) { <p class="cluster rtk-tags">@for (tag of item.tags; track tag) { <span class="badge" lang="">{{ tag }}</span> }</p> }
            <p>{{ t("Target page:") }} @if (item.target_url) { <span class="rtk-url" lang="">{{ item.target_url }}</span> } @else { <span class="muted">{{ t("none") }}</span> }</p>
            <p class="muted">{{ t("Added by") }} {{ actorText(item.created_by) }} · {{ when(item.created_at) }}</p>
            @if (canManage()) {
              @if (editing() === item.keyword_id) {
                <form class="rtk-form" [attr.aria-label]="t('Edit keyword') + ': ' + item.keyword" (submit)="$event.preventDefault(); saveEdit(item)">
                  <div class="field">
                    <label [for]="'rtk-edit-tags-' + item.keyword_id">{{ t("Tags") }}</label>
                    <input [id]="'rtk-edit-tags-' + item.keyword_id" type="text" autocomplete="off" lang="" [disabled]="busy()"
                      [attr.aria-describedby]="'rtk-edit-tags-help-' + item.keyword_id" [value]="editTags()" (input)="editTags.set($any($event.target).value)">
                    <p class="field-help" [id]="'rtk-edit-tags-help-' + item.keyword_id">{{ tagsHelp() }}</p>
                  </div>
                  <div class="field">
                    <label [for]="'rtk-edit-url-' + item.keyword_id">{{ t("Target page URL (optional)") }}</label>
                    <input [id]="'rtk-edit-url-' + item.keyword_id" type="url" autocomplete="off" spellcheck="false" lang="" maxlength="2048" [disabled]="busy()"
                      [attr.aria-describedby]="'rtk-url-help-' + item.keyword_id" [value]="editUrl()" (input)="editUrl.set($any($event.target).value)">
                    <p class="field-help" [id]="'rtk-url-help-' + item.keyword_id">{{ t("A page of this project’s website without a query string. Leave it empty to clear it.") }}</p>
                  </div>
                  @if (editError()) { <p role="alert" class="field-error">{{ t(editError()) }}</p> }
                  <div class="button-row">
                    <button type="submit" class="button-small" [disabled]="busy()">{{ t("Save changes") }}</button>
                    <button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="cancelEdit(item)">{{ t("Cancel") }}</button>
                  </div>
                </form>
              } @else if (confirming() === item.keyword_id) {
                <div class="rtk-confirm" role="group" [attr.aria-label]="t('Stop tracking') + ': ' + item.keyword">
                  <p>{{ t("Stop tracking this keyword? Its stored rank history is deleted too; the raw search result records stay.") }}</p>
                  <div class="button-row">
                    <button type="button" class="button-small" [id]="'rtk-confirm-' + item.keyword_id" [disabled]="busy()" (click)="remove(item)">{{ t("Stop tracking and delete history") }}</button>
                    <button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="cancelDelete(item)">{{ t("Cancel") }}</button>
                  </div>
                </div>
              } @else {
                <div class="button-row">
                  <button type="button" class="secondary-button button-small" [id]="'rtk-edit-' + item.keyword_id" [disabled]="busy()" (click)="startEdit(item)"
                    [attr.aria-label]="t('Edit tags and target page') + ': ' + item.keyword">{{ t("Edit tags and target page") }}</button>
                  <button type="button" class="secondary-button button-small" [id]="'rtk-delete-' + item.keyword_id" [disabled]="busy()" (click)="askDelete(item)"
                    [attr.aria-label]="t('Stop tracking') + ': ' + item.keyword">{{ t("Stop tracking") }}</button>
                </div>
              }
            }
          </li>
        } @empty {
          <li class="empty-state"><strong>{{ t("No keyword is tracked yet") }}</strong>
            <span>{{ t(canManage() ? "Add the keywords you want to follow below." : "An owner or admin can add keywords.") }}</span></li>
        }
      </ul>

      @if (canManage()) {
        @if (keywords().length >= limits().max_keywords) {
          <p class="field-help">{{ t("This project tracks the most keywords allowed. Stop tracking one to add another.") }}</p>
        } @else {
          @if (pending().length) {
            <section class="rtk-suggest" aria-labelledby="rtk-suggest-title">
              <h3 id="rtk-suggest-title">{{ t("Suggested from a keyword cluster") }}</h3>
              <p class="field-help">{{ t("These keywords are not tracked yet for") }} {{ t("location") }} {{ suggestion()?.location_code }} · <span lang="en">{{ suggestion()?.language_code }}</span> · {{ t(deviceLabel(suggestion()?.device ?? '')) }}.
                {{ t("Choosing one only fills the form below; nothing is added until you submit it.") }}</p>
              <ul class="rtk-suggest-list">
                @for (item of pending(); track item) {
                  <li><span lang="">{{ item }}</span>
                    <button type="button" class="secondary-button button-small" [disabled]="busy()" (click)="useSuggestion(item)"
                      [attr.aria-label]="t('Fill the form with') + ' ' + item">{{ t("Fill the form") }}</button></li>
                }
              </ul>
            </section>
          }
          <form class="rtk-form" aria-labelledby="rtk-add-title" (submit)="$event.preventDefault(); add()">
            <h3 id="rtk-add-title">{{ t("Add a keyword") }}</h3>
            <div class="field">
              <label for="rtk-keyword">{{ t("Keyword") }}</label>
              <input id="rtk-keyword" type="text" required autocomplete="off" lang="" maxlength="200" [disabled]="busy()"
                aria-describedby="rtk-keyword-help" [value]="keyword()" (input)="keyword.set($any($event.target).value)">
              <p class="field-help" id="rtk-keyword-help">{{ t("A plain search phrase of up to 200 characters. Search operators (anything with “:”) are not allowed.") }}</p>
            </div>
            <div class="rtk-fields">
              <div class="field">
                <label for="rtk-location">{{ t("Location") }}</label>
                @if (markets(); as m) {
                  <select id="rtk-location" [disabled]="busy()" (change)="location.set($any($event.target).value)">
                    <option value="" [selected]="location() === ''">{{ t("Choose a location") }}</option>
                    @for (entry of entries(m.locations); track entry[0]) { <option lang="" [value]="entry[0]" [selected]="entry[0] === location()">{{ entry[1] }} · {{ entry[0] }}</option> }
                  </select>
                } @else {
                  <input id="rtk-location" type="text" inputmode="numeric" autocomplete="off" maxlength="9" [disabled]="busy()"
                    aria-describedby="rtk-market-help" [value]="location()" (input)="location.set($any($event.target).value)">
                }
              </div>
              <div class="field">
                <label for="rtk-language">{{ t("Language") }}</label>
                @if (markets(); as m) {
                  <select id="rtk-language" [disabled]="busy()" (change)="languageCode.set($any($event.target).value)">
                    <option value="" [selected]="languageCode() === ''">{{ t("Choose a language") }}</option>
                    @for (entry of entries(m.languages); track entry[0]) { <option lang="" [value]="entry[0]" [selected]="entry[0] === languageCode()">{{ entry[1] }} · {{ entry[0] }}</option> }
                  </select>
                } @else {
                  <input id="rtk-language" type="text" autocomplete="off" spellcheck="false" maxlength="8" lang="" [disabled]="busy()"
                    aria-describedby="rtk-market-help" [value]="languageCode()" (input)="languageCode.set($any($event.target).value)">
                }
              </div>
              <div class="field">
                <label for="rtk-device">{{ t("Device") }}</label>
                <select id="rtk-device" [disabled]="busy()" (change)="device.set($any($event.target).value)">
                  @for (item of limits().devices; track item) { <option [value]="item" [selected]="item === device()">{{ t(deviceLabel(item)) }}</option> }
                </select>
              </div>
            </div>
            @if (!markets()) {
              <p class="field-help" id="rtk-market-help">{{ t("Reviewed markets are unavailable, so enter the provider’s numeric location code and a language code such as en or pt-BR. They are checked once collection is available.") }}</p>
            }
            <div class="field">
              <label for="rtk-tags">{{ t("Tags (optional)") }}</label>
              <input id="rtk-tags" type="text" autocomplete="off" lang="" [disabled]="busy()" aria-describedby="rtk-tags-help"
                [value]="tags()" (input)="tags.set($any($event.target).value)">
              <p class="field-help" id="rtk-tags-help">{{ tagsHelp() }}</p>
            </div>
            <div class="field">
              <label for="rtk-url">{{ t("Target page URL (optional)") }}</label>
              <input id="rtk-url" type="url" autocomplete="off" spellcheck="false" lang="" maxlength="2048" [disabled]="busy()"
                aria-describedby="rtk-url-help" [value]="targetUrl()" (input)="targetUrl.set($any($event.target).value)">
              <p class="field-help" id="rtk-url-help">{{ t("The page you want to rank for this keyword, on this project’s website, without a query string.") }}</p>
            </div>
            @if (formError()) { <p role="alert" class="field-error">{{ t(formError()) }}</p> }
            <div class="button-row"><button type="submit" class="button-small" [disabled]="busy()">{{ t("Add keyword") }}</button></div>
          </form>
        }
      }
    </section>`,
  styles: `
    .rtk { display: grid; gap: var(--space-3); } .rtk > * { margin: 0; }
    .rtk-head h2 { margin: 0; }
    .rtk-list > li { display: grid; gap: var(--space-2); } .rtk-list > li > * { margin: 0; }
    .rtk-row-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
    .rtk-row-head h3 { flex: 1 1 14rem; margin: 0; font-size: var(--text-base); overflow-wrap: anywhere; }
    .rtk-tags { gap: var(--space-2); }
    .rtk-url { font-family: var(--font-mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
    .rtk-form { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .rtk-form > *, .rtk-form .field { margin: 0; } .rtk-form h3 { font-size: var(--text-base); }
    .rtk-form :is(select, input) { width: 100%; max-width: 100%; }
    .rtk-fields { display: flex; flex-wrap: wrap; gap: var(--space-3); } .rtk-fields .field { flex: 1 1 11rem; min-width: 0; }
    .rtk-suggest { display: grid; gap: var(--space-2); padding: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rtk-suggest > * { margin: 0; } .rtk-suggest h3 { font-size: var(--text-base); }
    .rtk-suggest-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
    .rtk-suggest-list li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-3); overflow-wrap: anywhere; }
    .rtk-confirm { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rtk-confirm > * { margin: 0; }
  `,
})
export class RankTrackingKeywords {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly canManage = input(false);
  readonly keywords = input<TrackedKeyword[]>([]);
  readonly markets = input<Markets | null>(null);
  readonly limits = input.required<Limits>();
  /** C13.3c: keywords of one keyword cluster and its market, from the page's query string (already cleaned). */
  readonly suggestion = input<TrackSuggestion | null>(null);
  /** The suggested keywords that are not tracked for that market and device yet. */
  readonly pending = computed(() => {
    const suggestion = this.suggestion();
    if (!suggestion) return [];
    const tracked = new Set(this.keywords().filter((item) => item.location_code === suggestion.location_code
      && item.language_code === suggestion.language_code && item.device === suggestion.device).map((item) => item.keyword.toLowerCase()));
    return suggestion.keywords.filter((item) => !tracked.has(item.toLowerCase()));
  });
  /** A keyword was added, changed or removed: the parent reads the settings again. */
  @Output() readonly changed = new EventEmitter<void>();
  readonly busy = signal(false);
  readonly message = signal('');
  readonly listError = signal('');
  readonly formError = signal('');
  readonly keyword = signal('');
  readonly location = signal('');
  readonly languageCode = signal('');
  readonly device = signal('desktop');
  readonly tags = signal('');
  readonly targetUrl = signal('');
  readonly editing = signal<number | null>(null);
  readonly editTags = signal('');
  readonly editUrl = signal('');
  readonly editError = signal('');
  readonly confirming = signal<number | null>(null);
  readonly tagsHelp = computed(() => `${this.t('Separate tags with commas; up to')} ${this.limits().max_tags} ${this.t('tags of up to')} ${this.limits().max_tag_length} ${this.t('characters each.')}`);

  constructor(private readonly api: AccountApi, private readonly destroy: DestroyRef, private readonly host: ElementRef<HTMLElement>) {}

  t(text: string) { return this.language() === 'tr' ? reviewedText(keywordsTurkish, text) : text; }

  /** Comma-separated tags as the API takes them, or an error message. Duplicates are merged by the server. */
  private parseTags(value: string): string[] | string {
    const tags = value.split(',').map((item) => item.trim().replace(/\s+/g, ' ')).filter((item) => item !== '');
    const limits = this.limits();
    if (tags.length > limits.max_tags) return 'Use fewer tags: the limit is shown under the field.';
    if (tags.some((item) => item.length > limits.max_tag_length)) return 'Shorten each tag to the length shown under the field.';
    return tags;
  }

  /** Fills the add form with one suggested keyword and its market; the person still submits it. */
  useSuggestion(keyword: string) {
    const suggestion = this.suggestion();
    if (!suggestion || this.busy()) return;
    this.keyword.set(keyword); this.location.set(String(suggestion.location_code)); this.languageCode.set(suggestion.language_code);
    if (this.limits().devices.includes(suggestion.device)) this.device.set(suggestion.device);
    this.message.set(''); this.formError.set('');
    this.focusLater('rtk-keyword');
  }

  async add() {
    if (!this.canManage() || this.busy()) return;
    this.message.set(''); this.listError.set('');
    const keyword = this.keyword().trim().replace(/\s+/g, ' ');
    const location = this.location().trim(), languageCode = this.languageCode().trim(), url = this.targetUrl().trim();
    if (!keyword || keyword.length > 200 || keyword.includes(':')) { this.formError.set('Enter a plain keyword of up to 200 characters without “:”.'); return; }
    if (!/^[1-9]\d{0,8}$/.test(location) || !LANGUAGE.test(languageCode)) { this.formError.set('Choose a location and a language.'); return; }
    if (!this.limits().devices.includes(this.device())) { this.formError.set('Choose desktop or mobile.'); return; }
    const tags = this.parseTags(this.tags());
    if (typeof tags === 'string') { this.formError.set(tags); return; }
    const project = this.projectId();
    this.busy.set(true); this.formError.set('');
    try {
      const result = await this.api.addProjectTrackedKeyword(this.organizationId(), project, { keyword, location_code: Number(location),
        language_code: languageCode, device: this.device(), tags, target_url: url === '' ? null : url });
      if (this.destroy.destroyed) return;
      if (result.status === 201 && result.body['project_id'] === project) {
        this.keyword.set(''); this.tags.set(''); this.targetUrl.set('');
        this.message.set('Keyword added. It is sampled in the current period once the schedule is on.');
        this.changed.emit();
        this.focusLater('rtk-keyword');
      } else {
        this.formError.set(result.status === 409 ? 'This keyword is already tracked for this market and device.'
          : result.status === 403 ? 'Only owners and admins can change rank tracking.'
            : result.status === 400 ? 'The keyword was not added. Check the keyword, market and tags, and use a target page on this project’s website without a query string. A project tracks at most 500 keywords.'
              : 'The keyword could not be added. Try again.');
      }
    } catch {
      if (!this.destroy.destroyed) this.formError.set('The keyword could not be added. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  startEdit(item: TrackedKeyword) {
    this.confirming.set(null); this.editError.set(''); this.message.set(''); this.listError.set('');
    this.editTags.set(item.tags.join(', ')); this.editUrl.set(item.target_url ?? '');
    this.editing.set(item.keyword_id);
    this.focusLater(`rtk-edit-tags-${item.keyword_id}`);
  }
  cancelEdit(item: TrackedKeyword) { this.editing.set(null); this.focusLater(`rtk-edit-${item.keyword_id}`); }

  async saveEdit(item: TrackedKeyword) {
    if (!this.canManage() || this.busy()) return;
    const tags = this.parseTags(this.editTags());
    if (typeof tags === 'string') { this.editError.set(tags); return; }
    const url = this.editUrl().trim(), project = this.projectId();
    this.busy.set(true); this.editError.set('');
    try {
      const result = await this.api.updateProjectTrackedKeyword(this.organizationId(), project, item.keyword_id,
        { tags, target_url: url === '' ? null : url });
      if (this.destroy.destroyed) return;
      if (result.status === 200 && result.body['project_id'] === project) {
        this.editing.set(null);
        this.message.set('Keyword updated.');
        this.changed.emit();
        this.focusLater('rtk-title');
      } else if (result.status === 404) {
        this.editing.set(null);
        this.listError.set('This keyword is no longer tracked. The list has been refreshed.');
        this.changed.emit();
      } else {
        this.editError.set(result.status === 403 ? 'Only owners and admins can change rank tracking.'
          : result.status === 400 ? 'Not saved. Check the tags and use a target page on this project’s website without a query string.'
            : 'The keyword could not be updated. Try again.');
      }
    } catch {
      if (!this.destroy.destroyed) this.editError.set('The keyword could not be updated. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  askDelete(item: TrackedKeyword) {
    this.editing.set(null); this.message.set(''); this.listError.set('');
    this.confirming.set(item.keyword_id);
    this.focusLater(`rtk-confirm-${item.keyword_id}`);
  }
  cancelDelete(item: TrackedKeyword) { this.confirming.set(null); this.focusLater(`rtk-delete-${item.keyword_id}`); }

  async remove(item: TrackedKeyword) {
    if (!this.canManage() || this.busy()) return;
    const project = this.projectId();
    this.busy.set(true); this.listError.set('');
    try {
      const result = await this.api.deleteProjectTrackedKeyword(this.organizationId(), project, item.keyword_id);
      if (this.destroy.destroyed) return;
      const gone = result.status === 200 && result.body['project_id'] === project && result.body['deleted_keyword_id'] === item.keyword_id;
      if (gone || result.status === 404) {
        this.confirming.set(null);
        if (gone) this.message.set('Keyword no longer tracked. Its rank history was deleted.');
        else this.listError.set('This keyword is no longer tracked. The list has been refreshed.');
        this.changed.emit();
        this.focusLater('rtk-title');
      } else {
        this.listError.set(result.status === 403 ? 'Only owners and admins can change rank tracking.' : 'The keyword could not be removed. Try again.');
      }
    } catch {
      if (!this.destroy.destroyed) this.listError.set('The keyword could not be removed. Try again.');
    } finally {
      this.busy.set(false);
    }
  }

  private focusLater(id: string) {
    setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>(`#${id}`)?.focus());
  }
  entries(labels: Record<string, string>) { return Object.entries(labels).sort((a, b) => a[1].localeCompare(b[1])); }
  marketText(item: TrackedKeyword) {
    const markets = this.markets();
    const location = markets?.locations[String(item.location_code)], language = markets?.languages[item.language_code];
    return `${location ? `${location} (${item.location_code})` : `${this.t('location')} ${item.location_code}`} · ${language ? `${language} (${item.language_code})` : item.language_code}`;
  }
  deviceLabel(value: string) { return DEVICES[value] ?? value; }
  actorText(actor: Actor) { return this.t(actor === 'you' ? 'you' : actor === 'another_member' ? 'another member' : 'a former member'); }
  when(value: string) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return this.t('Date unknown');
    return new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  }
}

export const keywordsTurkish: Readonly<Record<string, string>> = {
  'Tracked keywords': 'Takip edilen anahtar kelimeler',
  'Suggested from a keyword cluster': 'Bir anahtar kelime kümesinden öneriler',
  'These keywords are not tracked yet for': 'Bu anahtar kelimeler henüz şunun için takip edilmiyor:',
  'Choosing one only fills the form below; nothing is added until you submit it.': 'Birini seçmek yalnızca aşağıdaki formu doldurur; siz göndermeden hiçbir şey eklenmez.',
  'Fill the form': 'Formu doldur', 'Fill the form with': 'Formu şununla doldur:',
  'Market not reviewed': 'Pazar incelenmedi',
  'The platform has not reviewed this location and language, so this keyword is never requested and costs nothing.': 'Platform bu konum ve dili incelemedi; bu yüzden bu anahtar kelime hiçbir zaman istenmez ve maliyet oluşturmaz.',
  'Market not checked: search result collection is unavailable.': 'Pazar kontrol edilmedi: arama sonucu toplama kullanılamıyor.',
  'Target page:': 'Hedef sayfa:',
  'none': 'yok',
  'Added by': 'Ekleyen:',
  'Edit keyword': 'Anahtar kelimeyi düzenle',
  'Tags': 'Etiketler',
  'Target page URL (optional)': 'Hedef sayfa URL’si (isteğe bağlı)',
  'A page of this project’s website without a query string. Leave it empty to clear it.': 'Bu projenin web sitesinde, sorgu dizesi olmayan bir sayfa. Kaldırmak için boş bırakın.',
  'Save changes': 'Değişiklikleri kaydet',
  'Cancel': 'Vazgeç',
  'Stop tracking': 'Takibi bırak',
  'Stop tracking this keyword? Its stored rank history is deleted too; the raw search result records stay.': 'Bu anahtar kelimenin takibi bırakılsın mı? Kayıtlı sıralama geçmişi de silinir; ham arama sonucu kayıtları kalır.',
  'Stop tracking and delete history': 'Takibi bırak ve geçmişi sil',
  'Edit tags and target page': 'Etiketleri ve hedef sayfayı düzenle',
  'No keyword is tracked yet': 'Henüz takip edilen anahtar kelime yok',
  'Add the keywords you want to follow below.': 'Takip etmek istediğiniz anahtar kelimeleri aşağıdan ekleyin.',
  'An owner or admin can add keywords.': 'Anahtar kelimeleri bir sahip veya yönetici ekleyebilir.',
  'This project tracks the most keywords allowed. Stop tracking one to add another.': 'Bu proje izin verilen en fazla anahtar kelimeyi takip ediyor. Yenisini eklemek için birinin takibini bırakın.',
  'Add a keyword': 'Anahtar kelime ekle',
  'Keyword': 'Anahtar kelime',
  'A plain search phrase of up to 200 characters. Search operators (anything with “:”) are not allowed.': 'En fazla 200 karakterlik düz bir arama ifadesi. Arama operatörlerine (“:” içeren her şey) izin verilmez.',
  'Location': 'Konum',
  'Choose a location': 'Bir konum seçin',
  'Language': 'Dil',
  'Choose a language': 'Bir dil seçin',
  'Device': 'Cihaz',
  'Desktop': 'Masaüstü',
  'Mobile': 'Mobil',
  'Reviewed markets are unavailable, so enter the provider’s numeric location code and a language code such as en or pt-BR. They are checked once collection is available.': 'İncelenmiş pazarlar kullanılamıyor; bu yüzden sağlayıcının sayısal konum kodunu ve en veya pt-BR gibi bir dil kodunu girin. Toplama kullanılabilir olduğunda kontrol edilirler.',
  'Tags (optional)': 'Etiketler (isteğe bağlı)',
  'The page you want to rank for this keyword, on this project’s website, without a query string.': 'Bu anahtar kelimede sıralanmasını istediğiniz, bu projenin web sitesindeki, sorgu dizesi olmayan sayfa.',
  'Add keyword': 'Anahtar kelimeyi ekle',
  'Separate tags with commas; up to': 'Etiketleri virgülle ayırın; en fazla',
  'tags of up to': 'etiket, her biri en fazla',
  'characters each.': 'karakter.',
  'Use fewer tags: the limit is shown under the field.': 'Daha az etiket kullanın: sınır alanın altında gösterilir.',
  'Shorten each tag to the length shown under the field.': 'Her etiketi alanın altında gösterilen uzunluğa kısaltın.',
  'Enter a plain keyword of up to 200 characters without “:”.': '“:” içermeyen, en fazla 200 karakterlik düz bir anahtar kelime girin.',
  'Choose a location and a language.': 'Bir konum ve bir dil seçin.',
  'Choose desktop or mobile.': 'Masaüstü veya mobil seçin.',
  'Keyword added. It is sampled in the current period once the schedule is on.': 'Anahtar kelime eklendi. Takvim açık olduğunda geçerli dönemde örneklenir.',
  'This keyword is already tracked for this market and device.': 'Bu anahtar kelime bu pazar ve cihaz için zaten takip ediliyor.',
  'Only owners and admins can change rank tracking.': 'Sıralama takibini yalnızca sahipler ve yöneticiler değiştirebilir.',
  'The keyword was not added. Check the keyword, market and tags, and use a target page on this project’s website without a query string. A project tracks at most 500 keywords.': 'Anahtar kelime eklenmedi. Anahtar kelimeyi, pazarı ve etiketleri kontrol edin ve bu projenin web sitesinde sorgu dizesi olmayan bir hedef sayfa kullanın. Bir proje en fazla 500 anahtar kelime takip eder.',
  'The keyword could not be added. Try again.': 'Anahtar kelime eklenemedi. Yeniden deneyin.',
  'Keyword updated.': 'Anahtar kelime güncellendi.',
  'This keyword is no longer tracked. The list has been refreshed.': 'Bu anahtar kelime artık takip edilmiyor. Liste yenilendi.',
  'Not saved. Check the tags and use a target page on this project’s website without a query string.': 'Kaydedilmedi. Etiketleri kontrol edin ve bu projenin web sitesinde sorgu dizesi olmayan bir hedef sayfa kullanın.',
  'The keyword could not be updated. Try again.': 'Anahtar kelime güncellenemedi. Yeniden deneyin.',
  'Keyword no longer tracked. Its rank history was deleted.': 'Anahtar kelime artık takip edilmiyor. Sıralama geçmişi silindi.',
  'The keyword could not be removed. Try again.': 'Anahtar kelime kaldırılamadı. Yeniden deneyin.',
  'location': 'konum',
  'you': 'siz',
  'another member': 'başka bir üye',
  'a former member': 'ayrılmış bir üye',
  'Date unknown': 'Tarih bilinmiyor',
};
