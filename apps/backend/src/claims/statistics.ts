export const indicators = [
  {
    indicator: 'unemployment_rate',
    description: 'national annual unemployment rate, percent of the labour force',
    period: 'annual',
    unit: 'percent',
    eurostat: { dataset: 'une_rt_a', unit: 'PC_ACT', age: 'Y15-74' },
    subject: /^(?:(?:нивото|равнището|процентът) на )?безработица(?:та)?\.? /u,
  },
  {
    indicator: 'population',
    description: 'total national population on January 1, exact number of persons',
    period: 'january_1',
    unit: 'persons',
    eurostat: { dataset: 'demo_pjan', unit: 'NR', age: 'TOTAL' },
    subject: /^населението\.? /u,
  },
] as const;

type Indicator = typeof indicators[number];
export type Statistic = Pick<Indicator, 'indicator' | 'unit' | 'period'> & {
  country: 'BG';
  year: number;
  value: number;
};

const periods = {
  annual: /(?:^| )(?:през|за) ((?:19|20)\d{2})(?: година| г\.?)?(?= |$)/u,
  january_1: /(?:^| )(?:към|на) (?:(?:0?1|първи) януари |01\.01\.)((?:19|20)\d{2})(?: година| г\.?)?(?= |$)/u,
};

const parseValue = {
  persons(text: string) {
    const count = /^(\d{1,3}(?: \d{3})+|\d+)(?: души| жители| човека)?$/u.exec(text);
    if (!count) return null;
    const value = Number(count[1].replaceAll(' ', ''));
    return Number.isSafeInteger(value) ? value : null;
  },
  percent(text: string) {
    const rate = /^(\d{1,3}(?:[.,]\d{1,2})?)(?: ?%| процента?| на сто)$/u.exec(text);
    if (!rate) return null;
    const value = Number(rate[1].replace(',', '.'));
    return value <= 100 ? value : null;
  },
};

// The model selects a definition. All numbers must come from the verified quote.
// Leave qualifiers in place so subgroups, negations and changes fail the exact match.
export function normalizeStatistic(id: unknown, quote: string): Statistic | null {
  if (id === null) return null;
  const definition = indicators.find(entry => entry.indicator === id);
  if (!definition) throw new Error('Invalid statistical indicator');
  const { indicator, period, unit, subject } = definition;
  const text = quote.toLowerCase().replace(/\s+/gu, ' ').replace(/[.!]$/u, '');
  const date = periods[period].exec(text);
  if (!date) return null;
  const withoutDate = text.replace(date[0], '').trim();
  const country = /(?:^| )(?:в|на) българия\.?(?= |$)/u;
  if (!country.test(withoutDate)) return null;

  const statement = withoutDate.replace(country, '').trim();
  if (!subject.test(statement)) return null;
  const assertion = /^(?:е била|е било|е|бе|беше|възлиза на) (.+)$/u.exec(statement.replace(subject, ''));
  if (!assertion) return null;
  const value = parseValue[unit](assertion[1]);
  if (value === null) return null;
  return { indicator, country: 'BG', period, year: Number(date[1]), value, unit };
}
