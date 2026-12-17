import { OmitType, PartialType } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';

export const stockId = /^[\w-]{1,128}$/;
const date = /^\d{4}-\d{2}-\d{2}$/;
const nonblank = /\S/;

export class ProductDto {
  @IsString() @Length(1, 120) @Matches(nonblank) name!: string;
  @IsString() @Matches(/^[a-zA-Z0-9_./-]{1,64}$/) sku!: string;
  @IsOptional() @IsString() @Matches(/^[\w-]{1,80}$/) barcode?: string;
  @Matches(stockId) categoryId!: string;
  @IsOptional() @Matches(stockId) supplierId?: string | null;
  @IsString() @Length(1, 100) @Matches(nonblank) brand!: string;
  @IsOptional() @IsString() @Length(0, 1500) description?: string;
  @IsInt() @Min(0) @Max(100_000_000) unitCostMinor!: number;
  @IsInt() @Min(1) @Max(100_000_000) priceMinor!: number;
  @IsString() @Length(1, 30) @Matches(nonblank) unit!: string;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) minimumStock?: number;
  @IsBoolean() trackExpiry!: boolean;
}

export class ProductPatch extends PartialType(ProductDto, { skipNullProperties: false }) {}

export class ProductCategoryDto {
  @IsString() @Length(1, 100) @Matches(nonblank) name!: string;
  @IsOptional() @IsString() @Length(0, 500) description?: string;
}
export class ProductCategoryPatch extends PartialType(ProductCategoryDto, { skipNullProperties: false }) {}

export class SupplierDto {
  @IsString() @Length(1, 150) @Matches(nonblank) name!: string;
  @IsString() @Length(1, 100) @Matches(nonblank) contactName!: string;
  @IsString() @Matches(/^[+\d][\d ()-]{6,23}$/) phone!: string;
  @IsOptional() @IsEmail() @Length(3, 254) email?: string;
  @IsString() @Length(1, 300) @Matches(nonblank) address!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @ArrayUnique() @Matches(stockId, { each: true }) categoryIds?: string[];
  @IsOptional() @IsString() @Length(0, 1000) notes?: string;
}
export class SupplierPatch extends PartialType(SupplierDto, { skipNullProperties: false }) {}

export class StockInDto {
  @Matches(stockId) productId!: string;
  @IsInt() @Min(1) @Max(100_000) quantity!: number;
  @IsInt() @Min(0) @Max(100_000_000) unitCostMinor!: number;
  @IsIn(['openingStock', 'stockPurchase', 'stockAddition', 'manualAdjustment']) type!: string;
  @IsOptional() @Matches(stockId) supplierId?: string;
  @IsOptional() @IsString() @Length(0, 120) invoiceNumber?: string;
  @IsOptional() @IsString() @Length(1, 120) batchNumber?: string;
  @IsOptional() @Matches(date) manufacturedDate?: string;
  @IsOptional() @Matches(date) expiryDate?: string;
  @Matches(date) purchaseDate!: string;
  @IsString() @Length(3, 300) @Matches(nonblank) reason!: string;
}

export class StockOutDto {
  @Matches(stockId) productId!: string;
  @IsInt() @Min(1) @Max(100_000) quantity!: number;
  @IsIn(['supplierReturn', 'damagedStock', 'expiredStock', 'manualAdjustment']) type!: string;
  @IsOptional() @Matches(stockId) batchId?: string;
  @IsString() @Length(3, 300) @Matches(nonblank) reason!: string;
}

export class StockAdjustmentDto extends OmitType(StockOutDto, ['type'] as const) {
  @IsIn(['increase', 'decrease']) direction!: 'increase' | 'decrease';
  @IsOptional() @IsInt() @Min(0) @Max(100_000_000) unitCostMinor?: number;
  @IsOptional() @IsString() @Length(1, 120) batchNumber?: string;
  @IsOptional() @Matches(date) manufacturedDate?: string;
  @IsOptional() @Matches(date) expiryDate?: string;
  @IsOptional() @Matches(date) purchaseDate?: string;
}
