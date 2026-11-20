import { NgTemplateOutlet } from '@angular/common';
import { Component, Input, OnChanges, signal } from '@angular/core';
import { environment } from '../../environments/environment';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';

export type FrozenComparison = { method: string; previous_as_of: string | null; previous_source: Record<string, unknown>;
  evidence_label: string; data: Record<string, unknown>; limitations: string[] };
export type FrozenWidget = { kind: string; method: string; as_of: string | null; evidence_label: string;
  source: Record<string, unknown>; data: Record<string, unknown>; limitations: string[]; comparison?: FrozenComparison };
export type FrozenBranding = { method: string; display_name: string; primary_color: string; accent_color: string;
  logo: { content_type: string; width: number; height: number } | null };
export type ReportDocumentSummary = { id: number; template: string; title: string; widget_count: number; widget_kinds: string[];
  size_bytes: number; created_at: string; branded: boolean };
export type ReportDocument = ReportDocumentSummary & { widgets: FrozenWidget[]; branding: FrozenBranding | null };

type Cell = { text: string; lang: string };
type Row = { label: Cell; value: Cell };
type Table = { label: Cell; columns: Cell[]; rows: Cell[][]; total: number | null };
type Blocks = { rows: Row[]; tables: Table[]; omitted: number };
type WidgetView = { kind: Cell; asOf: string | null; evidence: Cell; method: string; blocks: Blocks; limitations: string[];
  comparison: { previousAsOf: string | null; evidence: Cell; blocks: Blocks; note: string | null; limitations: string[] } | null };

const TOKEN = /^[a-z][a-z0-9_]{0,63}$/;
const COLOR = /^#[0-9a-f]{6}$/;
const MAX_ROWS = 150;
const MAX_DEPTH = 5;
const MAX_TABLE_ROWS = 10;
const MAX_TEXT = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 20
  && value.every((item) => typeof item === 'string' && item.length <= 1000);

function readComparison(value: unknown): FrozenComparison | null {
  if (!isRecord(value)) return null;
  const keys = ['method', 'previous_as_of', 'previous_source', 'evidence_label', 'data', 'limitations'];
  if (Object.keys(value).length !== keys.length || !keys.every((key) => key in value)) return null;
  if (typeof value['method'] !== 'string' || !(value['previous_as_of'] === null || typeof value['previous_as_of'] === 'string')
      || !isRecord(value['previous_source']) || typeof value['evidence_label'] !== 'string' || !isRecord(value['data'])
      || !isTextList(value['limitations'])) return null;
  return value as FrozenComparison;
}

export function readWidget(value: unknown): FrozenWidget | null {
  if (!isRecord(value)) return null;
  const base = ['kind', 'method', 'as_of', 'evidence_label', 'source', 'data', 'limitations'];
  const keys = Object.keys(value);
  const compared = keys.length === base.length + 1 && 'comparison' in value;
  if ((keys.length !== base.length && !compared) || !base.every((key) => key in value)) return null;
  if (typeof value['kind'] !== 'string' || typeof value['method'] !== 'string'
      || !(value['as_of'] === null || typeof value['as_of'] === 'string') || typeof value['evidence_label'] !== 'string'
      || !isRecord(value['source']) || !isRecord(value['data']) || !isTextList(value['limitations'])) return null;
  if (compared && !readComparison(value['comparison'])) return null;
  return value as FrozenWidget;
}

export function readBranding(value: unknown): FrozenBranding | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || typeof value['display_name'] !== 'string' || typeof value['method'] !== 'string'
      || typeof value['primary_color'] !== 'string' || !COLOR.test(value['primary_color'])
      || typeof value['accent_color'] !== 'string' || !COLOR.test(value['accent_color'])) return undefined;
  const logo = value['logo'];
  if (logo !== null && logo !== undefined && (!isRecord(logo) || typeof logo['content_type'] !== 'string'
      || !Number.isSafeInteger(logo['width']) || !Number.isSafeInteger(logo['height']))) return undefined;
  return { ...(value as FrozenBranding), logo: (logo ?? null) as FrozenBranding['logo'] };
}

