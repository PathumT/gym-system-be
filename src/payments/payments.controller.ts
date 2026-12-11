import {
  BadRequestException, Body, ConflictException, Controller, Get, Headers, Inject,
  NotFoundException, Param, Post, Query, Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import { FieldValue, type DocumentReference, type Transaction } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import PDFDocument from 'pdfkit';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { gymDate, parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { GymSettingsService } from '../settings/gym-settings.service';

const ID = /^[\w-]{1,128}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const methods = ['cash', 'bankTransfer', 'card', 'online', 'other'];
const hash = (input: string) => createHash('sha256').update(input).digest('hex');

class PaymentDto {
  @IsString()
  @Matches(ID)
  membershipId!: string;

  @IsInt()
  @Min(1)
  @Max(200_000_000)
  amountMinor!: number;

  @IsIn(methods)
  method!: string;

  @IsString()
  @Matches(datePattern)
  paymentDate!: string;

  @IsOptional()
  @IsString()
  @Length(0, 120)
  reference?: string;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  notes?: string;
}

class AdjustmentDto {
  @IsString()
  @Length(3, 300)
  @Matches(/\S/)
  reason!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200_000_000)
  amountMinor?: number;
}

@ApiTags('Membership payments')
@ApiBearerAuth()
@Roles('administrator', 'receptionist')
@Controller()
export class PaymentsController {
  constructor(
    @Inject(FIREBASE) private readonly firebase: FirebaseServices,
    private readonly settings: GymSettingsService,
  ) {}

  private today() { return gymDate(this.settings.get('timeZone', this.settings.defaults().timeZone)); }

  private record(id: string) {
    if (!ID.test(id)) throw new NotFoundException('Payment not found');
    return this.firebase.db.collection('payments').doc(id);
  }

  private requestRef(actor: Staff, key: string | undefined) {
    if (typeof key !== 'string' || !/^[\w-]{12,128}$/.test(key)) {
      throw new BadRequestException('A valid Idempotency-Key header is required');
    }
    return this.firebase.db.collection('idempotencyRecords').doc(hash(`payments:${actor.uid}:${key}`));
  }

  private async replay(transaction: Transaction, ref: DocumentReference, signature: string) {
    const prior = await transaction.get(ref);
    if (!prior.exists) return undefined;
    if (prior.get('signature') !== signature) throw new ConflictException('This idempotency key was already used for different payment data');
    return String(prior.get('paymentId'));
  }

  @Get('payments')
  list(
    @Query('cursor') cursor?: string, @Query('method') method?: string, @Query('from') from?: string,
    @Query('to') to?: string, @Query('receipt') receipt?: string,
  ) { return this.find({ cursor, method, from, to, receipt }); }

  @Get('members/:memberId/payments')
  history(@Param('memberId') memberId: string, @Query('cursor') cursor?: string) {
    return this.find({ memberId, cursor });
  }

  private async find(input: { cursor?: string; method?: string; from?: string; to?: string; receipt?: string; memberId?: string }) {
    const { cursor, method, from, to, receipt, memberId } = input;
    if ((cursor !== undefined && (typeof cursor !== 'string' || !ID.test(cursor))) ||
        (memberId !== undefined && !ID.test(memberId)) || (method !== undefined && !methods.includes(method)) ||
        (receipt !== undefined && (typeof receipt !== 'string' || !/^[A-Z][A-Z0-9-]{1,20}-\d+$/i.test(receipt)))) {
      throw new BadRequestException('Invalid payment filters');
    }
    if (from !== undefined) parseLocalDate(from);
    if (to !== undefined) parseLocalDate(to);
    if (from && to && from > to) throw new BadRequestException('The end date must follow the start date');
    let query: FirebaseFirestore.Query = this.firebase.db.collection('payments');
    if (memberId) query = query.where('memberId', '==', memberId);
    if (method) query = query.where('method', '==', method);
    if (receipt) query = query.where('receiptNumber', '==', receipt.toUpperCase());
    if (from) query = query.where('paymentDate', '>=', from);
    if (to) query = query.where('paymentDate', '<=', to);
    query = query.orderBy('paymentDate', 'desc');
    if (cursor) {
      const anchor = await this.record(cursor).get();
      if (!anchor.exists || (memberId && anchor.get('memberId') !== memberId)) throw new BadRequestException('Invalid payment cursor');
      query = query.startAfter(anchor);
    }
    const limit = 20;
    const { docs } = await query.limit(limit + 1).get();
    const page = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return { success: true, data: page.map((doc) => ({ ...doc.data(), id: doc.id })),
      pagination: { limit, hasMore, nextCursor: hasMore ? page.at(-1)?.id : null } };
  }

  @Get('payments/:id')
  async get(@Param('id') id: string) {
    const doc = await this.record(id).get();
    if (!doc.exists) throw new NotFoundException('Payment not found');
    return { success: true, data: { ...doc.data(), id } };
  }

  @Post('payments')
  async collect(@Body() body: PaymentDto, @CurrentStaff() actor: Staff, @Headers('idempotency-key') key?: string) {
    parseLocalDate(body.paymentDate);
    if (body.paymentDate > this.today()) throw new BadRequestException('Payment date cannot be in the future');
    const { db } = this.firebase;
    const idempotency = this.requestRef(actor, key);
    const payment = db.collection('payments').doc();
    const membership = db.collection('memberships').doc(body.membershipId);
    const counter = db.doc('counters/receipts');
    const reference = body.reference?.trim() || null;
    const notes = body.notes?.trim() || null;
    const signature = hash(JSON.stringify(['collect', body.membershipId, body.amountMinor, body.method, body.paymentDate, reference, notes]));
    const id = await db.runTransaction(async (transaction) => {
      const replayed = await this.replay(transaction, idempotency, signature);
      if (replayed) return replayed;
      const [period, sequence] = await transaction.getAll(membership, counter);
      const billing = period.data();
      if (!billing) throw new NotFoundException('Membership not found');
      if (billing.isCancelled) throw new ConflictException('Cancelled memberships cannot receive payments');
      const paidMinor = billing.paidMinor + body.amountMinor;
      const outstandingMinor = billing.totalMinor - paidMinor;
      if (outstandingMinor < 0) throw new ConflictException('Payment exceeds the outstanding amount');
      const next = (sequence.get('value') ?? 0) + 1;
      const prefix = this.settings.get('receiptPrefix', 'GYM-REC-');
      const receiptNumber = `${prefix}${String(next).padStart(6, '0')}`;
      const stamp = FieldValue.serverTimestamp();
      const registrationIncomeMinor = Math.min(billing.registrationFeeMinor, paidMinor) - Math.min(billing.registrationFeeMinor, billing.paidMinor);
      transaction.set(counter, { value: next });
      transaction.create(payment, {
        receiptNumber, membershipId: membership.id, memberId: billing.memberId, memberName: billing.memberName,
        memberReference: billing.memberReference, planName: billing.planName, currency: billing.currency,
        feeMinor: billing.feeMinor, registrationFeeMinor: billing.registrationFeeMinor,
        discountMinor: billing.discountMinor, totalMinor: billing.totalMinor,
        amountMinor: body.amountMinor, registrationIncomeMinor, adjustedMinor: 0, outstandingMinor,
        status: outstandingMinor === 0 ? 'paid' : 'partiallyPaid', method: body.method, paymentDate: body.paymentDate,
        reference, notes, recordedBy: actor.uid, createdAt: stamp, updatedAt: stamp,
      });
      transaction.update(membership, { paidMinor, hasOutstanding: outstandingMinor > 0, updatedAt: stamp, updatedBy: actor.uid });
      transaction.create(idempotency, { signature, paymentId: payment.id, createdAt: stamp });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: 'recordPayment', entityType: 'payment', entityId: payment.id,
        timestamp: stamp, changes: { amountMinor: body.amountMinor, membershipId: membership.id },
      });
      return payment.id;
    });
    return this.get(id);
  }

  @Post('payments/:id/refund')
  @Roles('administrator')
  refund(@Param('id') id: string, @Body() body: AdjustmentDto, @CurrentStaff() actor: Staff, @Headers('idempotency-key') key?: string) {
    return this.adjust(id, body, actor, 'refund', key);
  }

  @Post('payments/:id/void')
  @Roles('administrator')
  void(@Param('id') id: string, @Body() body: AdjustmentDto, @CurrentStaff() actor: Staff, @Headers('idempotency-key') key?: string) {
    if (body.amountMinor !== undefined) throw new BadRequestException('Voids reverse the full remaining amount');
    return this.adjust(id, body, actor, 'void', key);
  }

  private async adjust(id: string, body: AdjustmentDto, actor: Staff, type: 'refund' | 'void', key?: string) {
    const { db } = this.firebase;
    const payment = this.record(id);
    const idempotency = this.requestRef(actor, key);
    const reason = body.reason.trim();
    const signature = hash(JSON.stringify([type, id, body.amountMinor ?? null, reason]));
    await db.runTransaction(async (transaction) => {
      if (await this.replay(transaction, idempotency, signature)) return;
      const source = (await transaction.get(payment)).data();
      if (!source) throw new NotFoundException('Payment not found');
      const membership = db.collection('memberships').doc(source.membershipId);
      const related = await transaction.get(membership);
      const available = source.amountMinor - source.adjustedMinor;
      const amountMinor = body.amountMinor ?? available;
      const paidBefore = Number(related.get('paidMinor'));
      const registrationFee = Number(related.get('registrationFeeMinor'));
      if (!related.exists || amountMinor < 1 || amountMinor > available || amountMinor > paidBefore) {
        throw new ConflictException('Adjustment exceeds the reversible amount');
      }
      const adjustedMinor = source.adjustedMinor + amountMinor;
      const registrationReversalMinor = Math.min(registrationFee, paidBefore) - Math.min(registrationFee, paidBefore - amountMinor);
      const stamp = FieldValue.serverTimestamp();
      const adjustment = db.collection('paymentAdjustments').doc();
      transaction.create(adjustment, {
        paymentId: id, memberId: source.memberId, membershipId: membership.id,
        amountMinor, registrationReversalMinor, method: source.method, currency: source.currency,
        reason, type, recordedBy: actor.uid, createdAt: stamp, adjustmentDate: this.today(),
      });
      transaction.update(payment, {
        adjustedMinor, updatedAt: stamp,
        status: type === 'void' ? 'voided' : adjustedMinor === source.amountMinor ? 'refunded' : 'partiallyRefunded',
      });
      transaction.update(membership, { paidMinor: paidBefore - amountMinor, hasOutstanding: true, updatedAt: stamp, updatedBy: actor.uid });
      transaction.create(idempotency, { signature, paymentId: id, adjustmentId: adjustment.id, createdAt: stamp });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: type, entityType: 'payment', entityId: id, timestamp: stamp,
        changes: { amountMinor, adjustmentId: adjustment.id },
      });
    });
    return this.get(id);
  }

  @Get('payments/:id/receipt')
  async receipt(@Param('id') id: string, @Query('layout') layout: string | undefined, @Res() response: ServerResponse) {
    if (layout !== undefined && layout !== 'a4' && layout !== 'thermal') throw new BadRequestException('Invalid receipt layout');
    const doc = await this.record(id).get();
    const payment = doc.data();
    if (!payment) throw new NotFoundException('Payment not found');
    const currency = new Intl.NumberFormat('en', { style: 'currency', currency: payment.currency });
    const minorScale = 10 ** (currency.resolvedOptions().maximumFractionDigits ?? 2);
    const money = (minor: number) => currency.format(minor / minorScale);
    const thermal = (layout ?? this.settings.get('receiptLayout', 'a4')) === 'thermal';
    const receipt = new PDFDocument({ size: thermal ? [226.77, 420] : 'A4', margin: thermal ? 13 : 44 });
    const logo = await this.settings.logo();
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader('Content-Disposition', `inline; filename="${payment.receiptNumber}.pdf"`);
    response.setHeader('Cache-Control', 'private, no-store');
    receipt.pipe(response);
    if (logo) {
      try { receipt.image(logo, { fit: [44, 44] }).moveDown(); } catch { /* Continue if the stored logo cannot be decoded. */ }
    }
    receipt.fontSize(18).text(this.settings.get('gymName', 'FitCore')).moveDown(0.5);
    for (const field of ['address', 'phone', 'email']) {
      const value = this.settings.get(field, '');
      if (value) receipt.fontSize(9).text(value);
    }
    receipt.fontSize(12).text(`Payment receipt ${payment.receiptNumber}`).moveDown();
    receipt.fontSize(10);
    [
      ['Date', payment.paymentDate], ['Member', `${payment.memberName} (${payment.memberReference})`],
      ['Membership', payment.planName], ['Method', payment.method], ['Status', payment.status],
      ['Membership fee', money(payment.feeMinor)], ['Registration fee', money(payment.registrationFeeMinor)],
      ['Discount', money(payment.discountMinor)], ['Amount received', money(payment.amountMinor)],
      ['Balance after payment', money(payment.outstandingMinor)], ['Reversed', money(payment.adjustedMinor)],
    ].forEach(([label, value]) => { receipt.text(`${label}: ${value}`); });
    for (const key of ['receiptFooter', 'receiptTerms']) {
      const value = this.settings.get(key, '');
      if (value) receipt.moveDown().fontSize(8).text(value);
    }
    receipt.end();
  }
}
