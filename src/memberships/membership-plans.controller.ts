import {
  BadRequestException, Body, Controller, Delete, Get, Inject, NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags, PartialType } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, Length, Matches, Max, Min, ValidateIf } from 'class-validator';
import { FieldPath, FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { GymSettingsService } from '../settings/gym-settings.service';

class PlanDto {
  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  name!: string;

  @IsString()
  @Matches(/^[\w-]{1,128}$/)
  paymentCategoryId!: string;

  @IsInt()
  @Min(0)
  @Max(100_000_000)
  feeMinor!: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  registrationFeeMinor?: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  discountMinor?: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(365)
  graceDays?: number;

  @IsOptional()
  @IsString()
  @Length(0, 1000)
  description?: string | null;

  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @Length(1, 100, { each: true })
  facilities?: string[];

  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  isActive?: boolean;
}

class PlanPatch extends PartialType(PlanDto, { skipNullProperties: false }) {}
const ID = /^[\w-]{1,128}$/;

@ApiTags('Membership plans')
@ApiBearerAuth()
@Controller('membership-plans')
export class MembershipPlansController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly settings: GymSettingsService) {}

  @Get()
  @Roles('administrator', 'receptionist')
  async list(@Query('cursor') cursor?: string, @Query('active') active?: string) {
    if ((cursor !== undefined && (typeof cursor !== 'string' || !ID.test(cursor))) ||
        (active !== undefined && active !== 'true' && active !== 'false')) {
      throw new BadRequestException('Invalid membership plan query');
    }
    const plans = this.firebase.db.collection('membershipPlans');
    let query = active === undefined ? plans.orderBy(FieldPath.documentId()) :
      plans.where('isActive', '==', active === 'true').orderBy(FieldPath.documentId());
    if (cursor) query = query.startAfter(cursor);
    const limit = 20;
    const { docs } = await query.limit(limit + 1).get();
    const page = docs.slice(0, limit);
    return {
      success: true,
      data: page.map((doc) => ({ ...doc.data(), id: doc.id })),
      pagination: { limit, hasMore: docs.length > limit, nextCursor: docs.length > limit ? page.at(-1)?.id : null },
    };
  }

  @Get(':id')
  @Roles('administrator', 'receptionist')
  async get(@Param('id') id: string) {
    if (!ID.test(id)) throw new NotFoundException('Membership plan not found');
    const doc = await this.firebase.db.collection('membershipPlans').doc(id).get();
    if (!doc.exists) throw new NotFoundException('Membership plan not found');
    return { success: true, data: { ...doc.data(), id } };
  }

  @Post()
  @Roles('administrator')
  create(@Body() values: PlanDto, @CurrentStaff() actor: Staff) { return this.save(values, actor); }

  @Patch(':id')
  @Roles('administrator')
  edit(@Param('id') id: string, @Body() values: PlanPatch, @CurrentStaff() actor: Staff) { return this.save(values, actor, id); }

  @Delete(':id')
  @Roles('administrator')
  archive(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.save({ isActive: false }, actor, id); }

  private async save(values: Partial<PlanDto>, actor: Staff, id?: string) {
    if (id !== undefined && !ID.test(id)) throw new NotFoundException('Membership plan not found');
    const db = this.firebase.db;
    const plans = db.collection('membershipPlans');
    const ref = id ? plans.doc(id) : plans.doc();
    await db.runTransaction(async (transaction) => {
      const before = (await transaction.get(ref)).data();
      if (id && !before) throw new NotFoundException('Membership plan not found');
      const input = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
      const plan: DocumentData = {
        isActive: true, discountMinor: 0, graceDays: 0,
        registrationFeeMinor: this.settings.get('defaultRegistrationFeeMinor', 0), ...before, ...input,
      };
      if (!before || before.paymentCategoryId !== plan.paymentCategoryId || (!before.isActive && plan.isActive)) {
        const category = await transaction.get(db.collection('paymentCategories').doc(plan.paymentCategoryId));
        if (category.get('isActive') !== true) throw new BadRequestException('Select an active payment category');
        plan.durationValue = category.get('durationValue');
        plan.durationUnit = category.get('durationUnit');
      }
      if (plan.discountMinor > plan.feeMinor) throw new BadRequestException('Discount cannot exceed membership fee');
      plan.name = String(plan.name).trim();
      const stamp = FieldValue.serverTimestamp();
      transaction.set(ref, {
        ...plan, ...(before ? {} : { createdAt: stamp, createdBy: actor.uid }), updatedAt: stamp, updatedBy: actor.uid,
      });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: before ? 'update' : 'create', entityType: 'membershipPlan',
        entityId: ref.id, timestamp: stamp, changes: { fields: Object.keys(input) },
      });
    });
    return this.get(ref.id);
  }
}