/** One list row of `…/report-documents/`: every field is checked, anything else is an error state. */
export function readReportDocumentSummary(value: unknown): ReportDocumentSummary | null {
  if (!isRecord(value)) return null;
  if (!Number.isSafeInteger(value['id']) || (value['id'] as number) < 1 || typeof value['template'] !== 'string'
      || typeof value['title'] !== 'string' || !isCount(value['widget_count'])
      || !Array.isArray(value['widget_kinds']) || !value['widget_kinds'].every((kind) => typeof kind === 'string')
      || !isCount(value['size_bytes']) || typeof value['created_at'] !== 'string' || typeof value['branded'] !== 'boolean') return null;
  return value as ReportDocumentSummary;
}

/** The stored document: its widgets and branding are shown exactly as frozen, never recomputed. */
export function readReportDocument(value: unknown): ReportDocument | null {
  const summary = readReportDocumentSummary(value);
  if (!summary || !isRecord(value) || !Array.isArray(value['widgets']) || value['widgets'].length > 12) return null;
  const widgets = value['widgets'].map(readWidget);
  if (widgets.some((widget) => widget === null)) return null;
  const branding = readBranding(value['branding']);
  if (branding === undefined || (branding !== null) !== summary.branded) return null;
  return { ...summary, widgets: widgets as FrozenWidget[], branding };
}

/**
 * C10.4a: read-only view of one frozen report document (`project-report-documents-v1`). Widgets, branding and comparisons
 * are shown as they were stored. Stored text is data: it is rendered as text with `lang=""`, never as markup or a link.
 * A missing value is "not available", never 0.
 */
