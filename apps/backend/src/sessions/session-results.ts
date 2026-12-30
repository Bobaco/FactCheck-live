import { ApiProperty } from '@nestjs/swagger';
import { indicators } from '../claims/statistics.js';
import type { Statistic } from '../claims/statistics.js';
import { assessmentReasons, type Assessment } from '../claims/verify-claim.js';

class LiveStatistic {
  @ApiProperty({ enum: indicators.map(i => i.indicator) })
  indicator!: Statistic['indicator'];

  @ApiProperty({ enum: indicators.map(i => i.period) })
  period!: Statistic['period'];

  @ApiProperty({ type: String, nullable: true, description: 'BG or null when the speaker omitted the country.' })
  country!: Statistic['country'];

  @ApiProperty({ type: Number, example: 2024 })
  year!: number;

  @ApiProperty({ type: Number, example: 4 })
  value!: number;

  @ApiProperty({ enum: indicators.map(i => i.unit) })
  unit!: Statistic['unit'];

  @ApiProperty({ type: Boolean })
  approximate!: boolean;

  @ApiProperty({ type: Boolean })
  normalizedYear!: boolean;
}

class LiveEvidence {
  @ApiProperty({ type: String, example: 'Eurostat' })
  publisher!: string;

  @ApiProperty({ type: String, format: 'uri', description: 'Exact series and period used for this check.' })
  url!: string;

  @ApiProperty({ type: String, example: 'BG' })
  country!: string;

  @ApiProperty({ type: Number, nullable: true, example: 4.2 })
  value!: number | null;

  @ApiProperty({ type: String, nullable: true, description: 'Observation flags. b indicates a break in series.' })
  flags!: string | null;
}

class LiveClaim {
  @ApiProperty({ type: String, format: 'uuid', description: 'Stable across polls and retries.' })
  id!: string;

  @ApiProperty({ type: String, example: 'През 2024 г. безработицата в България беше 4%.' })
  quote!: string;

  @ApiProperty({ enum: ['pending', 'completed', 'failed'] })
  status!: 'pending' | 'completed' | 'failed';

  @ApiProperty({ type: String, nullable: true, enum: ['SUPPORTED', 'REFUTED', 'INSUFFICIENT_EVIDENCE', null] })
  verdict!: Assessment['verdict'] | null;

  @ApiProperty({ type: String, nullable: true, example: 'rounded_match',
    enum: [...assessmentReasons, 'verification_failed', null],
    description: 'Explanation code for the client. Null while pending.' })
  reason!: Assessment['reason'] | 'verification_failed' | null;

  @ApiProperty({ type: LiveStatistic, nullable: true })
  statistic!: LiveStatistic | null;

  @ApiProperty({ type: LiveEvidence, nullable: true })
  evidence!: LiveEvidence | null;

  @ApiProperty({ type: Number, nullable: true, example: 0.2,
    description: 'Absolute difference in percentage points or persons when both values exist.' })
  difference!: number | null;
}

export class SessionResults {
  @ApiProperty({ type: Boolean, description: 'Keep polling after Stop while extraction or verification is pending.' })
  hasPendingWork!: boolean;

  @ApiProperty({ type: Number })
  pendingExtractions!: number;

  @ApiProperty({ type: Number })
  failedExtractions!: number;

  @ApiProperty({ type: Number, description: 'Segments recorded without claim extraction.' })
  disabledSegments!: number;

  @ApiProperty({ type: [LiveClaim], description: 'Claims in transcript order, including unfinished checks.' })
  claims!: LiveClaim[];
}
