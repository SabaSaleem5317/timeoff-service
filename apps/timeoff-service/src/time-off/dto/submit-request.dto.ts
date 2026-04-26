import { IsISO8601, IsOptional, IsString, MaxLength } from 'class-validator';

export class SubmitTimeOffRequestDto {
  @IsString()
  @MaxLength(100)
  locationId!: string;

  @IsISO8601({ strict: true })
  startDate!: string;

  @IsISO8601({ strict: true })
  endDate!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