@Component({
  selector: 'app-report-document-view',
  template: `
    <article class="rdv" [attr.lang]="uiLanguage()" [attr.aria-labelledby]="'rdv-title-' + document.id"
        [style.--rdv-primary]="primary()" [style.--rdv-accent]="accent()">
      <header class="rdv-head" [class.rdv-branded]="!!document.branding">
        @if (logoUrl(); as src) {
          <img class="rdv-logo" [src]="src" referrerpolicy="no-referrer" [attr.alt]="t('Logo of') + ' ' + (document.branding?.display_name ?? '')"
            [attr.width]="document.branding?.logo?.width" [attr.height]="document.branding?.logo?.height" />
        }
        <div>
          @if (document.branding; as brand) { <p class="rdv-brand" lang="">{{ brand.display_name }}</p> }
          <h2 [id]="'rdv-title-' + document.id" lang="">{{ document.title }}</h2>
          <p class="rdv-meta">{{ t("Prepared") }} {{ date(document.created_at.slice(0, 10)) }} ·
            {{ document.widget_count }} {{ t(document.widget_count === 1 ? 'widget' : 'widgets') }} ·
            {{ t("Frozen: these figures never change after creation.") }}</p>
        </div>
      </header>
      @for (view of views(); track $index) {
        <section class="rdv-widget" [attr.aria-labelledby]="'rdv-w-' + document.id + '-' + $index">
          <h3 [id]="'rdv-w-' + document.id + '-' + $index"><span [attr.lang]="view.kind.lang">{{ view.kind.text }}</span></h3>
          <p class="rdv-meta">{{ t("As of") }} {{ view.asOf ? date(view.asOf) : t("not available") }}</p>
          <p class="rdv-evidence"><strong>{{ t("Evidence") }}:</strong> <span [attr.lang]="view.evidence.lang">{{ view.evidence.text }}</span></p>
          <ng-container *ngTemplateOutlet="blocksTpl; context: { $implicit: view.blocks }" />
          @if (view.comparison; as cmp) {
            <section class="rdv-compare" [attr.aria-label]="t('Comparison with an earlier source')">
              <h4>{{ t("Compared with") }} {{ cmp.previousAsOf ? date(cmp.previousAsOf) : t("an earlier source of unknown date") }}</h4>
              <p class="rdv-evidence"><strong>{{ t("Evidence") }}:</strong> <span [attr.lang]="cmp.evidence.lang">{{ cmp.evidence.text }}</span></p>
              @if (cmp.note) { <p class="rdv-note">{{ t(cmp.note) }}</p> }
              <ng-container *ngTemplateOutlet="blocksTpl; context: { $implicit: cmp.blocks }" />
              @if (cmp.limitations.length) {
                <ul class="rdv-limits">@for (text of cmp.limitations; track $index) { <li lang="">{{ text }}</li> }</ul>
              }
            </section>
          }
          @if (view.limitations.length) {
            <h4>{{ t("Limitations") }}</h4>
            <ul class="rdv-limits">@for (text of view.limitations; track $index) { <li lang="">{{ text }}</li> }</ul>
          }
        </section>
      } @empty {
        <p class="rdv-meta">{{ t("This document has no widgets.") }}</p>
      }
    </article>
    <ng-template #blocksTpl let-blocks>
      @if (blocks.omitted) {
        <p class="rdv-note">{{ t("Some stored figures are not shown here:") }} {{ blocks.omitted }}</p>
      }
      @if (blocks.rows.length) {
        <dl class="rdv-rows">
          @for (row of blocks.rows; track $index) {
            <div><dt [attr.lang]="row.label.lang">{{ row.label.text }}</dt><dd [attr.lang]="row.value.lang">{{ row.value.text }}</dd></div>
          }
        </dl>
      }
      @for (table of blocks.tables; track $index) {
        <div class="rdv-table-wrap" role="region" tabindex="0" [attr.aria-label]="table.label.text">
          <table>
            <caption [attr.lang]="table.label.lang">{{ table.label.text }}@if (table.total !== null && table.total > table.rows.length) {
              ({{ t("showing") }} {{ table.rows.length }} {{ t("of") }} {{ table.total }})}</caption>
            <thead><tr>@for (column of table.columns; track $index) { <th scope="col" [attr.lang]="column.lang">{{ column.text }}</th> }</tr></thead>
            <tbody>@for (cells of table.rows; track $index) {
              <tr>@for (cell of cells; track $index) { <td [attr.lang]="cell.lang">{{ cell.text }}</td> }</tr>
            }</tbody>
          </table>
        </div>
      }
    </ng-template>
  `,
  imports: [NgTemplateOutlet],
  styles: `
    .rdv { display: grid; gap: var(--space-4); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); }
    .rdv-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); padding-bottom: var(--space-3);
      border-bottom: 1px solid var(--color-border); }
    .rdv-head h2, .rdv-head p { margin: 0; overflow-wrap: anywhere; }
    .rdv-brand { font-size: var(--text-sm); font-weight: var(--weight-medium); }
    /* The organization's primary colour is a band behind white text only when a frozen, AA-checked colour exists (C10.2b1). */
    .rdv-head.rdv-branded { margin: calc(var(--space-4) * -1) calc(var(--space-4) * -1) 0; padding: var(--space-4); border-bottom: 0;
      border-radius: var(--radius-md) var(--radius-md) 0 0; background: var(--rdv-primary); color: #fff; }
    .rdv-head.rdv-branded h2, .rdv-head.rdv-branded p { color: inherit; }
    .rdv-head.rdv-branded .rdv-meta { opacity: 0.92; }
    .rdv-logo { max-height: 3rem; max-width: 10rem; width: auto; height: auto; background: #fff; padding: var(--space-1); border-radius: var(--radius-sm); }
    /* The accent was AA-checked against white only, so it marks the widget with a rule, never as text on a dark surface. */
    .rdv-widget { display: grid; gap: var(--space-2); padding-top: var(--space-3); border-top: 3px solid var(--rdv-accent, var(--color-border)); }
    .rdv-widget h3 { margin: 0; }
    .rdv-widget h4 { margin: var(--space-2) 0 0; }
    .rdv-meta, .rdv-evidence, .rdv-note, .rdv-limits { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .rdv-limits { padding-inline-start: var(--space-4); display: grid; gap: var(--space-1); overflow-wrap: anywhere; }
    .rdv-compare { display: grid; gap: var(--space-2); padding: var(--space-3); border-radius: var(--radius-md); background: var(--color-surface-muted); }
    .rdv-rows { display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: var(--space-2); margin: 0; }
    .rdv-rows div { display: grid; gap: 0.125rem; min-width: 0; }
    .rdv-rows dt { color: var(--color-text-muted); font-size: var(--text-sm); }
    .rdv-rows dd { margin: 0; font-weight: var(--weight-medium); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    .rdv-table-wrap { overflow-x: auto; max-width: 100%; }
    table { width: 100%; font-variant-numeric: tabular-nums; }
    caption { text-align: start; font-weight: var(--weight-medium); padding-bottom: var(--space-1); }
    td, th { overflow-wrap: anywhere; }
  `,
})
export class ReportDocumentView implements OnChanges {
  @Input({ required: true }) document!: ReportDocument;
  @Input() organizationId = 0;
  @Input() projectId = 0;
  @Input() language: 'en' | 'tr' = 'en';
  /** C10.4d1: the public live page passes its own checked logo path (a bearer link has no project route); null keeps the project route. */
  @Input() logoSrc: string | null = null;
  readonly views = signal<WidgetView[]>([]);

