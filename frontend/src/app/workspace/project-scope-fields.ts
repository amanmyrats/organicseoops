import { reviewedText } from '../translation-review';
import { Component, ElementRef, EventEmitter, Output, computed, effect, input, linkedSignal, viewChild } from '@angular/core';

export type ScopeMode = 'domain' | 'subdomains' | 'path' | 'exact_url';
export type ScopeProtocol = 'http_and_https' | 'configured_only';
export type ScopeChange = { scope_mode: ScopeMode; scope_path: string; scope_protocol: ScopeProtocol };
export type ScopeSettings = { scope_mode: ScopeMode; scope_path: string; scope_protocol: ScopeProtocol };

export const SCOPE_MODES: readonly ScopeMode[] = ['domain', 'subdomains', 'path', 'exact_url'];
export const SCOPE_PROTOCOLS: readonly ScopeProtocol[] = ['http_and_https', 'configured_only'];
const MAX_PATH = 200;

/** Mirrors `tenancy/project_scope.py`: `path` and `exact_url` need a path, the other modes cover every path. */
export function usesPath(mode: ScopeMode) { return mode === 'path' || mode === 'exact_url'; }

/** A subdomain scope needs a domain name with a dot; an IP literal or a single label is refused by the server. */
export function subdomainsBlocked(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host) || !host.includes('.');
  } catch { return true; }
}

