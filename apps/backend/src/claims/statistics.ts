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
    description: 'total national population on January 1, number of persons',
    period: 'january_1',
    unit: 'persons',
    eurostat: { dataset: 'demo_pjan', unit: 'NR', age: 'TOTAL' },
    subject: /^населението\.? /u,
  },
] as const;

type Indicator = typeof indicators[number];
export type Statistic = Pick<Indicator, 'indicator' | 'unit' | 'period'> & {
  country: 'BG' | null;
  year: number;
  value: number;
  normalizedYear?: true;
  approximate?: true;
  uncertainWording?: true;
  context?: string;
};

const periods = {
  annual: /(?:^| )(?:през|за) ((?:19|20)\d{2})(?: година| г\.?)?(?= |$)/u,
  january_1: /(?:^| )(?:към|на) (?:(?:0?1|първи) януари |01\.01\.)((?:19|20)\d{2})(?: година| г\.?)?(?= |$)/u,
};

// Accept a decade plus a feminine ordinal in a date, never two calendar years.
const ordinals = ['първа', 'втора', 'трета', 'четвърта', 'пета', 'шеста', 'седма', 'осма', 'девета'];
function normalizeYear(text: string) {
  return text.replace(/((?:^| )(?:през|за|януари) )((?:19|20)\d{2})-та(?= |$)/u, '$1$2')
    .replace(/((?:^| )(?:през|за|януари) )(20[12]0|2, 20|две хиляди (?:и )?два(?:десет|йсет)) и ([а-я]+)(?= |$)/u,
      (original, prefix: string, decade: string, ordinal: string) => {
        const index = ordinals.indexOf(ordinal);
        if (index < 0) return original;
        return prefix + ((decade === '2010' ? 2010 : 2020) + index + 1);
      });
}

const countryPattern = /(?:^| )(?:в|на) българия\.?(?= |$)/u;

// Only the immediately preceding topic or direct question can supply missing details.
function topicPrefix(context: string, definition: Indicator, answer: string) {
  const topic = context.toLowerCase().replace(/\s+/gu, ' ').replace(/[?!]$/u, '').replace(/\.$/u, '');
  const question = /^какв[ао] (?:беше|е) (безработицата|населението) (.+)$/u.exec(topic);
  if (question && (!context.endsWith('?') || !definition.subject.test(question[1] + ' '))) return null;
  const focus = question ? question[2] : topic.replace(/^(?:(?:говорим|говоря|става дума|да поговорим|а) )?за /u, '');
  const scope = focus.replace(/^българия(?= |$)/u, 'в българия').replace(/^(?=\d{4}(?: |$))/u, 'през ');
  // A topic may supply scope, never a claimed value, predicate, subgroup or negation.
  if (normalizeYear(scope).replace(periods[definition.period], '').replace(countryPattern, '').trim()) return null;
  if (!question || definition.subject.test(answer.toLowerCase())) return scope;
  // A direct answer to "Каква беше ...?" may contain just the amount.
  const amountOnly = /^(?:\d|около |приблизително |горе-долу )/iu.test(answer);
  return question[1] + ' ' + scope + (amountOnly ? ' е' : '');
}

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
export function normalizeStatistic(id: unknown, quote: string, before = ''): Statistic | null {
  if (id === null) return null;
  const definition = indicators.find(entry => entry.indicator === id);
  if (!definition) throw new Error('Invalid statistical indicator');
  const direct = parseStatement(definition, quote);
  if (direct?.country || !before.trim()) return direct;
  const context = /(?:^|[.!?]\s+)([^.!?]{1,120}(?:\.)?[!?]?)$/u.exec(before.trim())?.[1];
  if (!context) return null;
  const prefix = topicPrefix(context, definition, quote);
  if (!prefix) {
    // A conflicting topic must not become a Bulgarian reference by default.
    return /(?:^| )(?:за|в|през|към) |[?]$/iu.test(context) ? null : direct;
  }
  const contextual = parseStatement(definition, prefix + ' ' + quote);
  return contextual && { ...contextual, context };
}

function parseStatement({ indicator, period, unit, subject }: Indicator, quote: string): Statistic | null {
  const original = quote.toLowerCase().replace(/\s+/gu, ' ').replace(/[.!]$/u, '');
  const text = normalizeYear(original);
  const date = periods[period].exec(text);
  if (!date) return null;
  const withoutDate = text.replace(date[0], '').trim();
  const country = countryPattern.test(withoutDate) ? 'BG' : null;

  const statement = withoutDate.replace(countryPattern, '').trim();
  if (!subject.test(statement)) return null;
  const uncertainWording = /\. на се равнява на /u.test(text);
  const predicate = statement.replace(subject, '');
  const assertion = /^(?:е била|е било|е|бе|беше|възлиза на|се равнява на) (.+)$/u.exec(
    uncertainWording ? predicate.replace(/^на /u, '') : predicate,
  );
  if (!assertion) return null;
  const amount = assertion[1].replace(/^(?:около|приблизително|горе-долу) /u, '');
  const value = parseValue[unit](amount);
  if (value === null) return null;
  return {
    indicator, country, period, year: Number(date[1]), value, unit,
    ...(text !== original && { normalizedYear: true }),
    ...(assertion[1] !== amount && { approximate: true }),
    ...(uncertainWording && { uncertainWording: true }),
  };
}
