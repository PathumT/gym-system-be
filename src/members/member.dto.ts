import { ApiProperty, OmitType, PartialType } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsIn, IsNumber, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';

export class CreateMember {
  @ApiProperty()
  @IsString()
  @Length(1, 80)
  @Matches(/\S/)
  firstName!: string;

  @ApiProperty()
  @IsString()
  @Length(1, 80)
  @Matches(/\S/)
  lastName!: string;

  @ApiProperty()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  dateOfBirth!: string;

  @ApiProperty()
  @IsString()
  @Matches(/^[+\d][\d ()-]{6,23}$/)
  phone!: string;

  @IsOptional()
  @IsEmail()
  @Length(3, 254)
  email?: string;

  @IsOptional()
  @IsString()
  @Length(1, 60)
  gender?: string;

  @IsOptional()
  @IsString()
  @Length(1, 100)
  identificationNumber?: string;

  @IsString()
  @Length(1, 300)
  @Matches(/\S/)
  address!: string;

  @IsString()
  @Length(1, 120)
  @Matches(/\S/)
  emergencyContactName!: string;

  @IsString()
  @Length(1, 80)
  @Matches(/\S/)
  emergencyRelationship!: string;

  @IsString()
  @Matches(/^[+\d][\d ()-]{6,23}$/)
  emergencyPhone!: string;

  @IsOptional()
  @IsString()
  @Length(1, 100)
  fitnessGoal?: string;

  @IsOptional()
  @IsIn(['beginner', 'intermediate', 'advanced'])
  fitnessExperience?: string;

  @IsOptional()
  @IsString()
  @Length(1, 1000)
  notes?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[\w-]{1,128}$/)
  paymentCategoryId?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^[\w-]{1,128}$/)
  trainerId?: string | null;

  @IsOptional()
  @Matches(/^[\w-]{1,128}$/)
  membershipPlanId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  membershipStartDate?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  registrationDate?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(300)
  heightCm?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(750)
  weightKg?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateMember extends PartialType(OmitType(CreateMember, ['membershipPlanId', 'membershipStartDate'] as const), { skipNullProperties: false }) {}