/** English key of the first problem with the typed path (light client check; the server stays authoritative), or ''. */
export function scopePathProblem(mode: ScopeMode, raw: string): string {
  if (!usesPath(mode)) return '';
  const path = raw.trim();
  if (!path.startsWith('/') || path.startsWith('//') || /[?#\\\s\u0000-\u001f\u007f]/.test(path))
    return 'Enter a path that starts with one slash, such as /blog, without ?, #, backslashes or spaces.';
  if (path.length > MAX_PATH) return 'Enter a path of up to 200 characters.';
  if (mode === 'path' && path.replace(/\/+$/, '') === '') return 'A path scope cannot be the whole site. Choose the whole domain instead.';
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch { /* keep the typed text; the server normalizes it */ }
  if (decoded.split('/').some((part) => part === '.' || part === '..')) return 'Enter the path without . or .. segments.';
  return '';
}

/** The port of an origin on a non-default port, or ''. The URL parser drops :80 and :443 like `normalize_origin`. */
export function nonDefaultPort(origin: string): string {
  try { return new URL(origin).port; } catch { return ''; }
}

/** What the scope keeps and leaves out, as URLs to show as plain text. Never contacts anything.
 *  Null for an origin on a non-default port: the server scope adds no host for it (`ProjectScope.build`),
 *  so nothing at that address is ever fetched and no "included" example would be true. */
export function scopeExamples(origin: string, mode: ScopeMode, rawPath: string, protocol: ScopeProtocol):
  { inside: string[]; outside: string[] } | null {
  let url: URL;
  try { url = new URL(origin); } catch { return null; }
  if (url.port) return null;
  const base = url.origin;
  const scheme = url.protocol.slice(0, -1);
  const otherScheme = scheme === 'https' ? 'http' : 'https';
  const other = `${otherScheme}://${url.host}`;
  const sub = subdomainsBlocked(origin) ? '' : `${scheme}://blog.${url.host}`;
  const bothSchemes = protocol === 'http_and_https';
  const inside: string[] = [];
  const outside: string[] = [];
  const typed = scopePathProblem(mode, rawPath) ? '' : rawPath.trim();
  let twinPath = '/';
  if (mode === 'domain' || mode === 'subdomains') {
    inside.push(`${base}/`, `${base}/blog/post`);
    if (mode === 'subdomains' && sub) inside.push(`${sub}/`);
    if (mode === 'domain') outside.push(sub ? `${sub}/` : `${scheme}://other-site.example/`);
    else outside.push(`${scheme}://other-site.example/`);
  } else if (mode === 'path') {
    const prefix = typed.replace(/\/+$/, '') || '/blog';
    twinPath = prefix;
    inside.push(`${base}${prefix}`, `${base}${prefix}/post`);
    // `/` is never inside a path scope: a prefix can never be the whole site.
    outside.push(`${base}${prefix}-archive`, `${base}/`);
  } else {
    const page = typed || '/pricing';
    twinPath = page;
    inside.push(`${base}${page}`);
    if (page === '/') outside.push(`${base}/pricing`);
    else outside.push(page.endsWith('/') ? `${base}${page.slice(0, -1)}` : `${base}${page}/`, `${base}/`);
  }
  (bothSchemes ? inside : outside).push(`${other}${twinPath}`);
  return { inside, outside };
}

/** One-line description of a saved scope for read-only summaries. */
export function scopeSummary(settings: ScopeSettings, language: string): string {
  const tr = language === 'tr';
  const mode = ({
    domain: ['The whole domain', 'Tüm alan adı'], subdomains: ['The domain and its subdomains', 'Alan adı ve alt alan adları'],
    path: ['Only pages under', 'Yalnızca şu yolun altındaki sayfalar'], exact_url: ['Only the page', 'Yalnızca şu sayfa'],
  } as Record<ScopeMode, [string, string]>)[settings.scope_mode];
  const label = tr ? mode[1] : mode[0];
  const where = usesPath(settings.scope_mode) ? ` ${settings.scope_path}` : '';
  const protocol = settings.scope_protocol === 'configured_only'
    ? (tr ? ' · yalnızca yapılandırılan protokol' : ' · configured protocol only')
    : (tr ? ' · HTTP ve HTTPS' : ' · HTTP and HTTPS');
  return `${label}${where}${protocol}`;
}

@Component({
  selector: 'app-project-scope-fields',
  template: `
    <section class="workspace-panel scope-panel" [attr.lang]="language()" aria-labelledby="scope-title">
      <h2 id="scope-title" tabindex="-1">{{ t("Project scope") }}</h2>
      <p>{{ t("Choose which pages belong to this project. The scope applies to crawls and, when it is a path or one page, to the page rows of your connected sources. Saving it starts no crawl and stores no evidence, and it never proves ownership: active checks still use the file challenge.") }}</p>
      <form (submit)="submit($event)" [attr.aria-busy]="busy()">
        <fieldset>
          <legend>{{ t("Scope mode") }}</legend>
          <label class="check-row"><input type="radio" name="scope-mode" value="domain" [checked]="mode() === 'domain'" (change)="mode.set('domain')" /> {{ t("Whole domain (default)") }}</label>
          <label class="check-row"><input type="radio" name="scope-mode" value="subdomains" [checked]="mode() === 'subdomains'" [disabled]="blocked()" aria-describedby="scope-sub-help" (change)="mode.set('subdomains')" /> {{ t("Domain and its subdomains") }}</label>
          <label class="check-row"><input type="radio" name="scope-mode" value="path" [checked]="mode() === 'path'" (change)="mode.set('path')" /> {{ t("One section of the site (a path)") }}</label>
          <label class="check-row"><input type="radio" name="scope-mode" value="exact_url" [checked]="mode() === 'exact_url'" (change)="mode.set('exact_url')" /> {{ t("One page only") }}</label>
          @if (blocked()) { <p id="scope-sub-help" class="field-help">{{ t("The subdomain scope needs a domain name with a dot, such as example.com. This project's website is an IP address or a single-label name.") }}</p> }
          @else { <p id="scope-sub-help" class="field-help">{{ t("Subdomains of the canonical website can be fetched; other websites never can.") }}</p> }
        </fieldset>
        <label for="scope-path">{{ t("Path") }} <span class="field-help">{{ t("Used by the section and one-page modes. Example: /blog") }}</span></label>
        <input id="scope-path" #pathInput name="scope-path" maxlength="200" autocomplete="off" spellcheck="false" aria-describedby="scope-path-help"
          [required]="pathMode()" [disabled]="!pathMode()" [value]="path()" (input)="path.set(pathInput.value)" />
        <p id="scope-path-help" class="field-help">{{ pathMode() ? t(pathHelp()) : t("Not used by this mode: the path stays empty, so leaving a path mode clears it.") }}</p>
        @if (pathMode() && problem()) { <p class="field-help scope-problem">{{ t(problem()) }}</p> }
        <fieldset>
          <legend>{{ t("Protocol") }}</legend>
          <label class="check-row"><input type="radio" name="scope-protocol" value="http_and_https" [checked]="protocol() === 'http_and_https'" (change)="protocol.set('http_and_https')" /> {{ t("HTTP and HTTPS (default)") }}</label>
          <label class="check-row"><input type="radio" name="scope-protocol" value="configured_only" [checked]="protocol() === 'configured_only'" (change)="protocol.set('configured_only')" /> {{ t("Only the protocol of the configured website") }}</label>
        </fieldset>
        @if (port()) {
          <p class="field-help scope-port-note">{{ t(portNote).replace('{port}', port()) }}</p>
        } @else if (examples(); as sample) {
          <div class="scope-example" role="group" [attr.aria-label]="t('What this scope includes')">
            <div><h3>{{ t("Included") }}</h3><ul>@for (item of sample.inside; track item) { <li lang="">{{ item }}</li> }</ul></div>
            <div><h3>{{ t("Left out") }}</h3><ul>@for (item of sample.outside; track item) { <li lang="">{{ item }}</li> }</ul></div>
          </div>
          <p class="field-help">{{ t("Examples use the canonical website. Aliases follow the same rule. robots.txt, sitemaps, llms.txt and redirects stay fetchable outside a path so the crawler can follow the rules of the site.") }}</p>
        }
        <div class="onboarding-actions"><button type="submit" [disabled]="busy()">{{ t("Save project scope") }}</button></div>
      </form>
    </section>
  `,
  styles: [`
    :host { display: block; }
    .scope-example { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: var(--space-4); margin-block: var(--space-4); }
    .scope-example h3 { margin: 0 0 var(--space-1); font-size: var(--text-base); }
    .scope-example ul { margin: 0; overflow-wrap: anywhere; }
    .scope-problem { color: var(--color-danger); }
  `],
})
export class ProjectScopeFields {
  readonly canonicalOrigin = input.required<string>();
  readonly initial = input.required<ScopeSettings>();
  readonly language = input<'en' | 'tr'>('en');
  readonly busy = input(false);
  @Output() readonly saved = new EventEmitter<ScopeChange>();

  /** Reset from the saved configuration whenever the parent replaces it (load, save, revision conflict). */
  readonly mode = linkedSignal<ScopeMode>(() => this.initial().scope_mode);
  readonly path = linkedSignal(() => this.initial().scope_path);
  readonly protocol = linkedSignal<ScopeProtocol>(() => this.initial().scope_protocol);
  readonly pathMode = computed(() => usesPath(this.mode()));
  readonly blocked = computed(() => subdomainsBlocked(this.canonicalOrigin()));
  readonly problem = computed(() => scopePathProblem(this.mode(), this.path()));
  readonly examples = computed(() => scopeExamples(this.canonicalOrigin(), this.mode(), this.path(), this.protocol()));
  readonly port = computed(() => nonDefaultPort(this.canonicalOrigin()));
  readonly portNote = 'This website uses port {port}. The crawler fetches only the default ports (80 for HTTP, 443 for HTTPS), so no page at this address is crawled in any scope, and a section or one-page scope leaves out every page row of your sources for this address. Use a canonical website on a default port before relying on the scope.';
  private readonly pathInput = viewChild<ElementRef<HTMLInputElement>>('pathInput');

  constructor() {
    effect(() => {
      const element = this.pathInput()?.nativeElement;
      const problem = this.pathMode() ? this.problem() : '';
      element?.setCustomValidity(problem ? this.t(problem) : '');
    });
  }

  t(text: string) { return this.language() === 'tr' ? reviewedText(scopeTurkish, text) : text; }

  pathHelp() {
    return this.mode() === 'path'
      ? 'Pages whose path is this one or continues after a slash are included: /blog includes /blog/post but not /blogger.'
      : 'Only this exact path is included. A trailing slash makes it a different page.';
  }

  submit(event: SubmitEvent) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    if (this.busy() || !form.reportValidity()) return;
    this.saved.emit({
      scope_mode: this.mode(), scope_path: this.pathMode() ? this.path().trim() : '', scope_protocol: this.protocol(),
    });
  }
}

const scopeTurkish: Readonly<Record<string, string>> = {
  "Project scope": "Proje kapsamı",
  "Choose which pages belong to this project. The scope applies to crawls and, when it is a path or one page, to the page rows of your connected sources. Saving it starts no crawl and stores no evidence, and it never proves ownership: active checks still use the file challenge.": "Bu projeye hangi sayfaların ait olduğunu seçin. Kapsam taramalara ve, bir yol ya da tek sayfa ise, bağlı kaynaklarınızın sayfa satırlarına uygulanır. Kaydetmek tarama başlatmaz ve kanıt saklamaz; sahiplik kanıtı da olmaz: etkin kontroller yine dosya doğrulamasını kullanır.",
  "Scope mode": "Kapsam türü",
  "Whole domain (default)": "Tüm alan adı (varsayılan)",
  "Domain and its subdomains": "Alan adı ve alt alan adları",
  "One section of the site (a path)": "Sitenin tek bir bölümü (bir yol)",
  "One page only": "Yalnızca tek bir sayfa",
  "The subdomain scope needs a domain name with a dot, such as example.com. This project's website is an IP address or a single-label name.": "Alt alan adı kapsamı, example.com gibi noktalı bir alan adı ister. Bu projenin web sitesi bir IP adresi ya da tek etiketli bir ad.",
  "Subdomains of the canonical website can be fetched; other websites never can.": "Asıl web sitesinin alt alan adları çekilebilir; başka web siteleri hiçbir zaman çekilemez.",
  "Path": "Yol",
  "Used by the section and one-page modes. Example: /blog": "Bölüm ve tek sayfa türlerinde kullanılır. Örnek: /blog",
  "Not used by this mode: the path stays empty, so leaving a path mode clears it.": "Bu tür yolu kullanmaz: yol boş kalır, bu yüzden bir yol türünden çıkmak yolu temizler.",
  "Pages whose path is this one or continues after a slash are included: /blog includes /blog/post but not /blogger.": "Yolu bu olan veya bir eğik çizgiden sonra devam eden sayfalar dahildir: /blog, /blog/post sayfasını içerir ama /blogger sayfasını içermez.",
  "Only this exact path is included. A trailing slash makes it a different page.": "Yalnızca bu yolun kendisi dahildir. Sondaki eğik çizgi onu başka bir sayfa yapar.",
  "Enter a path that starts with one slash, such as /blog, without ?, #, backslashes or spaces.": "Tek bir eğik çizgiyle başlayan, /blog gibi bir yol girin; ?, #, ters eğik çizgi ve boşluk olmasın.",
  "Enter a path of up to 200 characters.": "En fazla 200 karakterlik bir yol girin.",
  "A path scope cannot be the whole site. Choose the whole domain instead.": "Yol kapsamı sitenin tamamı olamaz. Bunun yerine tüm alan adını seçin.",
  "Enter the path without . or .. segments.": "Yolu . veya .. bölümleri olmadan girin.",
  "Protocol": "Protokol",
  "HTTP and HTTPS (default)": "HTTP ve HTTPS (varsayılan)",
  "Only the protocol of the configured website": "Yalnızca yapılandırılan web sitesinin protokolü",
  "What this scope includes": "Bu kapsamın içerdikleri",
  "Included": "Dahil",
  "Left out": "Dışarıda",
  "Examples use the canonical website. Aliases follow the same rule. robots.txt, sitemaps, llms.txt and redirects stay fetchable outside a path so the crawler can follow the rules of the site.": "Örnekler asıl web sitesini kullanır. Takma adlar aynı kurala uyar. robots.txt, site haritaları, llms.txt ve yönlendirmeler, tarayıcı sitenin kurallarını izleyebilsin diye yolun dışında da çekilebilir.",
  "Save project scope": "Proje kapsamını kaydet",
  "This website uses port {port}. The crawler fetches only the default ports (80 for HTTP, 443 for HTTPS), so no page at this address is crawled in any scope, and a section or one-page scope leaves out every page row of your sources for this address. Use a canonical website on a default port before relying on the scope.": "Bu web sitesi {port} bağlantı noktasını kullanıyor. Tarayıcı yalnızca varsayılan bağlantı noktalarından (HTTP için 80, HTTPS için 443) çeker; bu yüzden bu adresteki hiçbir sayfa hiçbir kapsamda taranmaz, bölüm ya da tek sayfa kapsamı da kaynaklarınızın bu adrese ait tüm sayfa satırlarını dışarıda bırakır. Kapsama güvenmeden önce varsayılan bağlantı noktasındaki bir asıl web sitesi kullanın.",
};
