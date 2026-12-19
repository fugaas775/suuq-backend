import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
import { LessonPlanStatsService } from './lesson-plan-stats.service';

export class PlanDownloadDto {
  @IsOptional()
  @IsBoolean()
  first?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(200)
  lessons?: number;

  /** The plan was made in the English medium for a Somali-medium grade. */
  @IsOptional()
  @IsBoolean()
  english?: boolean;
}

export class PlanStatsKeyDto {
  @IsString()
  @Length(16, 128)
  key!: string;
}

/**
 * Counting the teachers helped by the free weekly lesson-plan maker
 * (pos.suuq-s.com/lesson-plans). The maker has no accounts, so the count is
 * anonymous: the page says "a PDF was made" (and whether it is that phone's
 * first), a day's number goes up, and nothing about the teacher or the plan
 * is stored. Many teachers share one school or carrier address, so the
 * throttle is loose; the worst a caller can do is nudge a counter.
 */
@ApiTags('lesson-plan-stats')
@Controller('lesson-plan-stats')
export class LessonPlanStatsController {
  constructor(private readonly service: LessonPlanStatsService) {}

  @Post('download')
  @HttpCode(204)
  @Throttle({ default: { limit: 300, ttl: 3_600_000 } })
  @ApiOperation({ summary: 'A weekly plan PDF was made (anonymous counter)' })
  async download(@Body() dto: PlanDownloadDto): Promise<void> {
    await this.service.recordDownload(
      dto.first === true,
      dto.lessons ?? 0,
      dto.english === true,
    );
  }

  @Get('public')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @ApiOperation({ summary: 'Total downloads, for the maker’s own page' })
  publicTotals() {
    return this.service.publicTotals();
  }

  @Post('summary')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'The owner’s numbers (private key in the body)' })
  summary(@Body() dto: PlanStatsKeyDto) {
    return this.service.summary(dto.key);
  }
}
