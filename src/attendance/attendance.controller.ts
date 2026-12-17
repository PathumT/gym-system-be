import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, Post, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsOptional, IsString, Length, Matches } from 'class-validator';
import { FieldValue, Timestamp, type DocumentData, type Transaction } from 'firebase-admin/firestore';
import type { ServerResponse } from 'node:http';
import QRCode from 'qrcode';
import { CurrentStaff, Staff } from '../workspace';
import { addDuration, gymDate, parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { GymSettingsService } from '../settings/gym-settings.service';

const idPattern = /^[\w-]{1,128}$/;

class RecordAttendance {
  @Matches(idPattern)
  memberId!: string;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  notes?: string;
}

class CheckIn extends RecordAttendance {
  @IsIn(['staff', 'qr'])
  method!: string;

  @IsOptional()
  @IsString()
  @Length(3, 300)
  @Matches(/\S/)
  overrideReason?: string;
}

class ManualAttendance extends RecordAttendance {
  @IsISO8601({ strict: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  checkIn!: string;

  @IsISO8601({ strict: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  checkOut!: string;

  @IsOptional()
  @IsString()
  @Length(3, 300)
  @Matches(/\S/)
  overrideReason?: string;
}

@ApiTags('Attendance')
@Controller()
export class AttendanceController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly settings: GymSettingsService) {}
  private get db() { return this.firebase.db; }
  private get records() { return this.db.collection('attendance'); }
  private zone() { return this.settings.get('timeZone', this.settings.defaults().timeZone); }

  @Get('attendance')
  list(@Query('memberId') memberId?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('cursor') cursor?: string) {
    return this.find({ memberId, from, to, cursor });
  }

  @Get('members/:memberId/attendance')
  history(@Param('memberId') memberId: string, @Query('cursor') cursor?: string) { return this.find({ memberId, cursor }); }

  @Get('attendance/today')
  today(@Query('cursor') cursor?: string) {
    const today = gymDate(this.zone());
    return this.find({ from: today, to: today, cursor });
  }

  @Get('attendance/currently-checked-in')
  current(@Query('cursor') cursor?: string) { return this.find({ isOpen: true, cursor }); }

  private async find({ memberId, from, to, cursor, isOpen }: { memberId?: string; from?: string; to?: string; cursor?: string; isOpen?: boolean }) {
    if ([memberId, cursor].some((id) => id !== undefined && (typeof id !== 'string' || !idPattern.test(id)))) {
      throw new BadRequestException('Invalid attendance query');
    }
    if (from !== undefined) parseLocalDate(from);
    if (to !== undefined) parseLocalDate(to);
    if (from && to && from > to) throw new BadRequestException('End date must follow the start date');
    let query: FirebaseFirestore.Query = this.records;
    if (memberId) query = query.where('memberId', '==', memberId);
    if (isOpen !== undefined) query = query.where('isOpen', '==', isOpen);
    if (from) query = query.where('businessDate', '>=', from);
    if (to) query = query.where('businessDate', '<=', to);
    query = query.orderBy('businessDate', 'desc').orderBy('checkInAt', 'desc');
    if (cursor) {
      const anchor = await this.records.doc(cursor).get();
      if (!anchor.exists || (memberId && anchor.get('memberId') !== memberId)) throw new BadRequestException('Invalid attendance cursor');
      query = query.startAfter(anchor);
    }
    const limit = 20;
    const { docs } = await query.limit(limit + 1).get();
    const rows = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return { success: true, data: rows.map((doc) => this.view(doc.id, doc.data())),
      pagination: { limit, hasMore, nextCursor: hasMore ? rows.at(-1)?.id : null } };
  }

  @Get('members/:memberId/attendance-qr')
  async qr(@Param('memberId') memberId: string, @Res() response: ServerResponse) {
    if (!idPattern.test(memberId)) throw new NotFoundException('Member not found');
    const member = await this.db.collection('members').doc(memberId).get();
    if (!member.exists || member.get('isDeleted')) throw new NotFoundException('Member not found');
    const buffer = await QRCode.toBuffer(`fitcore:${member.get('reference')}`, { type: 'png', width: 360, margin: 2 });
    response.setHeader('Content-Type', 'image/png');
    response.setHeader('Cache-Control', 'private, no-store');
    response.end(buffer);
  }

  @Get('attendance/lookup')
  async lookup(@Query('code') code: string) {
    if (typeof code !== 'string' || !/^(?:fitcore:)?gym-m\d+$/i.test(code)) throw new BadRequestException('Enter a valid member QR code or ID');
    const value = code.replace(/^fitcore:/i, '').toLowerCase();
    const { docs } = await this.db.collection('members').where('normalizedReference', '==', value).limit(1).get();
    const member = docs[0];
    if (!member || member.get('isDeleted')) throw new NotFoundException('Member not found');
    const session = await this.db.collection('attendanceOpen').doc(member.id).get();
    return { success: true, data: { id: member.id, checkedIn: session.exists, name: `${member.get('firstName')} ${member.get('lastName')}`,
      reference: member.get('reference'), isActive: member.get('isActive') } };
  }

  @Post('attendance/check-in')
  async open(@Body() input: CheckIn, @CurrentStaff() actor: Staff) {
    const instant = new Date();
    const day = gymDate(this.zone(), instant);
    const checkInAt = Timestamp.fromDate(instant);
    const record = this.records.doc();
    const lock = this.db.collection('attendanceOpen').doc(input.memberId);
    await this.db.runTransaction(async (transaction) => {
      if ((await transaction.get(lock)).exists) throw new ConflictException('This member is already checked in');
      const source = await this.entry(transaction, input.memberId, day, actor, input.overrideReason);
      const stamp = FieldValue.serverTimestamp();
      transaction.create(record, {
        ...source, businessDate: day, checkInAt, checkOutAt: null, durationMinutes: null, isOpen: true,
        method: input.method, notes: input.notes?.trim() || '', recordedBy: actor.uid, createdAt: stamp, updatedAt: stamp,
      });
      transaction.create(lock, { attendanceId: record.id, checkInAt });
      if (source.overrideReason) this.audit(transaction, actor, record.id, 'overrideEntry', input.memberId);
    });
    return { success: true, data: this.view(record.id, (await record.get()).data()!) };
  }

  @Post('attendance/check-out')
  async close(@Body() input: RecordAttendance, @CurrentStaff() actor: Staff) {
    const instant = Timestamp.now();
    const lock = this.db.collection('attendanceOpen').doc(input.memberId);
    const id = await this.db.runTransaction(async (transaction) => {
      const current = await transaction.get(lock);
      if (!current.exists) throw new ConflictException('This member has no open attendance session');
      const ref = this.records.doc(current.get('attendanceId'));
      const row = await transaction.get(ref);
      if (!row.exists || row.get('isOpen') !== true) throw new ConflictException('The attendance session is unavailable');
      const checkInAt = row.get('checkInAt') as Timestamp;
      const durationMinutes = Math.max(0, Math.floor((instant.toMillis() - checkInAt.toMillis()) / 60_000));
      transaction.update(ref, {
        isOpen: false, checkOutAt: instant, durationMinutes, checkedOutBy: actor.uid, updatedAt: FieldValue.serverTimestamp(),
        ...(input.notes?.trim() ? { checkoutNotes: input.notes.trim() } : {}),
      });
      transaction.delete(lock);
      return ref.id;
    });
    return { success: true, data: this.view(id, (await this.records.doc(id).get()).data()!) };
  }

  @Post('attendance/manual')
  async manual(@Body() input: ManualAttendance, @CurrentStaff() actor: Staff) {
    const start = new Date(input.checkIn);
    const end = new Date(input.checkOut);
    if (!(start < end) || end.getTime() > Date.now()) throw new BadRequestException('Enter an attendance period that has already ended');
    const checkInAt = Timestamp.fromDate(start);
    const checkOutAt = Timestamp.fromDate(end);
    const day = gymDate(this.zone(), start);
    const record = this.records.doc();
    const lock = this.db.collection('attendanceOpen').doc(input.memberId);
    await this.db.runTransaction(async (transaction) => {
      const current = await transaction.get(lock);
      if (current.exists && (current.get('checkInAt') as Timestamp).toMillis() < end.getTime()) {
        throw new ConflictException('Manual attendance overlaps an open session');
      }
      const overlaps = await transaction.get(this.records.where('memberId', '==', input.memberId).where('isOpen', '==', false)
        .where('checkInAt', '<', checkOutAt).where('checkOutAt', '>', checkInAt).limit(1));
      if (!overlaps.empty) throw new ConflictException('An existing attendance session overlaps these times');
      const source = await this.entry(transaction, input.memberId, day, actor, input.overrideReason);
      const stamp = FieldValue.serverTimestamp();
      transaction.update(this.db.collection('members').doc(input.memberId), { attendanceRevision: FieldValue.increment(1) });
      transaction.create(record, {
        ...source, businessDate: day, checkInAt, checkOutAt, isOpen: false, durationMinutes: Math.floor((end.getTime() - start.getTime()) / 60_000),
        method: 'manual', notes: input.notes?.trim() || '', recordedBy: actor.uid, createdAt: stamp, updatedAt: stamp,
      });
      this.audit(transaction, actor, record.id, source.overrideReason ? 'overrideManualEntry' : 'manualAttendance', input.memberId);
    });
    return { success: true, data: this.view(record.id, (await record.get()).data()!) };
  }

  private async entry(transaction: Transaction, memberId: string, day: string, actor: Staff, reason?: string) {
    const [member, settings] = await transaction.getAll(this.db.collection('members').doc(memberId), this.db.doc('settings/gym'));
    if (!member.exists || member.get('isDeleted')) throw new NotFoundException('Member not found');
    const memberships = this.db.collection('memberships').where('memberId', '==', memberId).where('isCancelled', '==', false);
    const { docs } = await transaction.get(memberships.where('startDate', '<=', day).orderBy('startDate', 'desc').limit(1));
    const membership = docs[0];
    const restricted = settings.get('requireActiveMembership') !== false;
    const membershipValid = membership && (membership.get('endDate') > day ||
      (settings.get('allowMembershipGrace') === true &&
       addDuration(membership.get('endDate'), membership.get('graceDays') ?? 0, 'days') > day));
    const needsOverride = member.get('isActive') !== true || (restricted && !membershipValid);
    if (reason && actor.role !== 'administrator') throw new ForbiddenException('Only administrators can override entry restrictions');
    if (needsOverride && !reason?.trim()) throw new ConflictException('An active member and valid membership are required for entry');
    return {
      memberId, memberName: `${member.get('firstName')} ${member.get('lastName')}`, memberReference: member.get('reference'),
      membershipId: membership?.id ?? null, overrideReason: reason?.trim() || null,
    };
  }

  private audit(transaction: Transaction, actor: Staff, id: string, action: string, memberId: string) {
    transaction.create(this.db.collection('auditLogs').doc(), {
      userId: actor.uid, action, entityType: 'attendance', entityId: id, timestamp: FieldValue.serverTimestamp(), changes: { memberId },
    });
  }

  private view(id: string, data: DocumentData) {
    return { ...data, id, checkInAt: data.checkInAt.toDate().toISOString(), checkOutAt: data.checkOutAt?.toDate().toISOString() ?? null };
  }
}
