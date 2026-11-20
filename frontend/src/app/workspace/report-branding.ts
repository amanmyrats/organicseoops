import { Component, computed, effect, ElementRef, input, signal, untracked, viewChild } from '@angular/core';
import { environment } from '../../environments/environment';
import { AccountApi } from '../account/account-api';
import { draftProductLanguage } from '../product-language';
import { reviewedText } from '../translation-review';

const BRANDING_METHOD = 'organization-report-branding-v1';
const HEX = /^#[0-9a-fA-F]{6}$/;
const HEX_STORED = /^#[0-9a-f]{6}$/;
/** Control, zero-width, bidi and line-separator characters the server refuses in a display name. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f]/;
/** Zero-width, bidi-control, line/paragraph-separator and BOM code points (written as numbers so no invisible character sits in the source). */
const FORMAT_RANGES: ReadonlyArray<readonly [number, number]> = [[0xad, 0xad], [0x61c, 0x61c], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb]];
function hasHidden(text: string) {
  if (HIDDEN.test(text)) return true;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (FORMAT_RANGES.some(([from, to]) => code >= from && code <= to)) return true;
  }
  return false;
}
const DEFAULT_PRIMARY = '#1f4e79';
const DEFAULT_ACCENT = '#0b6e4f';

export type ReportBrandingValue = {
  display_name: string; primary_color: string; accent_color: string; revision: number; updated_at: string;
  updated_by: 'you' | 'another_member'; logo: { content_type: string; size_bytes: number; width: number; height: number } | null;
};
export type ReportBrandingState = {
  branding: ReportBrandingValue | null; can_edit: boolean;
  rules: { display_name_max_length: number; min_contrast_ratio: number; logo_max_bytes: number; logo_max_side_px: number };
};
type Status = { kind: 'success' | 'error'; text: string } | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** WCAG 2.2 relative-luminance contrast ratio of a `#rrggbb` colour against white (same formula as the server's check). */
export function contrastAgainstWhite(color: string): number | null {
  if (!HEX.test(color)) return null;
  const channels = [1, 3, 5].map((start) => {
    const value = parseInt(color.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return 1.05 / (luminance + 0.05);
}

/** Strict reading of `organization-report-branding-v1`; anything else is null (the component shows an error state). */
export function readReportBranding(body: Record<string, unknown>, organizationId: number): ReportBrandingState | null {
  const rules = body['rules'], branding = body['branding'];
  if (body['organization_id'] !== organizationId || body['method'] !== BRANDING_METHOD || typeof body['can_edit'] !== 'boolean'
      || !isRecord(rules)) return null;
  const minContrast = typeof rules['min_contrast_ratio'] === 'string' ? Number(rules['min_contrast_ratio']) : NaN;
  const nameMax = rules['display_name_max_length'], logoBytes = rules['logo_max_bytes'], logoSide = rules['logo_max_side_px'];
  if (!Number.isFinite(minContrast) || minContrast < 1 || minContrast > 21 || !isCount(nameMax) || !isCount(logoBytes) || !isCount(logoSide)) return null;
  const parsed = { can_edit: body['can_edit'], rules: { display_name_max_length: nameMax, min_contrast_ratio: minContrast,
    logo_max_bytes: logoBytes, logo_max_side_px: logoSide } };
  if (branding === null) return { ...parsed, branding: null };
  if (!isRecord(branding)) return null;
  const logo = branding['logo'];
  if (typeof branding['display_name'] !== 'string' || typeof branding['primary_color'] !== 'string' || !HEX_STORED.test(branding['primary_color'])
      || typeof branding['accent_color'] !== 'string' || !HEX_STORED.test(branding['accent_color']) || !isCount(branding['revision'])
      || typeof branding['updated_at'] !== 'string' || (branding['updated_by'] !== 'you' && branding['updated_by'] !== 'another_member')) return null;
  let readLogo: ReportBrandingValue['logo'] = null;
  if (logo !== null) {
    // The state's logo is the frozen reference: sha256, content_type, size_bytes, width, height.
    if (!isRecord(logo) || (logo['content_type'] !== 'image/png' && logo['content_type'] !== 'image/jpeg') || !isCount(logo['size_bytes'])
        || !isCount(logo['width']) || !isCount(logo['height'])) return null;
    readLogo = { content_type: logo['content_type'], size_bytes: logo['size_bytes'], width: logo['width'], height: logo['height'] };
  }
  return { ...parsed, branding: { display_name: branding['display_name'], primary_color: branding['primary_color'],
    accent_color: branding['accent_color'], revision: branding['revision'] as number, updated_at: branding['updated_at'],
    updated_by: branding['updated_by'], logo: readLogo } };
}

/**
 * C10.4c: organization report branding. Everyone in the organization sees the display name, the two colours and the logo
 * that new report documents copy; owners and admins change them. Both colours must reach the 4.5:1 AA contrast ratio against
 * white (the ratio is shown live; the server checks it again). Edits send the revision that was loaded, so an edit over
 * someone else's change is refused rather than overwriting it. Documents already issued keep the copy they froze.
 */
@Component({
  selector: 'app-report-branding',
  template: `
    <section [attr.lang]="uiLanguage()" class="rbr" aria-labelledby="rbr-heading">
      <h2 id="rbr-heading">{{ t("Report branding") }}</h2>
      <p class="rbr-note">{{ t("The display name, colours and logo below are copied into each report document when it is created. Changing them later never alters documents that already exist.") }}</p>
      @if (loading()) { <p role="status" class="is-loading">{{ t("Loading report branding.") }}</p> }
      @if (loadError()) { <p role="alert" class="alert alert-warning">{{ t("Report branding is unavailable right now. Try again later.") }}</p> }
      @if (state(); as current) {
        @if (current.branding; as saved) {
          <div class="rbr-preview" [attr.aria-label]="t('Preview of the saved branding')" role="group">
            <div class="rbr-band" [style.background-color]="saved.primary_color">
              @if (saved.logo; as logo) {
                <img class="rbr-logo" [src]="logoUrl(saved.revision)" [attr.alt]="t('Logo of') + ' ' + saved.display_name"
                  [attr.width]="logo.width" [attr.height]="logo.height" />
              }
              <strong lang="">{{ saved.display_name }}</strong>
            </div>
            <p class="rbr-accent" [style.color]="saved.accent_color">{{ t("Headings and accents use this colour") }}</p>
          </div>
          <p class="rbr-note">{{ t("Revision") }} {{ saved.revision }} · {{ day(saved.updated_at) }} ·
            {{ t(saved.updated_by === 'you' ? 'last changed by you' : 'last changed by another member') }}</p>
        } @else {
          <div class="empty-state">
            <strong>{{ t("No report branding is set") }}</strong>
            <p>{{ t("Report documents are created without a name band or logo until an owner or admin sets branding. Documents created later are branded; existing ones are not changed.") }}</p>
          </div>
        }
        @if (!current.can_edit) {
          <p class="rbr-note">{{ t("Only owners and admins can change report branding.") }}</p>
        } @else {
          <form (submit)="$event.preventDefault(); save()" novalidate>
            <div class="rbr-field">
              <label for="rbr-name">{{ t("Display name") }}</label>
              <input id="rbr-name" type="text" [attr.maxlength]="current.rules.display_name_max_length" autocomplete="off" lang=""
                [value]="name()" [disabled]="busy()" aria-describedby="rbr-name-help" (input)="name.set($any($event.target).value)">
              <p id="rbr-name-help" class="field-help">{{ t("1 to") }} {{ current.rules.display_name_max_length }} {{ t("characters, no control characters.") }}</p>
            </div>
            @for (field of colorFields; track field.id) {
              <div class="rbr-field">
                <label [attr.for]="'rbr-' + field.id">{{ t(field.label) }}</label>
                <div class="rbr-color">
                  <input type="color" class="rbr-picker" [value]="pickerValue(field.id)" [disabled]="busy()" [attr.aria-label]="t(field.label) + ' — ' + t('colour picker')"
                    (input)="setColor(field.id, $any($event.target).value)">
                  <input [id]="'rbr-' + field.id" type="text" maxlength="7" autocomplete="off" spellcheck="false" lang="" [value]="colorValue(field.id)"
                    [disabled]="busy()" [attr.aria-describedby]="'rbr-' + field.id + '-help rbr-' + field.id + '-ratio'"
                    (input)="setColor(field.id, $any($event.target).value)">
                </div>
                <p [id]="'rbr-' + field.id + '-help'" class="field-help">{{ t(field.help) }}</p>
                <p [id]="'rbr-' + field.id + '-ratio'" class="rbr-ratio" [class.is-fail]="!passes(field.id)">{{ ratioText(field.id) }}</p>
              </div>
            }
            <button type="submit" class="primary-button" [disabled]="busy()">{{ t(busy() ? 'Saving…' : hasBranding() ? 'Save branding' : 'Create branding') }}</button>
          </form>
          @if (current.branding; as saved) {
            <section class="rbr-logo-box" aria-labelledby="rbr-logo-heading">
              <h3 id="rbr-logo-heading">{{ t("Logo") }}</h3>
              <p class="rbr-note">{{ saved.logo ? logoSummary(saved.logo) : t('No logo is set.') }}</p>
              <div class="rbr-field">
                <label for="rbr-logo-file">{{ t("PNG or JPEG file") }}</label>
                <input #logoFile id="rbr-logo-file" type="file" accept="image/png,image/jpeg" [disabled]="busy()" aria-describedby="rbr-logo-help"
                  (change)="pickFile($any($event.target).files)">
                <p id="rbr-logo-help" class="field-help">{{ t("At most") }} {{ kilobytes(current.rules.logo_max_bytes) }} KB {{ t("and") }} {{ current.rules.logo_max_side_px }} {{ t("pixels per side. The file type is read from the file itself, not its name. Saving the name and colours first is required.") }}</p>
              </div>
              <div class="rbr-actions">
                <button type="button" class="secondary-button" [disabled]="busy() || !file()" (click)="uploadLogo()">{{ t(saved.logo ? 'Replace logo' : 'Upload logo') }}</button>
                @if (saved.logo) {
                  <button type="button" class="secondary-button" [disabled]="busy()" (click)="removeLogo()">{{ t("Remove logo") }}</button>
                }
              </div>
            </section>
            <section class="rbr-danger" aria-labelledby="rbr-remove-heading">
              <h3 id="rbr-remove-heading">{{ t("Remove branding") }}</h3>
              <p class="rbr-note">{{ t("Removes the name, colours and logo. New documents are created without branding; existing documents keep their frozen copy.") }}</p>
              @if (!confirmClear()) {
                <button type="button" class="secondary-button" [disabled]="busy()" (click)="confirmClear.set(true)">{{ t("Remove branding") }}</button>
              } @else {
                <div class="rbr-actions" role="group" [attr.aria-label]="t('Confirm removing the branding')">
                  <button type="button" class="danger-button" [disabled]="busy()" (click)="clear()">{{ t("Yes, remove the branding") }}</button>
                  <button type="button" class="secondary-button" [disabled]="busy()" (click)="confirmClear.set(false)">{{ t("Keep it") }}</button>
                </div>
              }
            </section>
          }
        }
      }
      @if (status(); as message) {
        <p [attr.role]="message.kind === 'error' ? 'alert' : 'status'" class="alert" [class.alert-success]="message.kind === 'success'"
          [class.alert-warning]="message.kind === 'error'">{{ t(message.text) }}</p>
      }
      @if (conflict()) {
        <button type="button" class="secondary-button rbr-reload" [disabled]="busy()" (click)="reload()">{{ t("Reload current branding") }}</button>
      }
    </section>
  `,
  styles: `
    .rbr { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--color-border);
      border-radius: var(--radius-md); background: var(--color-surface); }
    .rbr h2, .rbr h3 { margin: 0; }
    .rbr form { display: grid; gap: var(--space-3); }
    .rbr-note { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
    .rbr-field { display: grid; gap: var(--space-1); }
    .rbr-field label { font-weight: var(--weight-medium); }
    .rbr-field .field-help { margin: 0; }
    .rbr-color { display: flex; gap: var(--space-2); align-items: center; }
    .rbr-picker { width: 3rem; min-width: 3rem; height: 2.5rem; padding: 0; }
    .rbr-color input[type="text"] { max-width: 9rem; font-family: var(--font-mono, monospace); }
    .rbr-ratio { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-success, var(--color-text)); }
    .rbr-ratio.is-fail { color: var(--color-danger); }
    .rbr-preview { display: grid; gap: var(--space-2); overflow: hidden; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: #fff; }
    .rbr-band { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); padding: var(--space-3); color: #fff; overflow-wrap: anywhere; }
    .rbr-logo { max-height: 3rem; max-width: 10rem; width: auto; height: auto; background: #fff; padding: var(--space-1); border-radius: var(--radius-sm); }
    .rbr-accent { margin: 0; padding: 0 var(--space-3) var(--space-3); font-weight: var(--weight-semibold, 600); }
    .rbr-logo-box, .rbr-danger { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
    .rbr-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
    .rbr button { margin: 0; justify-self: start; }
    .rbr-actions button + button { margin-left: 0; }
    .rbr input, .rbr-field input { max-width: 100%; }
  `,
})
export class ReportBranding {
  readonly organizationId = input.required<number>();
  readonly language = input<'en' | 'tr'>('en');

  readonly uiLanguage = computed(() => draftProductLanguage(this.language()));
  t(text: string) { return this.uiLanguage() === 'tr' ? reviewedText(brandingTurkish, text) : text; }

  readonly colorFields = [
    { id: 'primary', label: 'Header colour', help: 'The header band behind white text.' },
    { id: 'accent', label: 'Accent colour', help: 'Headings and accents on the white page.' },
  ] as const;

  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly busy = signal(false);
  readonly status = signal<Status>(null);
  readonly conflict = signal(false);
  readonly confirmClear = signal(false);
  readonly state = signal<ReportBrandingState | null>(null);
  readonly name = signal('');
  readonly primary = signal(DEFAULT_PRIMARY);
  readonly accent = signal(DEFAULT_ACCENT);
  readonly file = signal<File | null>(null);
  private readonly logoInput = viewChild<ElementRef<HTMLInputElement>>('logoFile');
  readonly hasBranding = computed(() => !!this.state()?.branding);

  private generation = 0;

  constructor(private readonly api: AccountApi) {
    effect(() => {
      const organizationId = this.organizationId();
      untracked(() => void this.load(organizationId));
    });
  }

  day(value: string) {
    const day = value.slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    return match && this.uiLanguage() === 'tr' ? `${match[3]}.${match[2]}.${match[1]}` : day;
  }
  kilobytes(bytes: number) { return Math.floor(bytes / 1024); }
  logoUrl(revision: number) {
    return `${environment.apiBase}/organizations/${this.organizationId()}/report-branding/logo/?revision=${revision}`;
  }
  logoSummary(logo: { content_type: string; size_bytes: number; width: number; height: number }) {
    const type = logo.content_type === 'image/png' ? 'PNG' : 'JPEG';
    return `${type} · ${logo.width} × ${logo.height} px · ${Math.max(1, Math.round(logo.size_bytes / 1024))} KB`;
  }

  colorValue(id: string) { return id === 'primary' ? this.primary() : this.accent(); }
  pickerValue(id: string) { const value = this.colorValue(id); return HEX.test(value) ? value.toLowerCase() : '#000000'; }
  setColor(id: string, value: string) {
    if (id === 'primary') this.primary.set(value); else this.accent.set(value);
  }
  private minContrast() { return this.state()?.rules.min_contrast_ratio ?? 4.5; }
  passes(id: string) {
    const ratio = contrastAgainstWhite(this.colorValue(id));
    return ratio !== null && ratio >= this.minContrast();
  }
  ratioText(id: string) {
    const ratio = contrastAgainstWhite(this.colorValue(id));
    if (ratio === null) return this.t('Enter a colour as #rrggbb.');
    const shown = `${(Math.floor(ratio * 100) / 100).toFixed(2)}:1`;
    const need = `${this.minContrast()}:1`;
    return ratio >= this.minContrast()
      ? `${shown} — ${this.t('meets the AA minimum of')} ${need}`
      : `${shown} — ${this.t('below the AA minimum of')} ${need}; ${this.t('choose a darker colour')}`;
  }

  async reload() { this.conflict.set(false); this.status.set(null); await this.load(this.organizationId()); }

  private fillDraft(state: ReportBrandingState) {
    this.name.set(state.branding?.display_name ?? '');
    this.primary.set(state.branding?.primary_color ?? DEFAULT_PRIMARY);
    this.accent.set(state.branding?.accent_color ?? DEFAULT_ACCENT);
    this.confirmClear.set(false);
  }

  /** Forget the chosen logo file and empty the native input, so the button state and the input never disagree. */
  private resetFile() {
    this.file.set(null);
    const input = this.logoInput()?.nativeElement;
    if (input) input.value = '';
  }

  private async load(organizationId: number) {
    const generation = ++this.generation;
    this.file.set(null); this.busy.set(false); this.loading.set(true); this.loadError.set(false); this.state.set(null); this.status.set(null); this.conflict.set(false);
    try {
      const result = await this.api.organizationReportBranding(organizationId);
      if (generation !== this.generation) return;
      const state = result.status === 200 ? readReportBranding(result.body, organizationId) : null;
      if (!state) throw new Error();
      this.state.set(state); this.fillDraft(state);
    } catch {
      if (generation === this.generation) this.loadError.set(true);
    } finally { if (generation === this.generation) this.loading.set(false); }
  }

  pickFile(files: FileList | null) { this.file.set(files && files.length ? files[0] : null); this.status.set(null); }

  private fail(status: number, kind: 'branding' | 'logo') {
    this.conflict.set(false);
    if (status === 403) this.status.set({ kind: 'error', text: 'Only owners and admins can change report branding.' });
    else if (status === 404) this.status.set({ kind: 'error', text: 'This organization is unavailable.' });
    else if (status === 413) this.status.set({ kind: 'error', text: 'The logo file is too large.' });
    else if (status === 429) this.status.set({ kind: 'error', text: 'Too many branding changes. Try again later.' });
    else if (status === 409) {
      this.conflict.set(true);
      this.status.set({ kind: 'error', text: kind === 'branding'
        ? 'The server refused this: check the display name and that both colours meet the contrast minimum. If someone else changed the branding in the meantime, reload it first.'
        : 'The server refused this logo: it must be a valid PNG or JPEG within the size limits, and the branding must be saved first. If someone else changed the branding, reload it first.' });
    } else {
      // An uncertain write may have gone through, so the loaded revision can be stale: offer the reload here too.
      this.conflict.set(true);
      this.status.set({ kind: 'error', text: 'This change could not be confirmed. Reload the branding to check it.' });
    }
  }

  /** Runs one write; the answer counts only when it reads strictly and `confirms` the change that was asked for. */
  private async mutate(kind: 'branding' | 'logo', send: () => Promise<{ status: number; body: Record<string, unknown> }>,
                       confirms: (state: ReportBrandingState) => boolean, success: string, keepDraft: boolean) {
    if (this.busy()) return;
    const generation = this.generation, organizationId = this.organizationId();
    this.busy.set(true); this.status.set(null); this.conflict.set(false);
    try {
      const result = await send();
      if (generation !== this.generation) return;
      if (result.status !== 200) { this.fail(result.status, kind); return; }
      const state = readReportBranding(result.body, organizationId);
      if (!state || !confirms(state)) { this.fail(0, kind); return; }
      this.state.set(state);
      if (keepDraft) { this.resetFile(); this.confirmClear.set(false); } else this.fillDraft(state);
      if (!state.branding) this.file.set(null);  // the logo box is gone, so is its input
      this.status.set({ kind: 'success', text: success });
    } catch {
      if (generation === this.generation) this.fail(0, kind);
    } finally { if (generation === this.generation) this.busy.set(false); }
  }

  save() {
    const state = this.state();
    if (!state?.can_edit) return;
    const name = this.name().trim(), primary = this.primary(), accent = this.accent();
    if (!name || name.length > state.rules.display_name_max_length || hasHidden(name)) {
      this.status.set({ kind: 'error', text: 'Enter a display name without control characters, within the length limit.' }); return;
    }
    if (!HEX.test(primary) || !HEX.test(accent)) {
      this.status.set({ kind: 'error', text: 'Enter both colours as #rrggbb.' }); return;
    }
    if (!this.passes('primary') || !this.passes('accent')) {
      this.status.set({ kind: 'error', text: 'Both colours must meet the AA contrast minimum against white.' }); return;
    }
    const expected = state.branding?.revision ?? 0;
    void this.mutate('branding',
      () => this.api.saveOrganizationReportBranding(this.organizationId(), { display_name: name, primary_color: primary,
        accent_color: accent, expected_revision: expected }),
      (next) => next.branding !== null && next.branding.display_name === name && next.branding.primary_color === primary.toLowerCase()
        && next.branding.accent_color === accent.toLowerCase() && next.branding.revision === expected + 1,
      'Branding saved. Documents created from now on use it.', false);
  }

  uploadLogo() {
    const state = this.state(), file = this.file();
    if (!state?.can_edit || !state.branding || !file) return;
    if (file.size === 0 || file.size > state.rules.logo_max_bytes) {
      this.status.set({ kind: 'error', text: 'The logo file is empty or too large.' }); return;
    }
    const revision = state.branding.revision;
    void this.mutate('logo', () => this.api.uploadOrganizationReportLogo(this.organizationId(), revision, file),
      (next) => next.branding !== null && next.branding.logo !== null && next.branding.revision === revision + 1,
      'Logo saved. Documents created from now on use it.', true);
  }

  removeLogo() {
    const state = this.state();
    if (!state?.can_edit || !state.branding?.logo) return;
    const revision = state.branding.revision;
    void this.mutate('logo', () => this.api.removeOrganizationReportLogo(this.organizationId(), revision),
      (next) => next.branding !== null && next.branding.logo === null,
      'Logo removed. Documents created from now on have none.', true);
  }

  clear() {
    const state = this.state();
    if (!state?.can_edit || !state.branding) return;
    void this.mutate('branding', () => this.api.clearOrganizationReportBranding(this.organizationId()),
      (next) => next.branding === null, 'Branding removed. Documents created from now on are not branded.', false);
  }
}

const brandingTurkish: Readonly<Record<string, string>> = {
  "Report branding": "Rapor markası",
  "The display name, colours and logo below are copied into each report document when it is created. Changing them later never alters documents that already exist.": "Aşağıdaki görünen ad, renkler ve logo, her rapor belgesi oluşturulurken belgeye kopyalanır. Sonradan değiştirmek mevcut belgeleri asla değiştirmez.",
  "Loading report branding.": "Rapor markası yükleniyor.",
  "Report branding is unavailable right now. Try again later.": "Rapor markası şu anda kullanılamıyor. Daha sonra tekrar deneyin.",
  "Preview of the saved branding": "Kayıtlı markanın önizlemesi",
  "Logo of": "Logo:",
  "Headings and accents use this colour": "Başlıklar ve vurgular bu rengi kullanır",
  "Revision": "Revizyon",
  "last changed by you": "son değişiklik sizden",
  "last changed by another member": "son değişiklik başka bir üyeden",
  "No report branding is set": "Rapor markası ayarlanmamış",
  "Report documents are created without a name band or logo until an owner or admin sets branding. Documents created later are branded; existing ones are not changed.": "Bir sahip veya yönetici marka ayarlayana kadar rapor belgeleri ad bandı ve logo olmadan oluşturulur. Sonradan oluşturulan belgeler markalı olur; mevcut olanlar değişmez.",
  "Only owners and admins can change report branding.": "Rapor markasını yalnızca sahipler ve yöneticiler değiştirebilir.",
  "Display name": "Görünen ad",
  "1 to": "1 ile",
  "characters, no control characters.": "karakter arası, denetim karakteri yok.",
  "Header colour": "Üst bant rengi",
  "Accent colour": "Vurgu rengi",
  "The header band behind white text.": "Beyaz metnin arkasındaki üst bant.",
  "Headings and accents on the white page.": "Beyaz sayfadaki başlıklar ve vurgular.",
  "colour picker": "renk seçici",
  "Enter a colour as #rrggbb.": "Rengi #rrggbb biçiminde girin.",
  "meets the AA minimum of": "AA alt sınırını karşılıyor:",
  "below the AA minimum of": "AA alt sınırının altında:",
  "choose a darker colour": "daha koyu bir renk seçin",
  "Saving…": "Kaydediliyor…",
  "Save branding": "Markayı kaydet",
  "Create branding": "Marka oluştur",
  "Logo": "Logo",
  "No logo is set.": "Logo ayarlanmamış.",
  "PNG or JPEG file": "PNG veya JPEG dosyası",
  "At most": "En fazla",
  "and": "ve",
  "pixels per side. The file type is read from the file itself, not its name. Saving the name and colours first is required.": "piksel (kenar başına). Dosya türü adından değil dosyanın kendisinden okunur. Önce adın ve renklerin kaydedilmesi gerekir.",
  "Replace logo": "Logoyu değiştir",
  "Upload logo": "Logo yükle",
  "Remove logo": "Logoyu kaldır",
  "Remove branding": "Markayı kaldır",
  "Removes the name, colours and logo. New documents are created without branding; existing documents keep their frozen copy.": "Adı, renkleri ve logoyu kaldırır. Yeni belgeler markasız oluşturulur; mevcut belgeler dondurulmuş kopyalarını korur.",
  "Confirm removing the branding": "Markanın kaldırılmasını onaylayın",
  "Yes, remove the branding": "Evet, markayı kaldır",
  "Keep it": "Kalsın",
  "Reload current branding": "Güncel markayı yeniden yükle",
  "This organization is unavailable.": "Bu kuruluş kullanılamıyor.",
  "The logo file is too large.": "Logo dosyası çok büyük.",
  "Too many branding changes. Try again later.": "Çok fazla marka değişikliği. Daha sonra tekrar deneyin.",
  "The server refused this: check the display name and that both colours meet the contrast minimum. If someone else changed the branding in the meantime, reload it first.": "Sunucu bunu reddetti: görünen adı ve iki rengin de kontrast alt sınırını karşıladığını kontrol edin. Bu arada başka biri markayı değiştirdiyse önce yeniden yükleyin.",
  "The server refused this logo: it must be a valid PNG or JPEG within the size limits, and the branding must be saved first. If someone else changed the branding, reload it first.": "Sunucu bu logoyu reddetti: boyut sınırları içinde geçerli bir PNG veya JPEG olmalı ve marka önce kaydedilmiş olmalıdır. Başka biri markayı değiştirdiyse önce yeniden yükleyin.",
  "This change could not be confirmed. Reload the branding to check it.": "Bu değişiklik doğrulanamadı. Kontrol etmek için markayı yeniden yükleyin.",
  "Enter a display name without control characters, within the length limit.": "Uzunluk sınırı içinde, denetim karakteri içermeyen bir görünen ad girin.",
  "Enter both colours as #rrggbb.": "İki rengi de #rrggbb biçiminde girin.",
  "Both colours must meet the AA contrast minimum against white.": "İki renk de beyaza karşı AA kontrast alt sınırını karşılamalıdır.",
  "Branding saved. Documents created from now on use it.": "Marka kaydedildi. Bundan sonra oluşturulan belgeler bunu kullanır.",
  "The logo file is empty or too large.": "Logo dosyası boş veya çok büyük.",
  "Logo saved. Documents created from now on use it.": "Logo kaydedildi. Bundan sonra oluşturulan belgeler bunu kullanır.",
  "Logo removed. Documents created from now on have none.": "Logo kaldırıldı. Bundan sonra oluşturulan belgelerde logo olmaz.",
  "Branding removed. Documents created from now on are not branded.": "Marka kaldırıldı. Bundan sonra oluşturulan belgeler markasız olur.",
};