  ngOnChanges() { this.views.set(this.document ? this.document.widgets.map((widget) => this.view(widget)) : []); }

  uiLanguage() { return draftProductLanguage(this.language); }
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(viewerTurkish, text) : text; }
  private locale() { return this.uiLanguage() === 'tr' ? 'tr-TR' : 'en-US'; }

  primary() { return this.document.branding && COLOR.test(this.document.branding.primary_color) ? this.document.branding.primary_color : null; }
  accent() { return this.document.branding && COLOR.test(this.document.branding.accent_color) ? this.document.branding.accent_color : null; }

  logoUrl() {
    if (this.logoSrc !== null) return this.document.branding?.logo ? this.logoSrc : null;
    if (!this.document.branding?.logo || !this.organizationId || !this.projectId) return null;
    return `${environment.apiBase}/organizations/${this.organizationId}/projects/${this.projectId}/report-documents/${this.document.id}/logo/`;
  }

  date(value: string) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return match && this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : value;
  }

  private view(widget: FrozenWidget): WidgetView {
    const comparison = widget.comparison;
    return {
      kind: this.known(KIND_LABELS, widget.kind), asOf: widget.as_of, evidence: this.known(EVIDENCE_LABELS, widget.evidence_label),
      method: widget.method, blocks: this.blocks(widget.data), limitations: widget.limitations,
      comparison: comparison ? { previousAsOf: comparison.previous_as_of, evidence: this.known(EVIDENCE_LABELS, comparison.evidence_label),
        blocks: this.blocks(comparison.data), limitations: comparison.limitations,
        note: widget.kind === 'backlink_sample'
          ? 'Counts show pages and hosts that entered or left the stored sample. They are not links gained or lost.'
          : widget.kind === 'site_health' && comparison.data['score_change'] === null
            ? 'The score change is not available because one of the two scores is unknown.' : null } : null,
    };
  }

  /** A code-defined label in the page language; an unknown code is shown as plain text and marked English. */
  private known(map: Readonly<Record<string, readonly [string, string]>>, code: string): Cell {
    const pair = map[code];
    if (pair) return { text: pair[this.uiLanguage() === 'tr' ? 1 : 0], lang: '' };
    return { text: TOKEN.test(code) ? code.replace(/_/g, ' ') : code.slice(0, MAX_TEXT), lang: this.uiLanguage() === 'en' ? '' : 'en' };
  }

  private label(key: string): Cell {
    const turkish = this.uiLanguage() === 'tr' ? KEY_LABELS[key] : undefined;
    if (turkish) return { text: turkish, lang: '' };
    const text = EN_KEY_LABELS[key] ?? key.replace(/_/g, ' ');
    return { text: text.charAt(0).toUpperCase() + text.slice(1), lang: this.uiLanguage() === 'en' ? '' : 'en' };
  }

  /** `key` is the data key the value sits under: stored (crawled, provider or user-written) text is never reworded. */
  private scalar(value: unknown, key = ''): Cell {
    if (value === null || value === undefined) return { text: this.t('not available'), lang: '' };
    if (typeof value === 'boolean') return { text: this.t(value ? 'yes' : 'no'), lang: '' };
    if (typeof value === 'number') {
      return { text: Number.isFinite(value) ? new Intl.NumberFormat(this.locale(), { maximumFractionDigits: 2 }).format(value) : this.t('not available'), lang: '' };
    }
    if (typeof value === 'string') {
      if (TOKEN.test(value) && !STORED_TEXT_KEYS.has(key)) {
        const turkish = VALUE_LABELS[value];
        if (this.uiLanguage() === 'tr' && turkish) return { text: turkish, lang: '' };
        return { text: value.replace(/_/g, ' '), lang: this.uiLanguage() === 'en' ? '' : 'en' };
      }
      return { text: this.date(value.slice(0, MAX_TEXT)), lang: '' };  // stored text: shown as data
    }
    return { text: this.t('not available'), lang: '' };
  }

  /** Stored JSON comes back in the database's key order, so keys get one explicit order: identifiers and headline figures first. */
  private ordered(keys: string[]) {
    const rank = (key: string) => { const at = KEY_ORDER.indexOf(key); return at < 0 ? KEY_ORDER.length : at; };
    return [...keys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }

  /**
   * Bounded generic read of a frozen `data` object: scalar rows, nested objects flattened, flat object lists as tables and
   * lists of nested objects as one row group per item. Whatever a bound leaves out is counted in `omitted` and said so.
   */
  private blocks(data: Record<string, unknown>): Blocks {
    const out: Blocks = { rows: [], tables: [], omitted: 0 };
    const walk = (node: Record<string, unknown>, path: string[], depth: number) => {
      for (const key of this.ordered(Object.keys(node))) {
        const value = node[key];
        const here = [...path, key];
        if (out.rows.length >= MAX_ROWS || (depth >= MAX_DEPTH && (isRecord(value) || Array.isArray(value)))) { out.omitted++; continue; }
        if (isRecord(value)) walk(value, here, depth + 1);
        else if (Array.isArray(value)) {
          // A capped list travels with its total (`issues_total` beside `issues`): the caption says "showing n of total".
          const total = node[`${key}_total`];
          this.list(here, value, out, isCount(total) ? Math.max(total as number, value.length) : value.length, walk, depth);
        } else out.rows.push({ label: this.joinLabel(here), value: this.scalar(value, key) });
      }
    };
    walk(data, [], 0);
    return out;
  }

  private joinLabel(path: string[]): Cell {
    const cells = path.map((key) => (/^\d+$/.test(key) ? { text: key, lang: '' } : this.label(key)));
    return { text: cells.map((cell) => cell.text).join(' · '), lang: cells.some((cell) => cell.lang) ? 'en' : '' };
  }

  private list(path: string[], value: unknown[], out: Blocks, total: number,
               walk: (node: Record<string, unknown>, path: string[], depth: number) => void, depth: number) {
    const label = this.joinLabel(path);
    const key = path[path.length - 1];
    if (!value.length) { out.rows.push({ label, value: { text: this.t('none'), lang: '' } }); return; }
    if (value.every((item) => isRecord(item) && Object.values(item).every((cell) => !isRecord(cell) && !Array.isArray(cell)))) {
      const rows = value as Record<string, unknown>[];
      const keys = this.ordered([...new Set(rows.flatMap((row) => Object.keys(row)))]);  // every stored column, none dropped
      out.tables.push({ label, columns: keys.map((column) => this.label(column)), total,
        rows: rows.slice(0, MAX_TABLE_ROWS).map((row) => keys.map((column) => this.scalar(row[column], column))) });
      return;  // rows beyond the table bound are counted by its "showing n of total" caption
    }
    if (value.every((item) => !isRecord(item) && !Array.isArray(item))) {
      const shown = value.slice(0, MAX_TABLE_ROWS).map((item) => this.scalar(item, key).text).join(', ');
      out.rows.push({ label, value: { text: value.length > MAX_TABLE_ROWS ? `${shown} … (${value.length})` : shown, lang: '' } });
      return;
    }
    // Items with nested figures (for example AI visibility groups with their rates): one labelled row group per item.
    value.slice(0, MAX_TABLE_ROWS).forEach((item, index) => {
      const here = [...path, String(index + 1)];
      if (isRecord(item)) walk(item, here, depth + 1);
      else if (Array.isArray(item)) out.omitted++;
      else out.rows.push({ label: this.joinLabel(here), value: this.scalar(item, key) });
    });
    out.omitted += Math.max(0, value.length - MAX_TABLE_ROWS);
  }
}

