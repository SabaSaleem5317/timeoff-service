import { IsOptional, IsString, MaxLength } from 'class-validator';

export class ApproveRequestDto {
  @IsString()
  @MaxLength(100)
  managerId!: string;
}

export class RejectRequestDto {
  @IsString()
  @MaxLength(100)
  managerId!: string;

  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class CancelRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
