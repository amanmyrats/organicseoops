// D458: agent-authored Turkish ships to production; the saved preference decides the interface language.
export function draftProductLanguage(preference: unknown): 'en' | 'tr' {
  return preference === 'tr' ? 'tr' : 'en';
}

export function isProductLanguageResult(value: Record<string, unknown>): value is Record<string, unknown> & {
  language: 'en' | 'tr'; current_ui_language: 'en' | 'tr'; current_email_language: 'en' | 'tr';
} {
  return (value['language'] === 'en' || value['language'] === 'tr')
    && (value['current_ui_language'] === 'en' || (value['language'] === 'tr' && value['current_ui_language'] === 'tr'))
    && (value['current_email_language'] === 'en' || (value['language'] === 'tr' && value['current_email_language'] === 'tr'));
}