/** Data keys whose string values are crawled, provider-supplied or user-written text: shown exactly as stored. */
const STORED_TEXT_KEYS: ReadonlySet<string> = new Set(['key', 'hostname', 'label', 'property', 'requested_model', 'returned_model',
  'model_revision', 'set_id', 'domains', 'competitors']);

/** One fixed order for frozen keys (the database returns JSON keys in its own order): identifiers, then headline figures. */
const KEY_ORDER: readonly string[] = ['issue_type', 'key', 'hostname', 'requested_model', 'model_revision', 'returned_model', 'bucket',
  'metric', 'kind', 'area', 'state', 'severity', 'score', 'band', 'stored_score', 'stored_band', 'score_exact', 'score_change',
  'previous_score', 'previous_band', 'keywords_total', 'keywords_observed', 'clicks', 'impressions', 'ctr', 'position', 'numerator',
  'denominator', 'rate', 'value_pct', 'reason', 'base_affected', 'target_affected', 'affected_urls', 'active_urls', 'new', 'fixed',
  'not_reevaluated', 'persisting', 'entered', 'left', 'unchanged'];

/** English wording for keys whose plain spelling would mislead: `base_*` is the previous side and `target_*` the current one. */
const EN_KEY_LABELS: Readonly<Record<string, string>> = { base_affected: 'previous affected', target_affected: 'current affected',
  ctr: 'click-through rate', value_pct: 'value (%)' };

