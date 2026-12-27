import { expect, test } from 'vitest';
import { normalizeStatistic } from '../src/claims/statistics.js';

test.each([
  ['През 2024 година безработицата в България беше 15%.', 2024, 15],
  ['През 2024 г. безработицата в България е била 15%.', 2024, 15],
  ['В България през 2023 г. безработицата е 4,2 процента.', 2023, 4.2],
  ['Безработицата в България е 4.2 % през 2024 г.', 2024, 4.2],
  ['Равнището на безработица в България за 2022 г. е 0%.', 2022, 0],
  ['През 2024 г. безработицата в България. Бе 4,2 на сто.', 2024, 4.2],
])('grounds the annual rate in the quote: %s', (quote, year, value) => {
  expect(normalizeStatistic('unemployment_rate', quote)).toEqual({
    indicator: 'unemployment_rate', country: 'BG', period: 'annual', year, value, unit: 'percent',
  });
});

test.each([
  ['2020 и четвърта', 2024],
  ['2, 20 и трета година', 2023],
  ['две хиляди двадесет и пета година', 2025],
  ['2024-та година', 2024],
] as const)('normalizes a single spoken year (%s) without altering the rate', (spoken, year) => {
  const quote = `През ${spoken} безработицата в България се равнява на 8.9%.`;
  expect(normalizeStatistic('unemployment_rate', quote)).toMatchObject({
    year, value: 8.9, normalizedYear: true,
  });
});

test.each([
  'През 2020 и 2024 година безработицата в България беше 15%.',
  'През 2021 и четвърта година безработицата в България беше 15%.',
  'През 2, 20 и нещо година безработицата в България беше 15%.',
  'През 2020 и четвърта година безработицата в България не се равнява на 15%.',
  'Безработицата в България миналата година беше 15%.',
  'През 2024 г. безработицата в Румъния беше 15%.',
  'През 2024 г. инфлацията в България беше 15%.',
  'През 2024 г. младежката безработица в България беше 15%.',
  'През май 2024 г. безработицата в България беше 15%.',
  'През 2024 г. безработицата в България не беше 15%.',
  'През 2024 г. безработицата в България беше над 15%.',
  'През 2024 г. безработицата в България нарасна с 15%.',
  'През 2024 г. безработицата в България беше 15 процентни пункта.',
  'През 2024 г. безработицата в България беше 15.',
  'През 2024 г. безработицата в България беше -1%.',
  'През 2024 г. безработицата в България беше 100,1%.',
  'През 2023 и 2024 г. безработицата в България беше 5% и 4%.',
])('does not turn unsupported speech into an exact national rate: %s', quote => {
  expect(normalizeStatistic('unemployment_rate', quote)).toBeNull();
});

test('never assigns Bulgaria to an unscoped claim', () => {
  const quote = 'През 2024 г. безработицата беше 15%.';
  expect(normalizeStatistic('unemployment_rate', quote)).toMatchObject({ country: null, value: 15 });
  expect(normalizeStatistic('unemployment_rate', quote, 'Говорим за Румъния.')).toBeNull();
});

test.each([
  ['Към 1 януари 2024 г. населението на България е 6 400 123 души.', 2024, 6400123],
  ['Към 1 януари 2024 г. населението на България е било 6 400 123 души.', 2024, 6400123],
  ['Населението в България на първи януари 2023 година беше 6500000.', 2023, 6500000],
  ['Населението на България е 6 500 000 жители към 01.01.2022 г.', 2022, 6500000],
])('grounds the January population in the quote: %s', (quote, year, value) => {
  expect(normalizeStatistic('population', quote)).toEqual({
    indicator: 'population', country: 'BG', period: 'january_1', year, value, unit: 'persons',
  });
});

test.each([
  'През 2024 г. населението на България е 6400123 души.',
  'Към 1 юни 2024 г. населението на България е 6400123 души.',
  'Към 1 януари 2024 г. населението на София е 6400123 души.',
  'Към 1 януари 2024 г. населението на България е под 6 милиона.',
  'Към 1 януари 2024 г. населението на България е 6 40 012 души.',
  'Към 1 януари 2024 г. населението на България е 6,4%.',
  'Към 1 януари 2024 г. населението на България е 6,4.',
  'Към 1 януари 2024 г. безработицата в България е 15%.',
  'През 2024 г. безработицата в България е 15%.',
])('rejects a mismatched population, date or unit: %s', quote => {
  expect(normalizeStatistic('population', quote)).toBeNull();
});

test.each([
  '4,2 процента е безработицата в България през 2024 г.',
  'В България безработицата през 2024 година се равняваше на 4.2%.',
  'Според Евростат, 4,2% беше безработицата в България през 2024 г.',
])('accepts different word orders without changing the amount: %s', quote => {
  expect(normalizeStatistic('unemployment_rate', quote)).toEqual({
    indicator: 'unemployment_rate', year: 2024, value: 4.2, country: 'BG', period: 'annual', unit: 'percent',
  });
});

test.each([
  ['6,4 милиона', 6400000],
  ['650 хиляди', 650000],
  ['6.405 милиона', 6405000],
])('validates scaled counts on January 1 (%s)', (amount, value) => {
  expect(normalizeStatistic('population', `На 01-01-2024 населението на България беше ${amount} души.`))
    .toMatchObject({ year: 2024, country: 'BG', value });
});

test.each(['2020 и 3', '2020 и 12 година', '2020 и 2023 година', '2021 и 3 година', '2020 и 3 години'])(
  'does not combine an ambiguous pair of numbers (%s)', date => {
    expect(normalizeStatistic('unemployment_rate', `През ${date} безработицата в България беше 15%.`)).toBeNull();
  });
