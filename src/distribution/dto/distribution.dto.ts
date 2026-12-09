import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class DispatchItemDto {
  @Type(() => Number)
  @IsInt()
  productId!: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  quantity!: number;
}

export class DispatchConsignmentsDto {
  /** One recipient, a zone's worth, or a whole transport group. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @Type(() => Number)
  @IsInt({ each: true })
  recipientIds!: number[];

  /**
   * A part-load for a single recipient. Left out, every recipient named is
   * sent everything it is still owed.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => DispatchItemDto)
  items?: DispatchItemDto[];

  @IsOptional()
  @IsString()
  @MaxLength(32)
  vehiclePlate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  driverName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  driverPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class ReceiveItemDto {
  @Type(() => Number)
  @IsInt()
  productId!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  shortQuantity?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  damagedQuantity?: number;
}

export class ReceiveConsignmentDto {
  @IsOptional()
  @IsString()
  @MaxLength(160)
  receivedByName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;

  /** Correct a receipt already recorded; the figures given replace it. */
  @IsOptional()
  @IsBoolean()
  amend?: boolean;

  /** Only the titles that came up short or damaged; the rest arrived whole. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ReceiveItemDto)
  items?: ReceiveItemDto[];
}

export class CancelConsignmentDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}
