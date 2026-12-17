import { PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, Min, ValidateNested } from 'class-validator';
import { programId } from './exercises.controller';

export class FoodDto {
  @IsString() @Length(1, 100) @Matches(/\S/) name!: string;
  @IsString() @Length(1, 80) @Matches(/\S/) category!: string;
  @IsNumber() @Min(0.01) @Max(10_000) servingSize!: number;
  @IsString() @Length(1, 25) @Matches(/\S/) servingUnit!: string;
  @IsNumber() @Min(0) @Max(20_000) calories!: number;
  @IsNumber() @Min(0) @Max(10_000) protein!: number;
  @IsNumber() @Min(0) @Max(10_000) carbohydrates!: number;
  @IsNumber() @Min(0) @Max(10_000) fat!: number;
  @IsOptional() @IsNumber() @Min(0) @Max(10_000) fiber?: number;
  @IsOptional() @IsString() @Length(0, 500) allergens?: string;
  @IsOptional() @IsString() @Length(0, 800) notes?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class FoodPatch extends PartialType(FoodDto, { skipNullProperties: false }) {}

class MealItemDto {
  @Matches(programId) foodId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(100) servings!: number;
  @IsOptional() @IsString() @Length(0, 700) preparation?: string;
  @IsOptional() @IsString() @Length(0, 350) alternatives?: string;
}

class MealDto {
  @IsString() @Length(1, 60) @Matches(/\S/) type!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(12)
  @ValidateNested({ each: true }) @Type(() => MealItemDto)
  items!: MealItemDto[];
}

class NutritionDayDto {
  @IsInt() @Min(1) @Max(7) weekday!: number;
  @IsArray() @ArrayMaxSize(10)
  @ValidateNested({ each: true }) @Type(() => MealDto)
  meals!: MealDto[];
}

export class MealPlanDto {
  @IsString() @Length(1, 100) @Matches(/\S/) name!: string;
  @IsOptional() @IsString() @Length(0, 2000) description?: string;
  @IsString() @Length(1, 120) @Matches(/\S/) fitnessGoal!: string;
  @IsInt() @Min(1) @Max(730) duration!: number;
  @IsIn(['days', 'weeks']) durationUnit!: 'days' | 'weeks';
  @IsInt() @Min(0) @Max(20_000) targetCalories!: number;
  @IsInt() @Min(0) @Max(5000) targetProtein!: number;
  @IsInt() @Min(0) @Max(5000) targetCarbohydrates!: number;
  @IsInt() @Min(0) @Max(5000) targetFat!: number;
  @IsString() @Length(1, 100) @Matches(/\S/) dietaryPreference!: string;
  @IsBoolean() restrictive!: boolean;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsArray() @ArrayMinSize(7) @ArrayMaxSize(7)
  @ArrayUnique((day: NutritionDayDto) => day?.weekday)
  @ValidateNested({ each: true }) @Type(() => NutritionDayDto)
  days!: NutritionDayDto[];
}

export class MealPlanPatch extends PartialType(MealPlanDto, { skipNullProperties: false }) {}
