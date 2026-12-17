import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LessonPlanDownloadDay } from './lesson-plan-download-day.entity';
import { LessonPlanStatsController } from './lesson-plan-stats.controller';
import { LessonPlanStatsService } from './lesson-plan-stats.service';

@Module({
  imports: [TypeOrmModule.forFeature([LessonPlanDownloadDay])],
  controllers: [LessonPlanStatsController],
  providers: [LessonPlanStatsService],
})
export class LessonPlanStatsModule {}
