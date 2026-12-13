import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { IsCalendarDay } from '../../common/validators/is-calendar-day.validator';
import {
  WARNING_CATEGORIES,
  WARNING_LEVELS,
} from '../school-staff-warning.policy';

export class ListSchoolStaffWarningsQueryDto {
  @Type(() => Number)
  @IsInt()
  branchId!: number;

  /** '1' — the signed-in person's own warnings. */
  @IsOptional()
  @IsString()
  @MaxLength(4)
  mine?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  employeeId?: number;

  @IsOptional()
  @IsIn(['ACTIVE', 'WITHDRAWN'])
  status?: string;
}

export class IssueSchoolStaffWarningDto {
  @IsInt()
  branchId!: number;

  @IsInt()
  employeeId!: number;

  @IsIn(WARNING_LEVELS)
  level!: (typeof WARNING_LEVELS)[number];

  @IsIn(WARNING_CATEGORIES)
  category!: (typeof WARNING_CATEGORIES)[number];

  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  expectation?: string;

  @IsOptional()
  @IsString()
  @IsCalendarDay()
  issuedOn?: string;

  /** Absent = the level's default; '' = stands until withdrawn. */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  expiresOn?: string;
}

export class WithdrawSchoolStaffWarningDto {
  @IsInt()
  branchId!: number;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  note?: string;
}

export class AcknowledgeSchoolStaffWarningDto {
  @IsInt()
  branchId!: number;
}

export class SchoolStaffWarningSummaryQueryDto {
  @Type(() => Number)
  @IsInt()
  branchId!: number;
}

/** Teacher feedback over a window of days; `mine=1` reads the caller's own. */
export class SchoolTeacherFeedbackQueryDto {
  @Type(() => Number)
  @IsInt()
  branchId!: number;

  @IsCalendarDay()
  from!: string;

  @IsOptional()
  @IsCalendarDay()
  to?: string;

  @IsOptional()
  @IsString()
  mine?: string;

  /** `1` = the trend's earlier window: skip the exam results. */
  @IsOptional()
  @IsString()
  @MaxLength(4)
  lite?: string;
}

/** A teacher's notes about their own report; `mine=1` reads the caller's own. */
export class SchoolFeedbackNotesQueryDto {
  @Type(() => Number)
  @IsInt()
  branchId!: number;

  @IsOptional()
  @IsString()
  mine?: string;
}

export class AddSchoolFeedbackNoteDto {
  @Type(() => Number)
  @IsInt()
  branchId!: number;

  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  body!: string;
}

export class AnswerSchoolFeedbackNoteDto {
  @Type(() => Number)
  @IsInt()
  branchId!: number;

  @IsString()
  @MinLength(2)
  @MaxLength(2000)
  reply!: string;
}

/** A member of staff opened a video lesson. */
export class SchoolVideoWatchedDto {
  @Type(() => Number)
  @IsInt()
  branchId!: number;

  @IsString()
  @MaxLength(120)
  videoId!: string;
}
