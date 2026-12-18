import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  GuardianPortalChangePasswordDto,
  GuardianPortalLoginDto,
} from './dto/school-guardian.dto';
import { GuardianPortalSendMessageDto } from './dto/school-message.dto';
import { SchoolGuardianService } from './school-guardian.service';
import { SchoolQuizService } from './school-quiz.service';
import { SchoolQuizExamService } from './school-quiz-exam.service';

// Same budget as the POS portal's sign-in: ten tries a minute per caller.
const LOGIN_THROTTLE = { default: { ttl: 60_000, limit: 10 } };
// A family writes a few lines, not a stream: twenty a minute is generous.
const MESSAGE_THROTTLE = { default: { ttl: 60_000, limit: 20 } };

/**
 * The parent's own door.
 *
 * `login` checks the password the way every sign-in does and then admits
 * only a user some school holds an active guardianship for. The three
 * guarded routes take a plain JWT — a parent is not branch staff and holds
 * no POS role, so none of the POS guards apply — and the service scopes
 * every read to the pupils linked to THAT user. No branch id, no folio id
 * the caller names is trusted on its own.
 */
@ApiTags('School Guardian Portal')
@Controller('pos/v1/school/guardian-portal')
export class SchoolGuardianPortalController {
  constructor(
    private readonly svc: SchoolGuardianService,
    private readonly quizzes: SchoolQuizService,
    private readonly exams: SchoolQuizExamService,
  ) {}

  private userId(req: AuthenticatedRequest): number {
    return Number((req.user as { id?: number })?.id) || 0;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle(LOGIN_THROTTLE)
  login(@Body() dto: GuardianPortalLoginDto) {
    return this.svc.login(dto.username, dto.password);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@Req() req: AuthenticatedRequest) {
    return this.svc.me(this.userId(req));
  }

  @Get('pupils/:folioId')
  @UseGuards(JwtAuthGuard)
  pupil(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.svc.pupil(this.userId(req), folioId);
  }

  /** The family's conversation with the school about this child. */
  @Get('pupils/:folioId/messages')
  @UseGuards(JwtAuthGuard)
  messages(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.svc.pupilMessages(this.userId(req), folioId);
  }

  @Post('pupils/:folioId/messages')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @Throttle(MESSAGE_THROTTLE)
  sendMessage(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Body() dto: GuardianPortalSendMessageDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.svc.sendPupilMessage(this.userId(req), folioId, dto.body);
  }

  /* ── Quizzes, sat inside Suuq POS. Every route first proves the login
     may read THIS pupil; the sitting is then recorded against them. ── */

  @Get('pupils/:folioId/quizzes')
  @UseGuards(JwtAuthGuard)
  async quizList(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const branchId = await this.svc.pupilBranchId(this.userId(req), folioId);
    const [summary, locked] = await Promise.all([
      this.quizzes.summaryForPupil(folioId),
      this.exams.lockedForPractice({ branchId, folioId }),
    ]);
    return {
      items: summary.items.map((i) => ({
        ...i,
        setAsExam: locked.has(i.resourceId),
      })),
    };
  }

  @Get('pupils/:folioId/quizzes/:resourceId')
  @UseGuards(JwtAuthGuard)
  async quizPaper(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const branchId = await this.svc.pupilBranchId(this.userId(req), folioId);
    await this.exams.assertPracticeOpen({ branchId, folioId }, resourceId);
    return this.quizzes.paper(resourceId);
  }

  @Post('pupils/:folioId/quizzes/:resourceId/submit')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async quizSubmit(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @Body() body: { seed?: unknown; answers?: Record<string, unknown> },
    @Req() req: AuthenticatedRequest,
  ) {
    const branchId = await this.svc.pupilBranchId(this.userId(req), folioId);
    await this.exams.assertPracticeOpen({ branchId, folioId }, resourceId);
    return this.quizzes.submit(
      resourceId,
      { branchId, folioId, takenBy: 'GUARDIAN' },
      body,
    );
  }

  /* ── Planned exams: set by a teacher for the pupil's class, timed on the
     server, the answers shown only once the exam has closed. ── */

  @Get('pupils/:folioId/exams')
  @UseGuards(JwtAuthGuard)
  async examList(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const branchId = await this.svc.pupilBranchId(this.userId(req), folioId);
    return this.exams.listForPupil({ branchId, folioId });
  }

  @Post('pupils/:folioId/exams/:examId/start')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async examStart(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Param('examId', ParseIntPipe) examId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const branchId = await this.svc.pupilBranchId(this.userId(req), folioId);
    return this.exams.start({ branchId, folioId, takenBy: 'GUARDIAN' }, examId);
  }

  @Post('pupils/:folioId/exams/:examId/submit')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async examSubmit(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Param('examId', ParseIntPipe) examId: number,
    @Body() body: { answers?: Record<string, unknown> },
    @Req() req: AuthenticatedRequest,
  ) {
    const branchId = await this.svc.pupilBranchId(this.userId(req), folioId);
    return this.exams.submit(
      { branchId, folioId, takenBy: 'GUARDIAN' },
      examId,
      body,
    );
  }

  @Get('pupils/:folioId/exams/:examId/review')
  @UseGuards(JwtAuthGuard)
  async examReview(
    @Param('folioId', ParseIntPipe) folioId: number,
    @Param('examId', ParseIntPipe) examId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const branchId = await this.svc.pupilBranchId(this.userId(req), folioId);
    return this.exams.review({ branchId, folioId }, examId);
  }

  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @Throttle(LOGIN_THROTTLE)
  changePassword(
    @Body() dto: GuardianPortalChangePasswordDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.svc.changePassword(this.userId(req), dto);
  }
}
