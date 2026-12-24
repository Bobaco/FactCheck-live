import { ApiProperty } from '@nestjs/swagger';

export class FixtureResult {
  @ApiProperty({ enum: ['SUPPORTED'] })
  declare verdict: 'SUPPORTED';

  @ApiProperty()
  declare evidence: string;

  @ApiProperty()
  declare explanation: string;
}

const statuses = ['pending', 'completed', 'failed'] as const;

export class FixtureCheck {
  @ApiProperty({ format: 'uuid' })
  declare id: string;

  @ApiProperty({ enum: ['fixture'] })
  declare mode: 'fixture';

  @ApiProperty()
  declare transcript: string;

  @ApiProperty({ enum: [...statuses] })
  declare status: typeof statuses[number];

  @ApiProperty({ type: FixtureResult, nullable: true })
  declare result: FixtureResult | null;
}

export const SAMPLE_TRANSCRIPT = 'Две плюс две е четири.';

export const SAMPLE_RESULT: FixtureResult = {
  verdict: 'SUPPORTED',
  evidence: '2 + 2 = 4',
  explanation: 'Примерното твърдение съвпада с аритметичното равенство.',
};