const KIND_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  site_health: ['Site health', 'Site sağlığı'],
  search_console_summary: ['Search Console summary', 'Search Console özeti'],
  rank_overview: ['Rank overview', 'Sıralama özeti'],
  ai_visibility: ['AI visibility', 'Yapay zekâ görünürlüğü'],
  backlink_sample: ['Backlink sample', 'Geri bağlantı örneği'],
};

const EVIDENCE_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  crawl_stored_facts_deterministic_check_not_ranking_proof: ['Stored crawl facts checked by fixed rules; not proof of rankings',
    'Kayıtlı tarama verileri sabit kurallarla denetlendi; sıralama kanıtı değildir'],
  search_console_stored_provider_totals_top_rows_only: ['Stored Search Console totals and top rows only',
    'Yalnızca kayıtlı Search Console toplamları ve en üst satırlar'],
  sampled_serp_rank_top_10_deterministic_not_traffic: ['Sampled search result positions (top 10) by fixed rules; not traffic',
    'Örneklenmiş arama sonucu sıraları (ilk 10), sabit kurallarla; trafik değildir'],
  human_reviewed_api_text_samples_not_consumer_visibility: ['Human-reviewed AI API answer samples; not what consumers see',
    'İnsan tarafından incelenmiş yapay zekâ API yanıt örnekleri; tüketicilerin gördüğü görünürlük değildir'],
  provider_index_sample_first20_not_complete_profile: ["First 20 rows of a provider's index sample; not the complete backlink profile",
    'Sağlayıcının dizin örneğinin ilk 20 satırı; tam geri bağlantı profili değildir'],
  crawl_stored_facts_two_crawl_compare_not_ranking_proof: ['Two stored crawls compared; not proof of rankings',
    'İki kayıtlı tarama karşılaştırıldı; sıralama kanıtı değildir'],
  provider_index_sample_membership_compare_not_link_gain_or_loss: ['Provider index samples compared by membership; not links gained or lost',
    'Sağlayıcı dizin örnekleri üyeliğe göre karşılaştırıldı; kazanılan veya kaybedilen bağlantı değildir'],
};

