import { ModelUse, modelRecommendation } from './model-recommendations';

describe('Model recommendations', () => {
  const uses: ModelUse[] = ['drafting', 'synthesis', 'visibility', 'catalog', 'shortText', 'research', 'codePatch', 'reportSummary', 'clusterNaming'];

  it.each(uses)('gives plain English and Turkish advice for %s', (use) => {
    const en = modelRecommendation(use, 'en'), tr = modelRecommendation(use, 'tr');
    expect(en).toMatch(/^Recommended/); expect(tr).toMatch(/^Önerilen/);
    expect(en).not.toBe(tr);
    expect(modelRecommendation(use, 'de')).toBe(en);
  });

  it.each(uses)('states per-1M-token prices for %s', (use) => {
    expect(modelRecommendation(use, 'en')).toMatch(/\$\d/);
    expect(modelRecommendation(use, 'tr')).toMatch(/\d USD/);
  });
});
