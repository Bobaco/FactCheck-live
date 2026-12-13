export interface FixtureResult {
  verdict: 'SUPPORTED';
  evidence: string;
  explanation: string;
}

export interface FixtureCheck {
  id: string;
  mode: 'fixture';
  transcript: string;
  status: 'pending' | 'completed' | 'failed';
  result: FixtureResult | null;
}

export const SAMPLE_TRANSCRIPT = 'Две плюс две е четири.';

export const SAMPLE_RESULT: FixtureResult = {
  verdict: 'SUPPORTED',
  evidence: '2 + 2 = 4',
  explanation: 'Примерното твърдение съвпада с аритметичното равенство.',
};
