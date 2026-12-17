import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject,
  NotFoundException, Param, Patch, Post, Query, Res,
} from '@nestjs/common';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { FieldPath, FieldValue, type DocumentData, type Transaction } from 'firebase-admin/firestore';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { CurrentStaff, Staff } from '../workspace';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { CreateMember, UpdateMember } from './member.dto';
import { calculateAge, gymDate, parseLocalDate } from '../common/local-date';
import { normalizeName } from '../common/search';
import { GymSettingsService } from '../settings/gym-settings.service';
import { membershipSnapshot } from '../memberships/membership-snapshot';

const PAGE_SIZE = 20;
const MEMBER_ID = /^[\w-]{1,128}$/;

@ApiTags('Members')
@Controller('members')
export class MembersController {
  constructor(
    @Inject(FIREBASE) private readonly firebase: FirebaseServices,
    private readonly settings: GymSettingsService,
  ) {}

  private today() {
    return gymDate(this.settings.get('timeZone', this.settings.defaults().timeZone));
  }

  private async activeAgeCategories() {
    const { docs } = await this.firebase.db.collection('ageCategories').where('isActive', '==', true).limit(200).get();
    return docs.map((doc) => ({ ...doc.data(), id: doc.id })) as {
      id: string; name: string; minAge: number; maxAge: number | null;
    }[];
  }

  private view(id: string, data: DocumentData, categories: Awaited<ReturnType<MembersController['activeAgeCategories']>>) {
    const { normalizedName, normalizedReference, photoPath, ...member } = data;
    const age = calculateAge(member.dateOfBirth, this.today());
    const bmi = member.heightCm && member.weightKg
      ? Math.round(member.weightKg / ((member.heightCm / 100) ** 2) * 10) / 10
      : null;
    const category = categories.find(({ minAge, maxAge }) => age >= minAge && age <= (maxAge ?? Infinity));
    return { ...member, id, age, bmi, hasPhoto: Boolean(photoPath), ageCategoryId: category?.id ?? null, ageCategoryName: category?.name ?? null };
  }

  private trainerView(id: string, data: DocumentData, categories: Awaited<ReturnType<MembersController['activeAgeCategories']>>) {
    const { reference, firstName, lastName, fitnessGoal, fitnessExperience, isActive, isDeleted, heightCm, weightKg } = data;
    const { age, ageCategoryName, bmi } = this.view(id, data, categories);
    return { id, reference, firstName, lastName, fitnessGoal, fitnessExperience, isActive, isDeleted, age, ageCategoryName, heightCm, weightKg, bmi };
  }

  private ref(id: string) {
    if (!MEMBER_ID.test(id)) throw new NotFoundException('Member not found');
    return this.firebase.db.collection('members').doc(id);
  }

  private memberQuery(search = '', status = 'current', sort = 'asc') {
    if (typeof search !== 'string' || search.length > 160 ||
        !['current', 'active', 'inactive', 'archived'].includes(status) ||
        (sort !== 'asc' && sort !== 'desc')) {
      throw new BadRequestException('Invalid member filters');
    }
    const term = normalizeName(search);
    const field = term.startsWith('gym-m') ? 'normalizedReference' : 'normalizedName';
    let query = this.firebase.db.collection('members').where('isDeleted', '==', status === 'archived');
    if (status === 'active' || status === 'inactive') query = query.where('isActive', '==', status === 'active');
    if (term) query = query.where(field, '>=', term).where(field, '<', term + '\uf8ff');
    return query.orderBy(field, sort).orderBy(FieldPath.documentId(), sort);
  }

