import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject, NotFoundException, Param, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags, PartialType } from '@nestjs/swagger';
import { IsBoolean, IsHexColor, IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, Min, ValidateIf } from 'class-validator';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

const units = ['days', 'weeks', 'months', 'years'] as const;

class CategoryBasics {
  @ApiProperty()
  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(0, 500)
  description?: string;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  isActive?: boolean;
}

class AgeCategoryDto extends CategoryBasics {
  @ApiProperty()
  @IsInt()
  @Min(0)
  @Max(150)
  minAge!: number;

  @ApiProperty({ type: Number, nullable: true })
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(150)
  maxAge!: number | null;

  @ApiProperty()
  @IsHexColor()
  color!: string;
}
class AgeCategoryPatch extends PartialType(AgeCategoryDto, { skipNullProperties: false }) {}

class PaymentCategoryDto extends CategoryBasics {
  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(3650)
  durationValue!: number;

  @ApiProperty({ enum: units })
  @IsIn(units)
  durationUnit!: typeof units[number];
}
class PaymentCategoryPatch extends PartialType(PaymentCategoryDto, { skipNullProperties: false }) {}

type CategoryKind = 'ageCategories' | 'paymentCategories';
type CategoryInput = Partial<AgeCategoryDto> | Partial<PaymentCategoryDto>;

class Categories {
  constructor(private readonly firebase: FirebaseServices, private readonly kind: CategoryKind) {}

  async list() {
    const { docs } = await this.firebase.db.collection(this.kind).orderBy('name').limit(201).get();
    return { success: true, data: docs.slice(0, 200).map((doc) => ({ ...doc.data(), id: doc.id })) };
  }

  async save(actor: Staff, input: CategoryInput, id?: string) {
    if (id !== undefined && !/^[\w-]{1,128}$/.test(id)) throw new NotFoundException('Category not found');
    const db = this.firebase.db;
    const collection = db.collection(this.kind);
    const ref = id ? collection.doc(id) : collection.doc();
    const lock = db.doc(`counters/${this.kind}`);
    await db.runTransaction(async (transaction) => {
      await transaction.get(lock);
      const snapshot = await transaction.get(collection.limit(201));
      const prior = snapshot.docs.find((doc) => doc.id === ref.id)?.data();
      if (id && !prior) throw new NotFoundException('Category not found');
      if (!id && snapshot.size >= 200) throw new ConflictException('Category limit reached');
      const provided = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
      const next: DocumentData = { isActive: true, ...prior, ...provided };
      next.name = String(next.name).trim();
      if (this.kind === 'ageCategories' && next.maxAge !== null && next.maxAge < next.minAge) {
        throw new BadRequestException('Maximum age must be at least the minimum age');
      }
      const related = snapshot.docs.filter((doc) => doc.id !== ref.id).map((doc) => doc.data());
      if (related.some((category) => category.name.toLowerCase() === next.name.toLowerCase())) {
        throw new ConflictException('A category with this name already exists');
      }
      if (this.kind === 'ageCategories' && next.isActive && related.some((category) =>
        category.isActive && next.minAge <= (category.maxAge ?? Infinity) &&
        category.minAge <= (next.maxAge ?? Infinity),
      )) throw new ConflictException('Active age categories cannot overlap');
      const stamp = FieldValue.serverTimestamp();
      transaction.set(lock, { updatedAt: stamp });
      transaction.set(ref, {
        ...next,
        ...(prior ? {} : { createdBy: actor.uid, createdAt: stamp }),
        updatedBy: actor.uid, updatedAt: stamp,
      });
    });
    return { success: true, data: { ...(await ref.get()).data(), id: ref.id } };
  }
}

@ApiTags('Age categories')
@ApiBearerAuth()
@Controller('age-categories')
export class AgeCategoriesController {
  private readonly categories: Categories;
  constructor(@Inject(FIREBASE) firebase: FirebaseServices) {
    this.categories = new Categories(firebase, 'ageCategories');
  }

  @Get()
  @Roles('administrator', 'receptionist', 'trainer')
  list() { return this.categories.list(); }

  @Post()
  @Roles('administrator')
  create(@Body() input: AgeCategoryDto, @CurrentStaff() actor: Staff) { return this.categories.save(actor, input); }

  @Patch(':id')
  @Roles('administrator')
  update(@Param('id') id: string, @Body() input: AgeCategoryPatch, @CurrentStaff() actor: Staff) {
    return this.categories.save(actor, input, id);
  }

  @Delete(':id')
  @Roles('administrator')
  archive(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    return this.categories.save(actor, { isActive: false }, id);
  }
}

@ApiTags('Payment categories')
@ApiBearerAuth()
@Controller('payment-categories')
export class PaymentCategoriesController {
  private readonly categories: Categories;
  constructor(@Inject(FIREBASE) firebase: FirebaseServices) {
    this.categories = new Categories(firebase, 'paymentCategories');
  }

  @Get()
  @Roles('administrator', 'receptionist')
  list() { return this.categories.list(); }

  @Post()
  @Roles('administrator')
  create(@Body() input: PaymentCategoryDto, @CurrentStaff() actor: Staff) { return this.categories.save(actor, input); }

  @Patch(':id')
  @Roles('administrator')
  update(@Param('id') id: string, @Body() input: PaymentCategoryPatch, @CurrentStaff() actor: Staff) {
    return this.categories.save(actor, input, id);
  }

  @Delete(':id')
  @Roles('administrator')
  archive(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    return this.categories.save(actor, { isActive: false }, id);
  }
}
