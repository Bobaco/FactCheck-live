import type { EurostatLookup } from '../src/evidence/eurostat.js';

export const unemployment: EurostatLookup = {
  indicator: 'unemployment_rate', period: 'annual', unit: 'percent', country: 'BG', year: 2024,
};
export const population: EurostatLookup = {
  indicator: 'population', period: 'january_1', unit: 'persons', country: 'BG', year: 2024,
};

export function proposedRate(value: number, year = 2024, approximate = false) {
  return { indicator: 'unemployment_rate', country: 'BG', year, value, unit: 'percent', approximate };
}

export function proposedPopulation(value: number, year = 2024) {
  return { indicator: 'population', country: 'BG', year, value, unit: 'persons', approximate: false };
}

// Synthetic single-cell JSON-stat response. Axis order varies by series.
export function dataset(series = unemployment) {
  const people = series.indicator === 'population';
  const dimensions = {
    freq: 'A', ...(people ? { unit: 'NR', age: 'TOTAL' } : { age: 'Y15-74', unit: 'PC_ACT' }),
    sex: 'T', geo: 'BG', time: String(series.year),
  };
  return {
    class: 'dataset', version: '2.0', source: 'ESTAT', updated: '2025-03-01T10:00:00+0100',
    extension: { id: people ? 'DEMO_PJAN' : 'UNE_RT_A' },
    id: Object.keys(dimensions), size: [1, 1, 1, 1, 1, 1],
    dimension: Object.fromEntries(Object.entries(dimensions).map(([id, code]) =>
      [id, { category: { index: { [code]: 0 } } }])),
    value: { 0: people ? 6500000 : 4.5 },
  };
}
