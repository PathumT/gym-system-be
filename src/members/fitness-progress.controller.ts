import { BadRequestException, Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsNumber, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import { FieldValue } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { gymDate, parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { GymSettingsService } from '../settings/gym-settings.service';

const identifier = /^[\w-]{1,128}$/;

class RecordProgress {
  @Matches(/^\d{4}-\d{2}-\d{2}$/) date!: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(750) weightKg?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(300) heightCm?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(300) waistCm?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(300) chestCm?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(300) hipCm?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(150) armCm?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(150) thighCm?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(100) bodyFatPercent?: number;
  @IsOptional() @IsString() @Length(0, 1000) notes?: string;
  @IsOptional() @IsString() @Length(0, 1000) strengthNotes?: string;
  @IsOptional() @IsBoolean() photoConsent?: boolean;
}

@ApiTags('Fitness progress')
@ApiBearerAuth()
@Roles('administrator', 'trainer')
@Controller('members/:memberId/progress')
export class FitnessProgressController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly settings: GymSettingsService) {}

  private member(memberId: string) {
    if (!identifier.test(memberId)) throw new NotFoundException('Member not found');
    return this.firebase.db.collection('members').doc(memberId);
  }

  private authorize(actor: Staff, member: FirebaseFirestore.DocumentSnapshot) {
    if (!member.exists || (actor.role === 'trainer' && (member.get('trainerId') !== actor.uid || member.get('isDeleted')))) {
      throw new NotFoundException('Member not found');
    }
  }

  @Get()
  async list(@Param('memberId') id: string, @CurrentStaff() actor: Staff, @Query('cursor') cursor?: string) {
    if (cursor !== undefined && (typeof cursor !== 'string' || !identifier.test(cursor))) throw new BadRequestException('Invalid progress cursor');
    const db = this.firebase.db;
    let values: FirebaseFirestore.QuerySnapshot | undefined;
    await db.runTransaction(async (transaction) => {
      this.authorize(actor, await transaction.get(this.member(id)));
      const records = db.collection('fitnessProgress');
      let query = records.where('memberId', '==', id).orderBy('date', 'desc');
      if (cursor) {
        const anchor = await transaction.get(records.doc(cursor));
        if (anchor.get('memberId') !== id) throw new BadRequestException('Invalid progress cursor');
        query = query.startAfter(anchor);
      }
      values = await transaction.get(query.limit(21));
    }, { readOnly: true });
    const docs = values!.docs;
    const rows = docs.slice(0, 20);
    return { success: true, data: rows.map((doc) => {
      const { imagePath, ...values } = doc.data();
      return { ...values, id: doc.id, hasImage: Boolean(imagePath) };
    }),
      pagination: { limit: 20, hasMore: docs.length > 20, nextCursor: docs.length > 20 ? rows.at(-1)?.id : null } };
  }

  @Post()
  async create(@Param('memberId') id: string, @CurrentStaff() actor: Staff, @Body() input: RecordProgress) {
    parseLocalDate(input.date);
    if (input.date > gymDate(this.settings.get('timeZone', this.settings.defaults().timeZone))) throw new BadRequestException('Progress date cannot be in the future');
    const db = this.firebase.db;
    const memberRef = this.member(id);
    const record = db.collection('fitnessProgress').doc();
    const values = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== null));
    if (!Object.values(values).some((value) => typeof value === 'number') && !input.notes?.trim() && !input.strengthNotes?.trim()) {
      throw new BadRequestException('Enter a measurement or progress note');
    }
    await db.runTransaction(async (transaction) => {
      const member = await transaction.get(memberRef);
      this.authorize(actor, member);
      if (member.get('isDeleted')) throw new ConflictException('Restore this member before recording progress');
      const height = input.heightCm ?? member.get('heightCm');
      const bmi = height && input.weightKg ? Math.round(input.weightKg / (height / 100) ** 2 * 10) / 10 : null;
      const stamp = FieldValue.serverTimestamp();
      transaction.create(record, { ...values, bmi, memberId: id, createdAt: stamp, createdBy: actor.uid });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: 'recordProgress', entityType: 'fitnessProgress', entityId: record.id, timestamp: stamp,
      });
    });
    return { success: true, data: { ...(await record.get()).data(), id: record.id } };
  }
}
