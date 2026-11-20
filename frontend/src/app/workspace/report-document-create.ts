import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';
import { readReportDocumentSummary, ReportDocumentSummary } from './report-document-view';

export type ReportTemplate = { key: string; widget_kinds: string[] | null; max_widgets: number };
/** One stored source the form may offer; `group` keeps backlink snapshots of one target together (compare-to needs the same target). */
export type SourceOption = { id: number; label: string; group: string; day: string };
type KindState = 'ready' | 'empty' | 'error';
type Row = { kind: string; sourceId: number; compareId: number };
type Status = { kind: 'success' | 'error'; text: string } | null;

const DOCUMENTS_METHOD = 'project-report-documents-v1';
/** The widget kinds the backend knows (`report_widgets.WIDGETS`), in display order. */
export const REPORT_KINDS = ['site_health', 'search_console_summary', 'rank_overview', 'ai_visibility', 'backlink_sample'] as const;
/** Only these two kinds take a compare-to source (`report_compare.COMPARERS`). */
const COMPARABLE = new Set(['site_health', 'backlink_sample']);
const KIND_LABELS: Readonly<Record<string, string>> = {
  site_health: 'Site health', search_console_summary: 'Search Console summary', rank_overview: 'Rank overview',
  ai_visibility: 'AI visibility', backlink_sample: 'Backlink sample',
};
const TEMPLATE_LABELS: Readonly<Record<string, string>> = { site_health_overview: 'Site health overview', custom: 'Custom report' };
const CONTROL = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Site health snapshots of the project (`…/site-health/`); the source id is the snapshot id, never the crawl id. */
export function readSiteHealthSources(body: Record<string, unknown>, projectId: number): SourceOption[] | null {
  const rows = body['snapshots'];
  if (body['project_id'] !== projectId || !Array.isArray(rows) || rows.length > 20) return null;
  const options: SourceOption[] = [];
  for (const row of rows) {
    if (!isRecord(row) || !isId(row['snapshot_id']) || (row['crawl_completed_at'] !== null && typeof row['crawl_completed_at'] !== 'string')
        || (row['score'] !== null && typeof row['score'] !== 'number')) return null;
    const day = typeof row['crawl_completed_at'] === 'string' ? row['crawl_completed_at'].slice(0, 10) : '';
    options.push({ id: row['snapshot_id'], group: '', day, label: `#${row['snapshot_id']} · ${day}${row['score'] === null ? '' : ` · ${row['score']}`}` });
  }
  return options;
}

/** Search Console sources (`…/sources/`): only `google_search_console` rows can feed the widget. */
export function readSearchConsoleSources(body: Record<string, unknown>, projectId: number): SourceOption[] | null {
  const rows = body['sources'];
  if (body['project_id'] !== projectId || !Array.isArray(rows)) return null;
  const options: SourceOption[] = [];
  for (const row of rows) {
    if (!isRecord(row) || !isId(row['id']) || typeof row['provider'] !== 'string' || typeof row['property'] !== 'string') return null;
    if (row['provider'] === 'google_search_console') options.push({ id: row['id'], group: '', day: '', label: row['property'] });
  }
  return options;
}

/** The newest revision of each prompt set (`…/visibility-prompts/`); the source id is that revision's row id. */
export function readPromptSetSources(body: Record<string, unknown>, projectId: number): SourceOption[] | null {
  const rows = body['prompt_sets'];
  if (body['project_id'] !== projectId || !Array.isArray(rows)) return null;
  const options: SourceOption[] = [];
  for (const row of rows) {
    if (!isRecord(row) || !isId(row['id']) || typeof row['label'] !== 'string' || !Number.isSafeInteger(row['revision'])) return null;
    options.push({ id: row['id'], group: '', day: '', label: `${row['label']} · r${row['revision']}` });
  }
  return options;
}