  @Get()
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['current', 'active', 'inactive', 'archived'] })
  @ApiQuery({ name: 'sort', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async list(
    @CurrentStaff() actor: Staff,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('sort') sort?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') requestedLimit?: string,
  ) {
    const limit = requestedLimit === undefined ? PAGE_SIZE : Number(requestedLimit);
    if (typeof requestedLimit !== 'undefined' && (typeof requestedLimit !== 'string' || !/^\d+$/.test(requestedLimit) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw new BadRequestException('Member page size must be between 1 and 100');
    }
    let query = this.memberQuery(search, status, sort);
    if (actor.role === 'trainer') {
      if (status === 'archived') throw new BadRequestException('Archived members are unavailable to trainers');
      query = query.where('trainerId', '==', actor.uid);
    }
    if (cursor !== undefined && (typeof cursor !== 'string' || !MEMBER_ID.test(cursor))) {
      throw new BadRequestException('Invalid member cursor');
    }
    if (cursor) {
      const anchor = await this.ref(cursor).get();
      if (!anchor.exists || (actor.role === 'trainer' && anchor.get('trainerId') !== actor.uid)) {
        throw new BadRequestException('Invalid member cursor');
      }
      query = query.startAfter(anchor);
    }
    const [{ docs }, categories] = await Promise.all([query.limit(limit + 1).get(), this.activeAgeCategories()]);
    const items = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return {
      success: true,
      data: items.map((item) => actor.role === 'trainer'
        ? this.trainerView(item.id, item.data(), categories)
        : this.view(item.id, item.data(), categories)),
      pagination: { limit, hasMore, nextCursor: hasMore ? items.at(-1)?.id : null },
    };
  }

  @Get('trainers')
  async trainers() {
    const trainers = this.firebase.db.collection('users').where('role', '==', 'trainer').where('isActive', '==', true);
    const { docs } = await trainers.limit(200).get();
    return { success: true, data: docs.map((doc) => ({ id: doc.id, displayName: doc.get('displayName') as string })) };
  }

  @Get('assignment-candidates')
  async assignmentCandidates(
    @CurrentStaff() actor: Staff, @Query('search') search?: string, @Query('cursor') cursor?: string,
    @Query('ageCategoryId') ageCategoryId?: string, @Query('planId') planId?: string,
    @Query('trainerId') trainerId?: string, @Query('goal') goal?: string,
  ) {
    if ([cursor, ageCategoryId, planId, trainerId].some((value) => value !== undefined &&
      (typeof value !== 'string' || !MEMBER_ID.test(value))) ||
      (goal !== undefined && (typeof goal !== 'string' || goal.length > 100))) {
      throw new BadRequestException('Invalid assignment filters');
    }
    const { db } = this.firebase;
    const today = this.today();
    let query = this.memberQuery(search, 'active');
    if (actor.role === 'trainer') query = query.where('trainerId', '==', actor.uid);
    if (cursor) {
      const anchor = await this.ref(cursor).get();
      if (!anchor.exists || (actor.role === 'trainer' && anchor.get('trainerId') !== actor.uid)) {
        throw new BadRequestException('Invalid assignment cursor');
      }
      query = query.startAfter(anchor);
    }
    const limit = 50;
    const { docs } = await query.limit(limit + 1).get();
    const category = ageCategoryId ? (await this.activeAgeCategories()).find(({ id }) => id === ageCategoryId) : undefined;
    if (ageCategoryId && !category) throw new BadRequestException('Select an active age category');
    const matching = docs.slice(0, limit).filter((doc) => {
      if (trainerId && doc.get('trainerId') !== trainerId) return false;
      if (goal && !normalizeName(doc.get('fitnessGoal') ?? '').includes(normalizeName(goal))) return false;
      if (!category) return true;
      const age = calculateAge(doc.get('dateOfBirth'), today);
      return age >= category.minAge && age <= (category.maxAge ?? Infinity);
    });
    const filtered = planId ? (await Promise.all(matching.map(async (doc) => {
      const matchingPeriod = await db.collection('memberships').where('memberId', '==', doc.id).where('planId', '==', planId)
        .where('isCancelled', '==', false).where('startDate', '<=', today).where('endDate', '>', today)
        .orderBy('startDate').orderBy('endDate').limit(1).get();
      return matchingPeriod.empty ? undefined : doc;
    }))).filter((doc) => doc !== undefined) : matching;
    const hasMore = docs.length > limit;
    return { success: true, data: filtered.map((doc) => ({
      id: doc.id, firstName: doc.get('firstName'), lastName: doc.get('lastName'), reference: doc.get('reference'),
    })), pagination: { limit, hasMore, nextCursor: hasMore ? docs[limit - 1].id : null } };
  }

  @Get('export')
  async exportMembers(
    @Query('search') search: string | undefined,
    @Query('status') status: string | undefined,
    @Query('sort') sort: string | undefined,
    @Res() response: ServerResponse,
  ) {
    const query = this.memberQuery(search, status, sort);
    const batchSize = 200;
    let page = await query.limit(batchSize).get();
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader('Content-Disposition', 'attachment; filename="fitcore-members.csv"');
    response.setHeader('Cache-Control', 'no-store');
    response.write('\uFEFFMember ID,First name,Last name,Status\r\n');
    const abort = new AbortController();
    response.once('close', () => abort.abort());
    try {
      while (!response.destroyed) {
        for (const doc of page.docs) {
          const data = doc.data();
          const state = data.isDeleted ? 'Archived' : data.isActive ? 'Active' : 'Inactive';
          const row = [data.reference, data.firstName, data.lastName, state].map((value: string) => {
            const safe = /^[=+@\-\t\r\n]/u.test(value) ? "'" + value : value;
            return `"${safe.replaceAll('"', '""')}"`;
          }).join(',');
          if (!response.write(row + '\r\n')) await once(response, 'drain', { signal: abort.signal });
        }
        const last = page.docs.at(-1);
        if (page.size < batchSize || !last) break;
        page = await query.startAfter(last).limit(batchSize).get();
      }
      response.end();
    } catch {
      response.destroy();
    }
  }

  @Get(':id')
  async get(@Param('id') id: string, @CurrentStaff() actor?: Staff) {
    const doc = await this.ref(id).get();
    const member = doc.data();
    if (!member || (actor?.role === 'trainer' && (member.trainerId !== actor.uid || member.isDeleted))) {
      throw new NotFoundException('Member not found');
    }
    const categories = await this.activeAgeCategories();
    return { success: true, data: actor?.role === 'trainer'
      ? this.trainerView(id, member, categories)
      : this.view(id, member, categories) };
  }

  @Post()
  async create(@Body() input: CreateMember, @CurrentStaff() actor: Staff) {
    calculateAge(input.dateOfBirth, this.today());
    const { membershipPlanId, membershipStartDate, ...details } = input;
    const registrationDate = input.registrationDate ?? this.today();
    parseLocalDate(registrationDate);
    if (registrationDate > this.today() || registrationDate < input.dateOfBirth) throw new BadRequestException('Invalid registration date');
    if (Boolean(membershipPlanId) !== Boolean(membershipStartDate)) {
      throw new BadRequestException('Select a membership plan and start date together');
    }
    if (membershipStartDate) parseLocalDate(membershipStartDate);
    if (membershipStartDate && (membershipStartDate < registrationDate || input.isActive === false)) {
      throw new BadRequestException('Initial memberships require an active member and a start date on or after registration');
    }
    const db = this.firebase.db;
    const counter = db.doc('counters/members');
    const ref = db.collection('members').doc();
    const firstName = input.firstName.trim();
    const lastName = input.lastName.trim();
    const membershipRef = membershipPlanId ? db.collection('memberships').doc() : undefined;
    await db.runTransaction(async (transaction) => {
      const sequence = ((await transaction.get(counter)).get('value') ?? 0) + 1;
      await this.checkPaymentCategory(transaction, input.paymentCategoryId);
      await this.checkTrainer(transaction, input.trainerId);
      const reference = `GYM-M${String(sequence).padStart(6, '0')}`;
      const stamp = FieldValue.serverTimestamp();
      let paymentCategoryId = input.paymentCategoryId ?? null;
      if (membershipPlanId && membershipStartDate && membershipRef) {
        const [planDoc, configuration] = await transaction.getAll(db.collection('membershipPlans').doc(membershipPlanId), db.doc('settings/gym'));
        const plan = planDoc.data();
        if (!plan?.isActive) throw new BadRequestException('Select an active membership plan');
        if (paymentCategoryId && paymentCategoryId !== plan.paymentCategoryId) {
          throw new BadRequestException('Payment category must match the selected membership plan');
        }
        paymentCategoryId = plan.paymentCategoryId;
        await this.checkPaymentCategory(transaction, paymentCategoryId);
        transaction.create(membershipRef, {
          ...membershipSnapshot({
            member: { id: ref.id, name: `${firstName} ${lastName}`, reference },
            planId: membershipPlanId, plan, startDate: membershipStartDate,
            registrationFeeMinor: plan.registrationFeeMinor,
            currency: configuration.get('currency') ?? this.settings.defaults().currency,
          }),
          createdAt: stamp, updatedAt: stamp, createdBy: actor.uid, updatedBy: actor.uid,
        });
        transaction.create(db.collection('auditLogs').doc(), {
          userId: actor.uid, action: 'assign', entityType: 'membership', entityId: membershipRef.id,
          timestamp: stamp, changes: { memberId: ref.id, planId: membershipPlanId },
        });
      }
      transaction.set(counter, { value: sequence });
      transaction.create(ref, {
        ...Object.fromEntries(Object.entries(details).filter(([, value]) => value !== null && value !== undefined)),
        firstName, lastName, reference, normalizedReference: reference.toLowerCase(),
        normalizedName: normalizeName(`${firstName} ${lastName}`),
        registrationDate, paymentCategoryId,
        isActive: input.isActive ?? true, isDeleted: false,
        createdAt: stamp, updatedAt: stamp, createdBy: actor.uid, updatedBy: actor.uid,
      });
      transaction.create(db.collection('auditLogs').doc(), this.audit(actor, ref.id, 'create'));
    });
    return this.get(ref.id);
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() input: UpdateMember, @CurrentStaff() actor: Staff) {
    if (input.dateOfBirth !== undefined) calculateAge(input.dateOfBirth, this.today());
    if (input.registrationDate !== undefined) {
      parseLocalDate(input.registrationDate);
      if (input.registrationDate > this.today()) throw new BadRequestException('Registration date cannot be in the future');
    }
    const db = this.firebase.db;
    const ref = this.ref(id);
    const changes = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    await db.runTransaction(async (transaction) => {
      const member = (await transaction.get(ref)).data();
      if (!member) throw new NotFoundException('Member not found');
      if (member.isDeleted) throw new ConflictException('Restore this member before editing');
      const registrationDate = input.registrationDate ?? member.registrationDate;
      if (registrationDate && registrationDate < (input.dateOfBirth ?? member.dateOfBirth)) {
        throw new BadRequestException('Registration date cannot precede the date of birth');
      }
      if (input.paymentCategoryId !== member.paymentCategoryId) {
        await this.checkPaymentCategory(transaction, input.paymentCategoryId);
      }
      if (input.trainerId !== member.trainerId) await this.checkTrainer(transaction, input.trainerId);
      const firstName = input.firstName?.trim() ?? member.firstName;
      const lastName = input.lastName?.trim() ?? member.lastName;
      transaction.update(ref, {
        ...changes, firstName, lastName, normalizedName: normalizeName(`${firstName} ${lastName}`),
        updatedAt: FieldValue.serverTimestamp(), updatedBy: actor.uid,
      });
      transaction.create(db.collection('auditLogs').doc(), this.audit(actor, id, 'update', Object.keys(changes)));
    });
    return this.get(id);
  }

  @Delete(':id')
  archive(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    return this.setArchived(id, actor, true);
  }

  @Post(':id/restore')
  restore(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    return this.setArchived(id, actor, false);
  }

  private async setArchived(id: string, actor: Staff, archived: boolean) {
    const db = this.firebase.db;
    const ref = this.ref(id);
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new NotFoundException('Member not found');
      if (snapshot.get('isDeleted') === archived) return;
      const stamp = FieldValue.serverTimestamp();
      transaction.update(ref, {
        isDeleted: archived,
        deletedAt: archived ? stamp : FieldValue.delete(),
        deletedBy: archived ? actor.uid : FieldValue.delete(),
        updatedAt: stamp, updatedBy: actor.uid,
      });
      transaction.create(db.collection('auditLogs').doc(), this.audit(actor, id, archived ? 'archive' : 'restore'));
    });
    return this.get(id);
  }

  private audit(actor: Staff, id: string, action: string, fields: string[] = []) {
    return { userId: actor.uid, action, entityType: 'member', entityId: id, timestamp: FieldValue.serverTimestamp(), changes: { fields } };
  }

  private async checkPaymentCategory(transaction: Transaction, id?: string | null) {
    if (!id) return;
    const category = await transaction.get(this.firebase.db.collection('paymentCategories').doc(id));
    if (category.get('isActive') !== true) throw new BadRequestException('Select an active payment category');
  }

  private async checkTrainer(transaction: Transaction, id?: string | null) {
    if (!id) return;
    const trainer = await transaction.get(this.firebase.db.collection('users').doc(id));
    if (trainer.get('role') !== 'trainer' || trainer.get('isActive') !== true) {
      throw new BadRequestException('Select an active trainer');
    }
  }
}
