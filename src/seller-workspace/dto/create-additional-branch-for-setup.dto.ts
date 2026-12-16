import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { SellerBranchServiceFormat } from './create-seller-branch-workspace.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * Add a branch WITHOUT paying for it first. The branch opens for setup with
 * its trading locked, and is paid for from Branch billing when it is ready to
 * sell. No payment proof, no period — that is the point.
 */
export class CreateAdditionalBranchForSetupDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  branchName!: string;

  @Transform(({ value }) =>
    String(value || '')
      .trim()
      .toUpperCase(),
  )
  @IsEnum(SellerBranchServiceFormat)
  serviceFormat!: SellerBranchServiceFormat;

  @Transform(trim)
  @IsOptional()
  @IsString()
  city?: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  country?: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  address?: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string;

  @Transform(trim)
  @IsOptional()
  @IsString()
  @MaxLength(64)
  tinNumber?: string;
}
