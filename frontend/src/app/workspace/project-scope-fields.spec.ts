import { describe, expect, it } from 'vitest';
import { nonDefaultPort, scopeExamples, scopePathProblem, scopeSummary, subdomainsBlocked, usesPath } from './project-scope-fields';

describe('project scope helpers', () => {
  it('needs a path only in the path and exact-URL modes', () => {
    expect(['domain', 'subdomains', 'path', 'exact_url'].map((mode) => usesPath(mode as never))).toEqual([false, false, true, true]);
    expect(scopePathProblem('domain', 'anything ?')).toBe('');
  });

  it('refuses paths the server would refuse', () => {
    for (const bad of ['blog', '//blog', '/blog?x=1', '/blog#top', '/a b', '/a\\b', '/a/../b', '/a/%2e%2e/b', '/' + 'a'.repeat(200)]) {
      expect(scopePathProblem('path', bad), bad).not.toBe('');
    }
    expect(scopePathProblem('path', '/')).toContain('whole site');
    expect(scopePathProblem('path', '//')).not.toBe('');
    expect(scopePathProblem('exact_url', '/')).toBe('');
    expect(scopePathProblem('path', ' /blog/ ')).toBe('');
    expect(scopePathProblem('exact_url', '/pricing/')).toBe('');
    expect(scopePathProblem('path', '/blog/çay')).toBe('');
  });

  it('blocks the subdomain scope for IP literals and single-label hosts only', () => {
    expect(subdomainsBlocked('https://127.0.0.1')).toBe(true);
    expect(subdomainsBlocked('https://[::1]')).toBe(true);
    expect(subdomainsBlocked('http://intranet')).toBe(true);
    expect(subdomainsBlocked('not a url')).toBe(true);
    expect(subdomainsBlocked('https://example.com')).toBe(false);
    expect(subdomainsBlocked('https://www.example.co.uk')).toBe(false);
  });

  it('lists what each mode includes and leaves out', () => {
    const origin = 'https://example.com';
    expect(scopeExamples(origin, 'domain', '', 'http_and_https')).toEqual({
      inside: ['https://example.com/', 'https://example.com/blog/post', 'http://example.com/'],
      outside: ['https://blog.example.com/'],
    });
    expect(scopeExamples(origin, 'subdomains', '', 'configured_only')).toEqual({
      inside: ['https://example.com/', 'https://example.com/blog/post', 'https://blog.example.com/'],
      outside: ['https://other-site.example/', 'http://example.com/'],
    });
    expect(scopeExamples(origin, 'path', '/blog/', 'http_and_https')).toEqual({
      inside: ['https://example.com/blog', 'https://example.com/blog/post', 'http://example.com/blog'],
      outside: ['https://example.com/blog-archive', 'https://example.com/'],
    });
    expect(scopeExamples(origin, 'exact_url', '/pricing', 'configured_only')).toEqual({
      inside: ['https://example.com/pricing'],
      outside: ['https://example.com/pricing/', 'https://example.com/', 'http://example.com/pricing'],
    });
    expect(scopeExamples(origin, 'exact_url', '/pricing/', 'configured_only')?.outside[0]).toBe('https://example.com/pricing');
    expect(scopeExamples(origin, 'exact_url', '/', 'configured_only')?.outside[0]).toBe('https://example.com/pricing');
    // A bad or empty path falls back to a placeholder instead of showing a wrong example.
    expect(scopeExamples(origin, 'path', '', 'configured_only')?.inside[0]).toBe('https://example.com/blog');
    expect(scopeExamples(origin, 'path', '/a?b', 'configured_only')?.inside[0]).toBe('https://example.com/blog');
    expect(scopeExamples('not a url', 'domain', '', 'configured_only')).toBeNull();
    // An IP host has no subdomain example.
    expect(scopeExamples('http://10.0.0.1', 'domain', '', 'configured_only')?.outside[0]).toBe('http://other-site.example/');
  });

  it('never lists one URL as both included and left out', () => {
    const cases: [string, string][] = [
      ['path', '/pricing'], ['path', '/pricing/'], ['path', '/blog'], ['path', '/blog-archive'], ['path', '/'], ['path', ''],
      ['exact_url', '/'], ['exact_url', '/pricing'], ['exact_url', '/pricing/'], ['exact_url', '/blog'],
      ['domain', ''], ['subdomains', ''],
    ];
    for (const origin of ['https://example.com', 'http://example.com', 'http://10.0.0.1']) {
      for (const [mode, path] of cases) {
        for (const protocol of ['http_and_https', 'configured_only'] as const) {
          const sample = scopeExamples(origin, mode as never, path, protocol)!;
          const both = sample.inside.filter((url) => sample.outside.includes(url));
          expect(both, `${origin} ${mode} ${path} ${protocol}`).toEqual([]);
        }
      }
    }
  });

  it('shows no included example for a website on a non-default port', () => {
    expect(nonDefaultPort('https://example.com:8443')).toBe('8443');
    expect(nonDefaultPort('http://[::1]:8080')).toBe('8080');
    expect(nonDefaultPort('https://example.com:443')).toBe('');
    expect(nonDefaultPort('http://example.com:80')).toBe('');
    expect(nonDefaultPort('https://example.com')).toBe('');
    expect(nonDefaultPort('not a url')).toBe('');
    expect(scopeExamples('https://example.com:8443', 'path', '/blog', 'http_and_https')).toBeNull();
    expect(scopeExamples('https://example.com:443', 'domain', '', 'configured_only')?.inside[0]).toBe('https://example.com/');
  });

  it('describes a saved scope in English and Turkish', () => {
    const saved = { scope_mode: 'path', scope_path: '/blog', scope_protocol: 'configured_only' } as const;
    expect(scopeSummary(saved, 'en')).toBe('Only pages under /blog · configured protocol only');
    expect(scopeSummary(saved, 'tr')).toBe('Yalnızca şu yolun altındaki sayfalar /blog · yalnızca yapılandırılan protokol');
    expect(scopeSummary({ scope_mode: 'domain', scope_path: '', scope_protocol: 'http_and_https' }, 'en')).toBe('The whole domain · HTTP and HTTPS');
    expect(scopeSummary({ scope_mode: 'exact_url', scope_path: '/pricing', scope_protocol: 'http_and_https' }, 'tr')).toBe('Yalnızca şu sayfa /pricing · HTTP ve HTTPS');
  });
});
