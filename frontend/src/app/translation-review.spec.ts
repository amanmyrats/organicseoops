import { environment } from '../environments/environment';
import { draftProductLanguage } from './product-language';
import { reviewedText } from './translation-review';

// D458: agent-authored Turkish is production text; no reviewed-catalog gate remains.
describe('Trusted agent Turkish (D458)', () => {
  const dictionary = { Save: 'Kaydet' };

  it.each([false, true])('serves dictionary Turkish and follows the saved preference when production=%s', (production) => {
    const build = environment as { production: boolean }, previous = build.production;
    try {
      build.production = production;
      expect(reviewedText(dictionary, 'Save')).toBe('Kaydet');
      expect(reviewedText(dictionary, 'Missing key')).toBe('Missing key');
      expect(draftProductLanguage('tr')).toBe('tr');
      expect(draftProductLanguage('en')).toBe('en');
      for (const invalid of [['tr'], 'de', null, undefined, 1]) expect(draftProductLanguage(invalid)).toBe('en');
    } finally { build.production = previous; }
  });
});