/** Succeeded backlink snapshots whose source is still current (`…/backlinks/`), grouped by target for compare-to. */
export function readBacklinkSources(body: Record<string, unknown>, projectId: number): SourceOption[] | null {
  const rows = body['jobs'];
  if (body['project_id'] !== projectId || !Array.isArray(rows)) return null;
  const options: SourceOption[] = [];
  for (const row of rows) {
    if (!isRecord(row) || !isId(row['id']) || typeof row['status'] !== 'string' || typeof row['source_current'] !== 'boolean') return null;
    if (row['status'] !== 'succeeded' || !row['source_current']) continue;
    const selection = row['selection'], source = row['source'];
    const target = isRecord(source) ? source['target_source'] : null;
    if (!isRecord(selection) || typeof selection['scope'] !== 'string' || !isRecord(target) || typeof target['hostname'] !== 'string'
        || typeof row['created_at'] !== 'string') return null;
    options.push({ id: row['id'], group: `${selection['scope']}:${target['hostname']}`, day: row['created_at'].slice(0, 10),
      label: `#${row['id']} · ${target['hostname']} · ${row['created_at'].slice(0, 10)}` });
  }
  return options;
}

/**
 * C10.4b: create one frozen report document. The user picks a template, a title and, per widget, one stored source the app
 * already lists (never a typed id). Compare-to is offered only for site health and backlink samples, only for an earlier
 * source of the same kind (the same target for backlinks). The `request_key` is kept per identical input, so a repeat after
 * an uncertain answer replays the same document instead of making a second one. Creating freezes stored data; nothing is
 * recomputed, sent or shared.
 */
