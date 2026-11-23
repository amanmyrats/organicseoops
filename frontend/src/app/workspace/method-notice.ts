import { Component, computed, input } from '@angular/core';
import { reviewedText } from '../translation-review';
import { NoticeSegment, noticesFor } from './method-disclosure';

/**
 * C24.1c: a dated banner for a method change that makes older and newer figures differ. It names what changed
 * and since when (from `METHOD_NOTICES`, static copy) and says older figures are not comparable. A page passes
 * its own segment, so the banner never appears on a page the change does not affect.
 */
@Component({
  selector: 'app-method-notice',
  template: `
    @for (notice of notices(); track notice.since + notice.segment) {
      <aside class="alert alert-info method-notice" role="note" [attr.lang]="language()" [attr.aria-label]="t('Method change')">
        <span class="alert-title">{{ t('Method change') }} · @if (language() === 'tr') { <time [attr.datetime]="notice.since">{{ date(notice.since) }}</time> tarihinden beri } @else { since <time [attr.datetime]="notice.since">{{ date(notice.since) }}</time> }</span>
        <p>{{ language() === 'tr' ? notice.tr : notice.en }}</p>
      </aside>
    }
  `,
  styles: `
    :host { display: block; min-width: 0; }
    :host:not(:empty) { margin-block: var(--space-4); }
    .method-notice p { margin: 0; }
  `,
})
export class MethodNoticeBanner {
  readonly segment = input.required<NoticeSegment>();
  readonly language = input<'en' | 'tr'>('en');

  readonly notices = computed(() => noticesFor(this.segment()));

  /** An ISO day as a readable UTC date ("Nov 16, 2026" / "16 Kas 2026"); anything else is shown as given. */
  date(day: string) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!match) return day;
    const at = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    return new Intl.DateTimeFormat(this.language() === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeZone: 'UTC' }).format(at);
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(noticeTurkish, text) : text; }
}

const noticeTurkish: Readonly<Record<string, string>> = { 'Method change': 'Yöntem değişikliği' };
