export const indicators = [
  {
    indicator: 'unemployment_rate',
    description: 'national annual unemployment rate, percent of the labour force',
    period: 'annual',
    unit: 'percent',
    eurostat: { dataset: 'une_rt_a', unit: 'PC_ACT', age: 'Y15-74' },
    subject: /(?:^| )(?:(?:нивото|равнището|процентът) на )?безработица(?:та)?\.?(?= |$)/u,
  },
  {
    indicator: 'population',
    description: 'total national population on January 1, number of persons',
    period: 'january_1',
    unit: 'persons',
    eurostat: { dataset: 'demo_pjan', unit: 'NR', age: 'TOTAL' },
    subject: /(?:^| )населението\.?(?= |$)/u,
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

// Azure sometimes emits the final ordinal as a digit. Require a singular year
// marker for digits, so two dates or a duration cannot become a single year.
const splitYear = /((?:^| )(?:през|за|януари) )(20[12])0 и ([1-9])(?= (?:година|г\.?)(?: |$))/u;
const ordinals = ['първа', 'втора', 'трета', 'четвърта', 'пета', 'шеста', 'седма', 'осма', 'девета'];
function normalizeYear(text: string) {
  return text.replace(splitYear, '$1$2$3')
    .replace(/((?:^| )(?:през|за|януари) )((?:19|20)\d{2})-та(?= |$)/u, '$1$2')
    .replace(/((?:^| )(?:през|за|януари) )(20[12]0|2, 20|две хиляди (?:и )?два(?:десет|йсет)) и ([а-я]+)(?= |$)/u,
      (original, prefix: string, decade: string, ordinal: string) => {
        const index = ordinals.indexOf(ordinal);
        if (index < 0) return original;
        return prefix + ((decade === '2010' ? 2010 : 2020) + index + 1);
      });
}

const countryPattern = /(?:^| )(?:в|на) българия\.?(?= |$)/u;

// Only the immediately preceding topic or direct question can supply missing details.
const topicStart = /^(?:(?:говорим|говоря|става дума|да поговорим|а) )?за /u;
function topicPrefix(context: string, definition: Indicator, answer: string) {
  const topic = context.toLowerCase().replace(/\s+/gu, ' ').replace(/[?!]$/u, '').replace(/\.$/u, '');
  const question = /^какв[ао] (?:беше|е) (безработицата|населението) (.+)$/u.exec(topic);
  if (question && (!context.endsWith('?') || !definition.subject.test(question[1]))) return null;
  const focus = question ? question[2] : topic.replace(topicStart, '');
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
    const scaled = /^(\d{1,3})(?:[.,](\d{1,3}))? (милиона|хиляди)(?: души| жители| човека)?$/u.exec(text);
    if (scaled) {
      const places = scaled[3] === 'милиона' ? 6 : 3;
      return Number(scaled[1] + (scaled[2] ?? '').padEnd(places, '0'));
    }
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

// Azure split numeric years sometimes cause a null model proposal. Require
// complete, explicit scope in the quote itself before recovering a statistic.
export function recoverSplitYear(quote: string, before: string): Statistic | null {
  if (!splitYear.test(quote.toLowerCase())) return null;
  // A country can be explicit even when the previous topic limits the population.
  const topic = before.trim().toLowerCase().split(/(?<=[.!?])\s+/u).at(-1) ?? '';
  for (const definition of indicators) {
    const direct = parseStatement(definition, quote);
    if (!direct?.normalizedYear || !direct.country || direct.uncertainWording) continue;
    if (topicStart.test(topic)) {
      const scope = topic.replace(topicStart, '').replace(definition.subject, '').trim();
      if (scope && topicPrefix(scope, definition, quote) === null) return null;
    }
    const qualified = definition.subject.test(topic) && /(?:^| )(?:сред|при|младежка(?:та)?) /u.test(topic);
    if (qualified || /^(?:а )?(?:сред|при) /u.test(topic)) return null;
    return direct;
  }
  return null;
}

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

// Only discard a complete, neutral transition. Additional scope ("сред младите",
// "в София", etc.) must stay attached to the claim for validation.
export function isIntroduction(text: string) {
  const lead = text.toLowerCase().replace(/[,\s]+/gu, ' ').trim();
  return /^(?:и така|всъщност|например|разбира се|искам да отбележа че)$/u.test(lead)
    || /^(?:по данни на|според) (?:евростат|нси)$/u.test(lead)
    || /^(?:нека |да )?(?:обаче )?(?:се върнем|погледнем) (?:малко )?(?:по[- ]?)?назад$/u.test(lead)
    || /^ако (?:погледнем|разгледаме|видим)(?: обаче)?(?: официалните)?(?: ситуацията| данните| данни| цифрите)?(?: (?:малко )?по[- ]назад)?$/u.test(lead)
    || /^(?:що се отнася до|(?:нека |да )?поговорим за|(?:друг )?(?:сериозен )?проблем е) (?:пазара на труда|демографията|демографската криза|икономиката)$/u.test(lead);
}

function statementBody(text: string) {
  const clean = text.replace(/^(?:говорим|говоря|става дума|нека поговорим) за българия /u, 'в българия ');
  const lead = /^(.{1,120}?) (?=(?:\d|през |за \d|към |на (?:\d|първи)|в българия |безработицата |населението ))/u.exec(clean);
  if (!lead) return { body: clean, uncertain: false };
  const body = clean.slice(lead[0].length);
  if (isIntroduction(lead[1])) return { body, uncertain: false };
  // Short, unrecognized speech fragments permit a reference only.
  const fragment = /^[а-я-]+(?: [а-я-]+){0,3}$/u.test(lead[1]);
  const scope = /(?:^| )(?:не|нито|няма|само|сред|при|на|в|за|от|до|под|над|спрямо|ако|че|без|през|към|между|безработица\S*|население\S*)(?: |$)/u;
  if (fragment && !scope.test(lead[1]) && /^(?:през|за|към) /u.test(body) && countryPattern.test(body)) {
    return { body, uncertain: true };
  }
  return { body: clean, uncertain: false };
}

function parseStatement({ indicator, period, unit, subject }: Indicator, quote: string): Statistic | null {
  const cleaned = quote.toLowerCase().replace(/\s+/gu, ' ').trim().replace(/[.!]$/u, '')
    .replace(/(?<!\d), |, (?=[а-я])/gu, ' ')
    .replace(/(?<= )01[-/]01(?:[-/]| )(?=\d{4})/u, '1 януари ');
  const normalized = normalizeYear(cleaned);
  const { body, uncertain } = statementBody(normalized);
  const date = periods[period].exec(body);
  if (!date) return null;
  const withoutDate = body.replace(date[0], '').trim();
  const country = countryPattern.test(withoutDate) ? 'BG' : null;
  const statement = withoutDate.replace(countryPattern, '').trim();
  if (!subject.test(statement)) return null;

  // Check each field independently of word order. Anything left over (e.g.
  // "сред младежите", "не", "над", a second value) prevents an exact match.
  const noisyVerb = /\. на се равнява на /u.test(body);
  const rest = statement.replace(subject, '').trim();
  const predicate = /(?:^| )(?:е била|е било|е|бе|беше|възлиза на|възлизаше на|се равнява на|се равняваше на)(?= |$)/u;
  const phrase = noisyVerb ? rest.replace(/^на /u, '') : rest;
  const verb = predicate.exec(phrase);
  if (verb && verb.index && verb.index + verb[0].length !== phrase.length) return null;
  const assertion = phrase.replace(predicate, '').trim();
  const amount = assertion.replace(/^(?:около|приблизително|горе-долу) /u, '');
  const value = parseValue[unit](amount);
  if (value === null) return null;
  return {
    indicator, country, period, year: Number(date[1]), value, unit,
    ...(normalized !== cleaned && { normalizedYear: true }),
    ...(assertion !== amount && { approximate: true }),
    ...(noisyVerb || uncertain || !verb ? { uncertainWording: true } : {}),
  };
}
