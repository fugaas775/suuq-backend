import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsNumber, Matches } from 'class-validator';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** East Africa calendar days, both inclusive; at most 400 days apart. */
export class FolioPaymentDaysQueryDto {
  @ApiProperty({ example: 183 })
  @Type(() => Number)
  @IsNumber()
  branchId!: number;

  @ApiProperty({ example: '2026-09-11' })
  @Matches(DAY)
  from!: string;

  @ApiProperty({ example: '2026-12-18' })
  @Matches(DAY)
  to!: string;
}
