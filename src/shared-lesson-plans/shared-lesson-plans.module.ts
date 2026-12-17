import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SharedLessonPlan } from './entities/shared-lesson-plan.entity';
import { SharedLessonPlansController } from './shared-lesson-plans.controller';
import { SharedLessonPlansService } from './shared-lesson-plans.service';

@Module({
  imports: [TypeOrmModule.forFeature([SharedLessonPlan])],
  controllers: [SharedLessonPlansController],
  providers: [SharedLessonPlansService],
})
export class SharedLessonPlansModule {}