@Component({
  selector: 'app-report-document-create',
  template: `
    <section [attr.lang]="uiLanguage()" class="rbc" aria-labelledby="rbc-heading">
      <h2 id="rbc-heading">{{ t("Create a report document") }}</h2>
      <p class="rbc-note">{{ t("Choose stored sources. Creating a document freezes their current figures with their dates and limits; it sends nothing and shares nothing. The same request is safe to repeat.") }}</p>
      @if (loading()) {
        <p role="status" class="is-loading">{{ t("Loading stored sources.") }}</p>
      } @else if (!templates().length) {
        <p class="rbc-note">{{ t("No report templates are available right now.") }}</p>
      } @else {
        <form (submit)="$event.preventDefault(); submit()" novalidate>
          <div class="rbc-field">
            <label for="rbc-template">{{ t("Template") }}</label>
            <select id="rbc-template" [disabled]="busy()" (change)="pickTemplate($any($event.target).value)">
              @for (item of templates(); track item.key) {
                <option [value]="item.key" [selected]="item.key === template()">{{ templateLabel(item.key) }}</option>
              }
            </select>
          </div>
          <div class="rbc-field">
            <label for="rbc-title-input">{{ t("Title") }}</label>
            <input id="rbc-title-input" type="text" maxlength="120" autocomplete="off" lang="" [value]="title()" [disabled]="busy()"
              aria-describedby="rbc-title-help" (input)="title.set($any($event.target).value)">
            <p id="rbc-title-help" class="field-help">{{ t("1 to 120 characters, no control characters.") }}</p>
          </div>
          <fieldset class="rbc-widgets" [disabled]="busy()">
            <legend>{{ t("Widgets") }}</legend>
            @for (row of rows(); track $index; let i = $index) {
              <div class="rbc-row">
                @if (fixedKinds()) {
                  <p class="rbc-fixed"><strong>{{ kindLabel(row.kind) }}</strong></p>
                } @else {
                  <div class="rbc-field">
                    <label [attr.for]="'rbc-kind-' + i">{{ t("Widget") }}</label>
                    <select [id]="'rbc-kind-' + i" (change)="pickKind(i, $any($event.target).value)">
                      @for (kind of kinds; track kind) {
                        <option [value]="kind" [selected]="kind === row.kind" [disabled]="state(kind) !== 'ready'">{{ kindLabel(kind) }}{{ state(kind) === 'ready' ? '' : ' — ' + t(state(kind) === 'error' ? 'could not be loaded' : 'no stored source') }}</option>
                      }
                    </select>
                  </div>
                }
                @if (state(row.kind) !== 'ready') {
                  <p class="rbc-note" role="status">{{ t(state(row.kind) === 'error' ? 'This source list could not be loaded, so this widget is unavailable right now.' : 'No stored source of this kind exists yet, so this widget is unavailable.') }}</p>
                } @else {
                  <div class="rbc-field">
                    <label [attr.for]="'rbc-source-' + i">{{ t("Source") }}</label>
                    <select [id]="'rbc-source-' + i" (change)="pickSource(i, $any($event.target).value)">
                      <option value="0" [selected]="!row.sourceId">{{ t("Choose a source") }}</option>
                      @for (option of optionsOf(row.kind); track option.id) {
                        <option lang="" [value]="option.id" [selected]="option.id === row.sourceId">{{ option.label || t('This project (all tracked keywords)') }}</option>
                      }
                    </select>
                  </div>
                  @if (comparable(row.kind) && row.sourceId) {
                    <div class="rbc-field">
                      <label [attr.for]="'rbc-compare-' + i">{{ t("Compare with an earlier source (optional)") }}</label>
                      <select [id]="'rbc-compare-' + i" (change)="pickCompare(i, $any($event.target).value)">
                        <option value="0" [selected]="!row.compareId">{{ t("No comparison") }}</option>
                        @for (option of compareOptions(row); track option.id) {
                          <option lang="" [value]="option.id" [selected]="option.id === row.compareId">{{ option.label }}</option>
                        }
                      </select>
                      <p class="field-help">{{ t(row.kind === 'backlink_sample' ? 'Only earlier snapshots of the same target are offered. The comparison counts pages and hosts that entered or left the stored sample.' : 'Only earlier snapshots are offered. The comparison keeps counts only, under the current suppressions.') }}</p>
                    </div>
                  }
                }
                @if (!fixedKinds() && rows().length > 1) {
                  <button type="button" class="secondary-button" (click)="removeRow(i)">{{ t("Remove widget") }}</button>
                }
              </div>
            }
            @if (!fixedKinds() && rows().length < maxWidgets()) {
              <button type="button" class="secondary-button" (click)="addRow()">{{ t("Add widget") }}</button>
            }
          </fieldset>
          <button type="submit" class="primary-button" [disabled]="busy()">{{ t(busy() ? 'Creating…' : 'Create report document') }}</button>
        </form>
      }
      @if (status(); as message) {
        <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
          [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}</p>
      }
    </section>
  `,
  styles: `
    .rbc { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); }
    .rbc h2 { margin: 0; }
    .rbc form { display: grid; gap: var(--space-3); }
    .rbc-note { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .rbc-field { display: grid; gap: var(--space-1); }
    .rbc-field label { font-weight: var(--weight-medium); }
    .rbc-field .field-help { margin: 0; }
    .rbc-widgets { display: grid; gap: var(--space-3); margin: 0; padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); min-width: 0; }
    .rbc-widgets legend { padding-inline: var(--space-1); font-weight: var(--weight-medium); }
    .rbc-row { display: grid; gap: var(--space-2); padding: var(--space-3); border-radius: var(--radius-md); background: var(--color-surface-muted, transparent); border: 1px dashed var(--color-border); }
    .rbc-fixed { margin: 0; }
    .rbc select, .rbc input { max-width: 100%; }
    .rbc button { margin: 0; justify-self: start; }
  `,
})
export class ReportDocumentCreate {
  readonly organizationId = input.required<number>();
  readonly projectId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');
  readonly templates = input<ReportTemplate[]>([]);
  readonly created = output<ReportDocumentSummary>();

