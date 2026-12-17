import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const SHARED_PLAN_GRADES = [
  'KG1',
  'KG2',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
];

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class SharedLessonDto {
  @Matches(DAY)
  day!: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  topic?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  objectives?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  activities?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1200)
  materials?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1600)
  assessment?: string;

  @IsOptional()
  @IsBoolean()
  edited?: boolean;
}

export class ShareLessonPlanDto {
  @IsIn(SHARED_PLAN_GRADES)
  grade!: string;

  @IsString()
  @Length(1, 80)
  subjectKey!: string;

  @IsString()
  @Length(1, 80)
  subjectLabel!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  bookId?: string;

  @Matches(DAY)
  weekFrom!: string;

  @IsString()
  @Length(2, 120)
  school!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  district?: string;

  /** Sent only when the teacher ticked "show my name". */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  teacherName?: string;

  @IsOptional()
  @IsIn(['so', 'en'])
  lang?: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{12,64}$/)
  clientId!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(8)
  @ValidateNested({ each: true })
  @Type(() => SharedLessonDto)
  lessons!: SharedLessonDto[];
}

export class ListSharedLessonPlansDto {
  @IsOptional()
  @IsIn(SHARED_PLAN_GRADES)
  grade?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  subject?: string;

  @IsOptional()
  @Matches(DAY)
  week?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  page?: number;
}

export class OwnerTokenDto {
  @IsString()
  @Matches(/^[a-f0-9]{32,64}$/)
  ownerToken!: string;
}

export class ModerationKeyDto {
  @IsString()
  @Length(16, 128)
  key!: string;

  @IsOptional()
  @IsBoolean()
  hidden?: boolean;
}
