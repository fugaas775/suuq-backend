import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  ListSharedLessonPlansDto,
  ModerationKeyDto,
  OwnerTokenDto,
  ShareLessonPlanDto,
} from './dto/share-lesson-plan.dto';
import { SharedLessonPlansService } from './shared-lesson-plans.service';

/**
 * The public gallery of weekly lesson plans teachers chose to share from
 * the free maker (pos.suuq-s.com/lesson-plans).
 *
 * Anonymous on purpose — the maker has no accounts. So every write is
 * throttled per caller, every field is length-capped and flattened to plain
 * text in the service, a phone can share only so many plans a day, readers
 * can report a plan, and enough reports hide it until the owner looks.
 */
@ApiTags('shared-lesson-plans')
@Controller('shared-lesson-plans')
export class SharedLessonPlansController {
  constructor(private readonly service: SharedLessonPlansService) {}

  @Get()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'Browse shared weekly lesson plans (public)' })
  list(@Query() query: ListSharedLessonPlansDto) {
    return this.service.list(query);
  }

  @Post()
  @Throttle({ default: { limit: 15, ttl: 3_600_000 } })
  @ApiOperation({ summary: 'Share one class’s weekly plan (anonymous)' })
  share(@Body() dto: ShareLessonPlanDto) {
    return this.service.share(dto);
  }

  @Post('moderation/list')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  moderationList(@Body() dto: ModerationKeyDto) {
    return this.service.moderationList(dto.key);
  }

  @Post('moderation/:id')
  @HttpCode(200)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  moderate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ModerationKeyDto,
  ) {
    return this.service.moderate(id, dto.key, dto.hidden !== false);
  }

  @Get(':id')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  get(@Param('id', ParseIntPipe) id: number) {
    return this.service.get(id);
  }

  @Post(':id/remove')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 3_600_000 } })
  remove(@Param('id', ParseIntPipe) id: number, @Body() dto: OwnerTokenDto) {
    return this.service.remove(id, dto.ownerToken);
  }

  @Post(':id/report')
  @HttpCode(200)
  @Throttle({ default: { limit: 6, ttl: 3_600_000 } })
  report(@Param('id', ParseIntPipe) id: number, @Ip() ip: string) {
    return this.service.report(id, ip || 'unknown');
  }
}