/** Common frozen data keys; any other key is shown as plain English text marked `lang="en"` on a Turkish page. */
const KEY_LABELS: Readonly<Record<string, string>> = {
  score: 'Puan', band: 'Bant', stored_score: 'Kayıtlı puan', stored_band: 'Kayıtlı bant', score_exact: 'Puan kesin mi',
  coverage_state: 'Kapsam durumu', pages_evaluated: 'Değerlendirilen sayfa', areas: 'Alanlar', state: 'Durum', issues: 'Sorunlar',
  issues_total: 'Toplam sorun türü', issue_type: 'Sorun türü', area: 'Alan', severity: 'Önem', affected_urls: 'Etkilenen URL',
  active_urls: 'Etkin URL', suppressions_applied: 'Uygulanan gizlemeler', previous_score: 'Önceki puan', previous_band: 'Önceki bant',
  score_change: 'Puan değişimi', totals: 'Toplamlar', exact: 'Kesin', reason: 'Neden', new: 'Yeni', fixed: 'Düzeltilen',
  persisting: 'Süren', not_reevaluated: 'Yeniden değerlendirilmeyen', clicks: 'Tıklama', impressions: 'Gösterim', ctr: 'TO',
  position: 'Konum', queries: 'Sorgular', pages: 'Sayfalar', keys: 'Anahtarlar', rows: 'Satırlar', has_more: 'Daha fazlası var',
  referring_pages: 'Yönlendiren sayfalar', referring_hosts: 'Yönlendiren ana makineler', entered: 'Örnekten giren',
  left: 'Örnekten çıkan', unchanged: 'Değişmeyen', base_affected: 'Önceki etkilenen', target_affected: 'Güncel etkilenen',
};

const VALUE_LABELS: Readonly<Record<string, string>> = {
  good: 'iyi', fair: 'orta', poor: 'zayıf', complete: 'tamamlandı', partial: 'kısmi', unknown: 'bilinmiyor', ok: 'tamam',
  not_comparable: 'karşılaştırılamaz', new: 'yeni', fixed: 'düzeltildi', persisting: 'sürüyor', not_reevaluated: 'yeniden değerlendirilmedi',
  low: 'düşük', medium: 'orta', high: 'yüksek', critical: 'kritik', unavailable: 'kullanılamıyor', available: 'kullanılabilir',
};

const viewerTurkish: Readonly<Record<string, string>> = {
  "Logo of": "Logo:",
  "Prepared": "Hazırlanma",
  "widget": "bileşen",
  "widgets": "bileşen",
  "Frozen: these figures never change after creation.": "Dondurulmuş: bu rakamlar oluşturulduktan sonra değişmez.",
  "As of": "Tarih",
  "not available": "kullanılamıyor",
  "Evidence": "Kanıt",
  "Comparison with an earlier source": "Daha önceki bir kaynakla karşılaştırma",
  "Compared with": "Karşılaştırılan tarih:",
  "an earlier source of unknown date": "tarihi bilinmeyen daha önceki bir kaynak",
  "Limitations": "Sınırlamalar",
  "This document has no widgets.": "Bu belgede bileşen yok.",
  "showing": "gösterilen",
  "of": "/",
  "yes": "evet",
  "no": "hayır",
  "none": "yok",
  "Some stored figures are not shown here:": "Bazı kayıtlı rakamlar burada gösterilmiyor:",
  "Counts show pages and hosts that entered or left the stored sample. They are not links gained or lost.": "Sayılar, kayıtlı örneğe giren veya örnekten çıkan sayfaları ve ana makineleri gösterir. Kazanılan veya kaybedilen bağlantı değildir.",
  "The score change is not available because one of the two scores is unknown.": "İki puandan biri bilinmediği için puan değişimi kullanılamıyor.",
};
