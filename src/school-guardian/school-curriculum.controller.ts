import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PosBranchAccessGuard } from '../auth/pos-branch-access.guard';
import { RequirePosPermissions } from '../auth/decorators/require-pos-permissions.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../auth/roles.enum';
import { RequireRetailModules } from '../retail/decorators/require-retail-modules.decorator';
import { RetailBranchContext } from '../retail/decorators/retail-branch-context.decorator';
import { RetailModule as RetailOsModule } from '../retail/entities/tenant-module-entitlement.entity';
import { RetailModulesGuard } from '../retail/retail-modules.guard';
import { PosSchoolPermission } from '../school/permissions/pos-school-permission.enum';
import {
  CreateSchoolCurriculumResourceDto,
  ListSchoolCurriculumQueryDto,
  UpdateSchoolCurriculumResourceDto,
} from './dto/school-curriculum.dto';
import { SchoolCurriculumService } from './school-curriculum.service';
import { SchoolQuizBankService } from './school-quiz-bank.service';
import { SchoolQuizExamService } from './school-quiz-exam.service';

const GUARDS = [
  JwtAuthGuard,
  RolesGuard,
  RetailModulesGuard,
  PosBranchAccessGuard,
];
const ROLES = [
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.POS_MANAGER,
  UserRole.POS_OPERATOR,
];
const TEACHER_OR_OFFICE = [
  PosSchoolPermission.VIEW_CLASS_BOARD,
  PosSchoolPermission.MARK_ATTENDANCE,
  PosSchoolPermission.ENROL_STUDENT,
];

/** Who is checking or writing, as the record will name them. */
function quizActor(req: AuthenticatedRequest): { name: string | null } {
  const u = (req?.user ?? {}) as { displayName?: string; email?: string };
  return { name: u.displayName || u.email || null };
}

function scopeActor(req: AuthenticatedRequest) {
  const u = (req.user ?? {}) as {
    id?: number;
    email?: string;
    roles?: string[];
  };
  return { id: u.id ?? null, email: u.email ?? null, roles: u.roles ?? null };
}

/**
 * The curriculum shelf as a school's staff read it: every live resource
 * with the teachers' links, and the grades the signed-in teacher's own
 * classes span. Pupils and families read theirs inside their portal's
 * pupil page (the dossier), never here.
 */
@ApiTags('School Curriculum')
@Controller('pos/v1/school/curriculum')
@UseGuards(...GUARDS)
@Roles(...ROLES)
@RequireRetailModules(RetailOsModule.POS_CORE)
export class SchoolCurriculumController {
  constructor(
    private readonly svc: SchoolCurriculumService,
    private readonly quizBank: SchoolQuizBankService,
    private readonly exams: SchoolQuizExamService,
  ) {}

  /* ── Planned exams and the classes' quiz results. The service holds each
     teacher to the classes they reach and the quizzes on their own shelf. */

  @Get('quiz-exams')
  @RetailBranchContext('query.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  examDesk(
    @Query('branchId', ParseIntPipe) branchId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.exams.desk(branchId, scopeActor(req));
  }

  @Post('quiz-exams')
  @RetailBranchContext('body.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  examPlan(
    @Body() body: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.exams.plan(Number(body?.branchId), scopeActor(req), body);
  }

  @Patch('quiz-exams/:id')
  @RetailBranchContext('body.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  examUpdate(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.exams.update(id, Number(body?.branchId), scopeActor(req), body);
  }

  @Get('quiz-exams/:id/results')
  @RetailBranchContext('query.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  examResults(
    @Param('id', ParseIntPipe) id: number,
    @Query('branchId', ParseIntPipe) branchId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.exams.results(id, branchId, scopeActor(req));
  }