  readonly kinds = REPORT_KINDS as readonly string[];
  readonly uiLanguage = computed(() => draftProductLanguage(this.language()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(createTurkish, text) : text; }

  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly status = signal<Status>(null);
  readonly template = signal('');
  readonly title = signal('');
  readonly rows = signal<Row[]>([]);
  readonly sources = signal<Record<string, SourceOption[]>>({});
  readonly kindStates = signal<Record<string, KindState>>({});
  readonly fixedKinds = computed(() => this.templates().find((item) => item.key === this.template())?.widget_kinds ?? null);
  readonly maxWidgets = computed(() => this.templates().find((item) => item.key === this.template())?.max_widgets ?? 1);

  private generation = 0;
  private pending = { input: '', key: '' };

  constructor(private readonly api: AccountApi) {
    effect(() => {
      const organizationId = this.organizationId(), projectId = this.projectId();
      untracked(() => void this.loadSources(organizationId, projectId));
    });
    effect(() => {
      const templates = this.templates();
      untracked(() => {
        if (!templates.some((item) => item.key === this.template())) this.pickTemplate(templates[0]?.key ?? '');
      });
    });
  }

  templateLabel(key: string) {
    const label = TEMPLATE_LABELS[key];
    return label ? this.t(label) : key.replace(/_/g, ' ');
  }
  kindLabel(kind: string) {
    const label = KIND_LABELS[kind];
    return label ? this.t(label) : kind.replace(/_/g, ' ');
  }
  state(kind: string): KindState { return this.kindStates()[kind] ?? 'empty'; }
  optionsOf(kind: string) { return this.sources()[kind] ?? []; }
  comparable(kind: string) { return COMPARABLE.has(kind); }
  /** Earlier sources of the same kind only (and the same target for backlinks), as the server requires. */
  compareOptions(row: Row) {
    const current = this.optionsOf(row.kind).find((option) => option.id === row.sourceId);
    if (!current) return [];
    // The server also refuses a compare-to dated after the widget's source, so a later-dated snapshot is never offered.
    return this.optionsOf(row.kind).filter((option) => option.id < current.id && option.day <= current.day
      && (row.kind !== 'backlink_sample' || option.group === current.group));
  }

  private firstReadyKind() { return this.kinds.find((kind) => this.state(kind) === 'ready') ?? this.kinds[0]; }
  private emptyRow(kind: string): Row { return { kind, sourceId: 0, compareId: 0 }; }

  pickTemplate(key: string) {
    this.template.set(key);
    const fixed = this.templates().find((item) => item.key === key)?.widget_kinds ?? null;
    this.rows.set(fixed ? fixed.map((kind) => this.emptyRow(kind)) : [this.emptyRow(this.firstReadyKind())]);
    this.status.set(null);
  }
  pickKind(index: number, kind: string) {
    if (!this.kinds.includes(kind) || this.state(kind) !== 'ready') return;  // an unavailable kind is never selectable
    this.rows.update((rows) => rows.map((row, i) => i === index ? this.emptyRow(kind) : row));
  }
  pickSource(index: number, value: string) {
    const id = Number(value);
    this.rows.update((rows) => rows.map((row, i) => {
      if (i !== index) return row;
      const next = { ...row, sourceId: this.optionsOf(row.kind).some((option) => option.id === id) ? id : 0, compareId: 0 };
      return next;
    }));
  }
  pickCompare(index: number, value: string) {
    const id = Number(value);
    this.rows.update((rows) => rows.map((row, i) => i === index
      ? { ...row, compareId: this.compareOptions(row).some((option) => option.id === id) ? id : 0 } : row));
  }
  addRow() {
    if (this.rows().length < this.maxWidgets()) this.rows.update((rows) => [...rows, this.emptyRow(this.firstReadyKind())]);
  }
  removeRow(index: number) {
    if (this.rows().length > 1) this.rows.update((rows) => rows.filter((_row, i) => i !== index));
  }

  private async loadSources(organizationId: number, projectId: number) {
    const generation = ++this.generation;
    this.loading.set(true);
    this.sources.set({}); this.kindStates.set({});
    const load = async (kind: string, read: () => Promise<{ status: number; body: Record<string, unknown> }>,
                        parse: (body: Record<string, unknown>) => SourceOption[] | null) => {
      try {
        const result = await read();
        return { kind, options: result.status === 200 ? parse(result.body) : null };
      } catch { return { kind, options: null }; }
    };
    const results = await Promise.all([
      load('site_health', () => this.api.projectSiteHealth(organizationId, projectId), (body) => readSiteHealthSources(body, projectId)),
      load('search_console_summary', () => this.api.projectSources(organizationId, projectId), (body) => readSearchConsoleSources(body, projectId)),
      load('ai_visibility', () => this.api.visibilityPrompts(organizationId, projectId), (body) => readPromptSetSources(body, projectId)),
      load('backlink_sample', () => this.api.backlinks(organizationId, projectId), (body) => readBacklinkSources(body, projectId)),
    ]);
    if (generation !== this.generation) return;
    const sources: Record<string, SourceOption[]> = {};
    const states: Record<string, KindState> = {};
    for (const { kind, options } of results) {
      sources[kind] = options ?? [];
      states[kind] = options === null ? 'error' : options.length ? 'ready' : 'empty';
    }
    // Rank overview has no list: its only source is this project, and the server refuses it while no rank observation is stored.
    sources['rank_overview'] = [{ id: projectId, group: '', day: '', label: '' }];  // shown as "This project (all tracked keywords)"
    states['rank_overview'] = 'ready';
    this.sources.set(sources); this.kindStates.set(states);
    this.loading.set(false);
    // Rows chosen before the lists arrived are reset so no stale id survives.
    this.pickTemplate(this.template() || this.templates()[0]?.key || '');
  }

  private problem(title: string): string {
    const fixed = this.fixedKinds();
    if (!title || title.length > 120 || CONTROL.test(title)) return 'Enter a title of 1 to 120 characters without control characters.';
    const rows = this.rows();
    if (!rows.length || rows.length > this.maxWidgets()) return 'Choose between 1 and the allowed number of widgets.';
    if (fixed && (rows.length !== fixed.length || rows.some((row, i) => row.kind !== fixed[i]))) return 'The widgets must match the template.';
    if (rows.some((row) => this.state(row.kind) !== 'ready' || !row.sourceId)) return 'Choose a stored source for every widget.';
    return '';
  }

  async submit() {
    if (this.busy()) return;
    const title = this.title().trim();
    const problem = this.problem(title);
    if (problem) { this.status.set({ kind: 'error', text: problem }); return; }
    const command = { template: this.template(), title,
      sources: this.rows().map((row) => ({ kind: row.kind, source_id: row.sourceId,
        ...(row.compareId ? { compare_source_id: row.compareId } : {}) })) };
    const input = JSON.stringify(command);
    if (this.pending.input !== input) this.pending = { input, key: `rb${crypto.randomUUID()}` };
    const generation = this.generation, projectId = this.projectId();
    this.busy.set(true); this.status.set(null);
    try {
      const result = await this.api.createProjectReportDocument(this.organizationId(), projectId, { request_key: this.pending.key, ...command });
      if (generation !== this.generation) return;
      if (result.status === 200 || result.status === 201) {
        const summary = result.body['project_id'] === projectId ? readReportDocumentSummary(result.body['document']) : null;
        if (!summary || summary.template !== command.template || summary.title !== command.title
            || summary.widget_count !== command.sources.length) throw new Error();
        this.pending = { input: '', key: '' };
        this.title.set('');
        this.pickTemplate(command.template);
        this.status.set({ kind: 'success', text: result.status === 201 ? 'Report document created; it is first in the list.' : 'This request already created this document; it is first in the list.' });
        this.created.emit(summary);
      } else if (result.status === 404) {
        this.status.set({ kind: 'error', text: 'A chosen source is unavailable in this project or has no stored data yet (for example no rank observations, no samples for that prompt set, or no daily Search Console totals). Choose another source or collect data first.' });
      } else if (result.status === 409) {
        this.status.set({ kind: 'error', text: 'The server refused this combination. Check the title, that the widgets match the template, that a compare-to is an earlier comparable snapshot of the same target, and that the report is not too large.' });
      } else if (result.status === 429) {
        this.status.set({ kind: 'error', text: 'Too many report requests. Try again in a while.' });
      } else if (result.status === 401 || result.status === 403) {
        this.status.set({ kind: 'error', text: 'You cannot create report documents in this project.' });
      } else throw new Error();
    } catch {
      if (generation === this.generation) this.status.set({ kind: 'error', text: 'The report document could not be confirmed. Try again; the same request will not create a second document.' });
    } finally { if (generation === this.generation) this.busy.set(false); }
  }
}

const createTurkish: Readonly<Record<string, string>> = {
  "Create a report document": "Rapor belgesi oluştur",
  "Choose stored sources. Creating a document freezes their current figures with their dates and limits; it sends nothing and shares nothing. The same request is safe to repeat.": "Kayıtlı kaynakları seçin. Belge oluşturmak, mevcut rakamları tarihleri ve sınırlarıyla dondurur; hiçbir şey göndermez ve paylaşmaz. Aynı isteği tekrarlamak güvenlidir.",
  "Loading stored sources.": "Kayıtlı kaynaklar yükleniyor.",
  "No report templates are available right now.": "Şu anda kullanılabilir rapor şablonu yok.",
  "Template": "Şablon",
  "Title": "Başlık",
  "1 to 120 characters, no control characters.": "1 ile 120 karakter arası, kontrol karakteri olmadan.",
  "Widgets": "Bileşenler",
  "Widget": "Bileşen",
  "Source": "Kaynak",
  "Choose a source": "Bir kaynak seçin",
  "Compare with an earlier source (optional)": "Daha eski bir kaynakla karşılaştır (isteğe bağlı)",
  "No comparison": "Karşılaştırma yok",
  "Only earlier snapshots of the same target are offered. The comparison counts pages and hosts that entered or left the stored sample.": "Yalnızca aynı hedefin daha eski anlık görüntüleri sunulur. Karşılaştırma, kayıtlı örnekleme giren veya çıkan sayfa ve sunucu sayılarını verir.",
  "Only earlier snapshots are offered. The comparison keeps counts only, under the current suppressions.": "Yalnızca daha eski anlık görüntüler sunulur. Karşılaştırma yalnızca sayıları tutar ve geçerli bastırmaları uygular.",
  "Remove widget": "Bileşeni kaldır",
  "Add widget": "Bileşen ekle",
  "Create report document": "Rapor belgesi oluştur",
  "Creating…": "Oluşturuluyor…",
  "could not be loaded": "yüklenemedi",
  "no stored source": "kayıtlı kaynak yok",
  "This source list could not be loaded, so this widget is unavailable right now.": "Bu kaynak listesi yüklenemedi; bu yüzden bileşen şu anda kullanılamıyor.",
  "No stored source of this kind exists yet, so this widget is unavailable.": "Bu türde kayıtlı kaynak henüz yok; bu yüzden bileşen kullanılamıyor.",
  "Site health": "Site sağlığı",
  "Search Console summary": "Search Console özeti",
  "Rank overview": "Sıralama özeti",
  "AI visibility": "Yapay zekâ görünürlüğü",
  "Backlink sample": "Geri bağlantı örneklemi",
  "Site health overview": "Site sağlığı özeti",
  "Custom report": "Özel rapor",
  "This project (all tracked keywords)": "Bu proje (izlenen tüm anahtar kelimeler)",
  "Enter a title of 1 to 120 characters without control characters.": "Kontrol karakteri olmayan, 1 ile 120 karakter arasında bir başlık girin.",
  "Choose between 1 and the allowed number of widgets.": "1 ile izin verilen sayı arasında bileşen seçin.",
  "The widgets must match the template.": "Bileşenler şablonla eşleşmelidir.",
  "Choose a stored source for every widget.": "Her bileşen için kayıtlı bir kaynak seçin.",
  "Report document created; it is first in the list.": "Rapor belgesi oluşturuldu; listenin başında.",
  "This request already created this document; it is first in the list.": "Bu istek belgeyi zaten oluşturmuştu; listenin başında.",
  "A chosen source is unavailable in this project or has no stored data yet (for example no rank observations, no samples for that prompt set, or no daily Search Console totals). Choose another source or collect data first.": "Seçilen kaynak bu projede kullanılamıyor veya henüz kayıtlı verisi yok (örneğin sıralama gözlemi, o istem kümesi için örnek ya da günlük Search Console toplamı yok). Başka bir kaynak seçin veya önce veri toplayın.",
  "The server refused this combination. Check the title, that the widgets match the template, that a compare-to is an earlier comparable snapshot of the same target, and that the report is not too large.": "Sunucu bu birleşimi reddetti. Başlığı, bileşenlerin şablonla eşleştiğini, karşılaştırmanın aynı hedefin daha eski ve karşılaştırılabilir bir anlık görüntüsü olduğunu ve raporun çok büyük olmadığını kontrol edin.",
  "Too many report requests. Try again in a while.": "Çok fazla rapor isteği. Biraz sonra tekrar deneyin.",
  "You cannot create report documents in this project.": "Bu projede rapor belgesi oluşturamazsınız.",
  "The report document could not be confirmed. Try again; the same request will not create a second document.": "Rapor belgesi doğrulanamadı. Tekrar deneyin; aynı istek ikinci bir belge oluşturmaz.",
};
