import { PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional,
  IsString, Length, Matches, Max, Min, ValidateNested,
} from 'class-validator';
import { difficulties, programId } from './exercises.controller';

export class WorkoutExerciseDto {
  @IsOptional()
  @Matches(programId)
  exerciseId?: string;

  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  name!: string;

  @IsIn(['reps', 'time'])
  type!: 'reps' | 'time';

  @IsInt()
  @Min(1)
  @Max(100)
  sets!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  reps?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(14_400)
  seconds?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  weightKg?: number;

  @IsInt()
  @Min(0)
  @Max(3600)
  restSeconds!: number;

  @IsOptional()
  @IsString()
  @Length(0, 1000)
  instructions?: string;
}

export class WorkoutDayDto {
  @IsInt()
  @Min(1)
  @Max(7)
  weekday!: number;

  @IsBoolean()
  rest!: boolean;

  @IsArray()
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => WorkoutExerciseDto)
  exercises!: WorkoutExerciseDto[];
}

export class WorkoutDto {
  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  name!: string;

  @IsString()
  @Length(1, 120)
  @Matches(/\S/)
  fitnessGoal!: string;

  @IsOptional()
  @IsString()
  @Length(0, 2000)
  description?: string;

  @IsIn(difficulties)
  difficulty!: string;

  @IsInt()
  @Min(1)
  @Max(104)
  weeks!: number;

  @IsInt()
  @Min(1)
  @Max(720)
  sessionMinutes!: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsArray()
  @ArrayMinSize(7)
  @ArrayMaxSize(7)
  @ArrayUnique((day: WorkoutDayDto) => day?.weekday)
  @ValidateNested({ each: true })
  @Type(() => WorkoutDayDto)
  days!: WorkoutDayDto[];
}

export class WorkoutPatch extends PartialType(WorkoutDto, { skipNullProperties: false }) {}

export class ProgramAssignmentDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ArrayUnique()
  @Matches(programId, { each: true })
  memberIds!: string[];

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  startDate!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  endDate!: string;

  @IsOptional()
  @IsString()
  @Length(0, 1000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  supplemental?: boolean;

  @IsOptional()
  @IsBoolean()
  replace?: boolean;
}

export class AssignmentPatch {
  @IsOptional()
  @IsString()
  @Length(0, 1000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  useLatestVersion?: boolean;
}
