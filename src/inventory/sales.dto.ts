import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, Min, ValidateNested } from 'class-validator';
import { stockId } from './inventory.dto';

class SaleItem {
  @Matches(stockId) productId!: string;
  @IsInt() @Min(1) @Max(1000) quantity!: number;
}

export class CompleteSaleDto {
  @IsOptional() @Matches(stockId) memberId?: string | null;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @ArrayUnique((item: SaleItem) => item?.productId)
  @ValidateNested({ each: true }) @Type(() => SaleItem)
  items!: SaleItem[];
  @IsInt() @Min(0) @Max(200_000_000) discountMinor!: number;
  @IsInt() @Min(0) @Max(200_000_000) receivedMinor!: number;
  @IsIn(['cash', 'bankTransfer', 'card', 'online', 'other']) paymentMethod!: string;
}

class ReturnItem extends SaleItem {
  @IsBoolean() restock!: boolean;
}

export class ReturnSaleDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @ArrayUnique((item: ReturnItem) => item?.productId)
  @ValidateNested({ each: true }) @Type(() => ReturnItem)
  items!: ReturnItem[];
  @IsString() @Length(3, 300) @Matches(/\S/) reason!: string;
}

export class CancelSaleDto {
  @IsString() @Length(3, 300) @Matches(/\S/) reason!: string;
}