  @Post('quiz-exams/:id/to-marks')
  @RetailBranchContext('body.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  examToMarks(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.exams.toMarks(
      id,
      Number(body?.branchId),
      scopeActor(req),
      body,
    );
  }

  @Get('quiz-results')
  @RetailBranchContext('query.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  practiceResults(
    @Query('branchId', ParseIntPipe) branchId: number,
    @Query('resourceId', ParseIntPipe) resourceId: number,
    @Query('classCode') classCode: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.exams.practiceResults(
      branchId,
      scopeActor(req),
      resourceId,
      classCode,
    );
  }

  /* ── Checking the item banks' answers: a school's teachers and office ──
     They read a bank's questions WITH the answers and say which choice is
     right. The wording itself stays the platform admins' to change. Pupils
     and families have no door here. */

  @Get('quiz-bank')
  @RetailBranchContext('query.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  quizBankStatus() {
    return this.quizBank.status();
  }

  @Get('quiz-bank/:resourceId/questions')
  @RetailBranchContext('query.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  quizBankQuestions(@Param('resourceId', ParseIntPipe) resourceId: number) {
    return this.quizBank.listForStaff(resourceId);
  }

  @Patch('quiz-bank/questions/:id/answer')
  @RetailBranchContext('body.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  quizBankAnswer(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { branchId?: number; correctIndex?: unknown },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.quizBank.setAnswer(id, body?.correctIndex, quizActor(req));
  }

  @Post('quiz-bank/:resourceId/confirm')
  @RetailBranchContext('body.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  quizBankConfirm(
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.quizBank.confirmBank(resourceId, quizActor(req));
  }

  @Get()
  @RetailBranchContext('query.branchId')
  @RequirePosPermissions(...TEACHER_OR_OFFICE)
  list(
    @Query() query: ListSchoolCurriculumQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const u = (req.user ?? {}) as {
      id?: number;
      email?: string;
      roles?: string[];
    };
    return this.svc.forStaff(Number(query.branchId), {
      id: u.id ?? null,
      email: u.email ?? null,
      roles: u.roles ?? null,
    });
  }
}

/**
 * The platform's shelf — what the admins list for EVERY school on the
 * SCHOOL format. No branch: the content is the platform's, and so is the
 * door (ADMIN / SUPER_ADMIN, as the service-format panel's).
 */
@ApiTags('Admin School Curriculum')
@Controller('admin/school-curriculum')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
export class AdminSchoolCurriculumController {
  constructor(
    private readonly svc: SchoolCurriculumService,
    private readonly quizBank: SchoolQuizBankService,
  ) {}

  /* ── The item banks' questions, written and kept in Suuq POS ─────────── */

  @Get('quiz-bank')
  quizBankStatus() {
    return this.quizBank.status();
  }

  @Get('quiz-bank/:resourceId/questions')
  quizBankQuestions(@Param('resourceId', ParseIntPipe) resourceId: number) {
    return this.quizBank.listForStaff(resourceId);
  }

  @Post('quiz-bank/:resourceId/questions')
  quizBankCreate(
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.quizBank.createQuestion(resourceId, body, quizActor(req));
  }

  @Post('quiz-bank/:resourceId/confirm')
  quizBankConfirm(
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.quizBank.confirmBank(resourceId, quizActor(req));
  }

  @Patch('quiz-bank/questions/:id')
  quizBankUpdate(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.quizBank.updateQuestion(id, body, quizActor(req));
  }

  @Patch('quiz-bank/questions/:id/answer')
  quizBankAnswer(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { correctIndex?: unknown },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.quizBank.setAnswer(id, body?.correctIndex, quizActor(req));
  }

  @Delete('quiz-bank/questions/:id')
  quizBankDelete(@Param('id', ParseIntPipe) id: number) {
    return this.quizBank.deleteQuestion(id);
  }

  @Get()
  list() {
    return this.svc.adminList();
  }

  @Post()
  create(
    @Body() dto: CreateSchoolCurriculumResourceDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const u = (req.user ?? {}) as {
      id?: number;
      displayName?: string;
      email?: string;
    };
    return this.svc.create(dto, {
      id: u.id ?? null,
      name: u.displayName || u.email || null,
    });
  }

  @Patch(':id')
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSchoolCurriculumResourceDto,
  ) {
    return this.svc.update(id, dto);
  }

  @Delete(':id')
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.svc.remove(id);
  }
}
