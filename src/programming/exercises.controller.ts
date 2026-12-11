import { BadRequestException, Body, Controller, Delete, Get, Inject, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags, PartialType } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, IsUrl, Length, Matches } from 'class-validator';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

export const programId = /^[\w-]{1,128}$/;
export const difficulties = ['beginner', 'intermediate', 'advanced'];

class ExerciseDto {
  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  name!: string;

  @IsString()
  @Length(1, 80)
  @Matches(/\S/)
  category!: string;

  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  muscleGroup!: string;

  @IsOptional()
  @IsString()
  @Length(0, 150)
  equipment?: string;

  @IsIn(difficulties)
  difficulty!: string;

  @IsString()
  @Length(1, 2000)
  @Matches(/\S/)
  instructions!: string;

  @IsOptional()
  @IsString()
  @Length(0, 1000)
  safetyInstructions?: string;

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  imageUrl?: string | null;

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  videoUrl?: string | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

class ExercisePatch extends PartialType(ExerciseDto, { skipNullProperties: false }) {}

@ApiTags('Exercises')
@ApiBearerAuth()
@Roles('administrator', 'trainer', 'receptionist')
@Controller('exercises')
export class ExercisesController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  @Get()
  async list(@Query('cursor') cursor?: string, @Query('active') active?: string) {
    if ((cursor !== undefined && (typeof cursor !== 'string' || !programId.test(cursor))) ||
        (active !== undefined && !['true', 'false'].includes(active))) throw new BadRequestException('Invalid exercise filters');
    const collection = this.firebase.db.collection('exercises');
    let query = collection.orderBy(FieldPath.documentId());
    if (active !== undefined) query = query.where('isActive', '==', active === 'true');
    if (cursor) query = query.startAfter(cursor);
    const limit = 25;
    const { docs } = await query.limit(limit + 1).get();
    const page = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return { success: true, data: page.map((doc) => ({ ...doc.data(), id: doc.id })),
      pagination: { limit, hasMore, nextCursor: hasMore ? page.at(-1)?.id : null } };
  }

  @Post()
  @Roles('administrator', 'trainer')
  create(@Body() body: ExerciseDto, @CurrentStaff() actor: Staff) {
    return this.save(body, actor);
  }

  @Patch(':id')
  @Roles('administrator', 'trainer')
  edit(@Param('id') id: string, @Body() body: ExercisePatch, @CurrentStaff() actor: Staff) {
    return this.save(body, actor, id);
  }

  @Delete(':id')
  @Roles('administrator', 'trainer')
  archive(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    return this.save({ isActive: false }, actor, id);
  }

  private async save(input: Partial<ExerciseDto>, actor: Staff, id?: string) {
    if (id !== undefined && !programId.test(id)) throw new NotFoundException('Exercise not found');
    const { db } = this.firebase;
    const collection = db.collection('exercises');
    const ref = id ? collection.doc(id) : collection.doc();
    const values = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    const stamp = FieldValue.serverTimestamp();
    if (id) {
      await db.runTransaction(async (transaction) => {
        if (!(await transaction.get(ref)).exists) throw new NotFoundException('Exercise not found');
        transaction.update(ref, { ...values, updatedAt: stamp, updatedBy: actor.uid });
      });
    } else {
      await ref.create({ isActive: true, ...values, createdAt: stamp, createdBy: actor.uid, updatedAt: stamp, updatedBy: actor.uid });
    }
    return { success: true, data: { ...(await ref.get()).data(), id: ref.id } };
  }
}
