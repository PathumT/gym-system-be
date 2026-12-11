import {
  BadRequestException, Body, ConflictException, Controller, Get, Inject, NotFoundException,
  Param, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, Length, Matches } from 'class-validator';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { addDuration, gymDate, parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { GymSettingsService } from '../settings/gym-settings.service';
import { membershipSnapshot } from './membership-snapshot';

const ID = /^[\w-]{1,128}$/;
const statuses = ['all', 'active', 'expiring', 'expired', 'scheduled', 'cancelled'];

class AssignMembership {
  @IsString()
  @Matches(ID)
  memberId!: string;

  @IsString()
  @Matches(ID)
  planId!: string;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  startDate!: string;
}

class RenewMembership {
  @IsOptional()
  @IsString()
  @Matches(ID)
  planId?: string;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  startDate!: string;
}

class CancelMembership {
  @IsString()
  @Length(3, 300)
  @Matches(/\S/)
  reason!: string;
}

class ChangeMembershipPlan extends RenewMembership {
  @IsString()
  @Length(3, 300)
  @Matches(/\S/)
  reason!: string;
}

@ApiTags('Memberships')
@ApiBearerAuth()
@Roles('administrator', 'receptionist')
@Controller()
export class MembershipsController {
  constructor(
    @Inject(FIREBASE) private readonly firebase: FirebaseServices,
    private readonly settings: GymSettingsService,
  ) {}

  private today() { return gymDate(this.settings.get('timeZone', this.settings.defaults().timeZone)); }
  private warningBoundary(today: string) {
    return addDuration(today, this.settings.get('expiryWarningDays', this.settings.defaults().expiryWarningDays), 'days');
  }

  private data(id: string, values: DocumentData) {
    const today = this.today();
    const status = values.isCancelled ? 'cancelled' : values.startDate > today ? 'scheduled' :
      values.endDate <= today ? 'expired' : values.endDate <= this.warningBoundary(today) ? 'expiring' : 'active';
    const outstandingMinor = values.totalMinor - values.paidMinor;
    const paymentStatus = outstandingMinor === 0 ? 'paid' : values.paidMinor === 0 ? 'unpaid' : 'partiallyPaid';
    return { ...values, id, status, paymentStatus, outstandingMinor };
  }

  @Get('memberships')
  list(@Query('status') status?: string, @Query('cursor') cursor?: string) {
    return this.find(undefined, status, cursor);
  }

  @Get('members/:memberId/memberships')
  memberHistory(@Param('memberId') memberId: string, @Query('cursor') cursor?: string) {
    return this.find(memberId, 'all', cursor);
  }

  private async find(memberId?: string, status = 'all', cursor?: string) {
    if (!statuses.includes(status) || (cursor !== undefined && (typeof cursor !== 'string' || !ID.test(cursor))) ||
        (memberId !== undefined && !ID.test(memberId))) throw new BadRequestException('Invalid membership query');
    const db = this.firebase.db;
    const collection = db.collection('memberships');
    const today = this.today();
    let query: FirebaseFirestore.Query = collection;
    if (memberId) query = query.where('memberId', '==', memberId);
    if (status === 'cancelled') query = query.where('isCancelled', '==', true);
    if (status !== 'all' && status !== 'cancelled') query = query.where('isCancelled', '==', false);
    const byEnd = status === 'active' || status === 'expiring' || status === 'expired';
    if (status === 'scheduled') query = query.where('startDate', '>', today);
    if (status === 'expired') query = query.where('endDate', '<=', today);
    if (status === 'active' || status === 'expiring') {
      query = query.where('endDate', '>', today).where('startDate', '<=', today);
      if (status === 'expiring') query = query.where('endDate', '<=', this.warningBoundary(today));
    }
    query = byEnd ? query.orderBy('endDate', 'asc').orderBy('startDate', 'asc') : query.orderBy('startDate', 'desc');
    if (cursor) {
      const anchor = await collection.doc(cursor).get();
      if (!anchor.exists || (memberId && anchor.get('memberId') !== memberId)) {
        throw new BadRequestException('Invalid membership cursor');
      }
      query = query.startAfter(anchor);
    }
    const limit = 20;
    const { docs } = await query.limit(limit + 1).get();
    const page = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return {
      success: true,
      data: page.map((doc) => this.data(doc.id, doc.data())),
      pagination: { limit, hasMore, nextCursor: hasMore ? page.at(-1)?.id : null },
    };
  }

  @Post('memberships')
  assign(@Body() values: AssignMembership, @CurrentStaff() actor: Staff) {
    return this.open(values, actor);
  }

  @Post('memberships/:id/renew')
  renew(@Param('id') id: string, @Body() values: RenewMembership, @CurrentStaff() actor: Staff) {
    if (!ID.test(id)) throw new NotFoundException('Membership not found');
    return this.open(values, actor, id);
  }

  @Post('memberships/:id/change-plan')
  changePlan(@Param('id') id: string, @Body() values: ChangeMembershipPlan, @CurrentStaff() actor: Staff) {
    if (!ID.test(id)) throw new NotFoundException('Membership not found');
    if (!values.planId) throw new BadRequestException('Select a replacement plan');
    if (values.startDate !== this.today()) throw new BadRequestException('Plan changes take effect today');
    return this.open(values, actor, id, values.reason.trim());
  }

  private async open(values: AssignMembership | RenewMembership, actor: Staff, previousId?: string, replacementReason?: string) {
    parseLocalDate(values.startDate);
    const { db } = this.firebase;
    const memberships = db.collection('memberships');
    const ref = memberships.doc();
    await db.runTransaction(async (transaction) => {
      const previous = previousId ? (await transaction.get(memberships.doc(previousId))).data() : undefined;
      if (previousId && !previous) throw new NotFoundException('Membership not found');
      if (previous?.isCancelled) throw new ConflictException('Cancelled membership cannot be renewed');
      if (replacementReason && (!previous || previous.startDate > this.today() || previous.endDate <= this.today())) {
        throw new ConflictException('Only a current membership can change plans immediately');
      }
      const memberId = previous?.memberId ?? ('memberId' in values ? values.memberId : undefined);
      const planId = values.planId ?? previous?.planId;
      if (!memberId || !planId) throw new BadRequestException('Select a member and membership plan');
      const memberRef = db.collection('members').doc(memberId);
      const [memberDoc, planDoc, configuration] = await transaction.getAll(memberRef, db.collection('membershipPlans').doc(planId), db.doc('settings/gym'));
      const member = memberDoc.data();
      const plan = planDoc.data();
      if (!member || member.isDeleted || !member.isActive) throw new ConflictException('Select an active member');
      if (!plan?.isActive) throw new ConflictException('Select an active membership plan');
      if (replacementReason && planId === previous?.planId) throw new ConflictException('Select a different membership plan');
      const category = await transaction.get(db.collection('paymentCategories').doc(plan.paymentCategoryId));
      if (category.get('isActive') !== true) throw new ConflictException('The plan payment category is archived');
      const startDate = !replacementReason && previous?.endDate && previous.endDate > values.startDate ? previous.endDate : values.startDate;
      const endDate = addDuration(startDate, plan.durationValue, plan.durationUnit);
      const withinMember = memberships.where('memberId', '==', memberId);
      const overlap = await transaction.get(withinMember.where('isCancelled', '==', false)
        .where('startDate', '<', endDate).where('endDate', '>', startDate).limit(replacementReason ? 2 : 1));
      if (overlap.docs.some((doc) => !replacementReason || doc.id !== previousId)) {
        throw new ConflictException('The membership dates overlap an existing period');
      }
      if (previousId) {
        const renewed = await transaction.get(withinMember.where('previousMembershipId', '==', previousId).where('isCancelled', '==', false).limit(1));
        if (!renewed.empty) throw new ConflictException('This membership already has a renewal');
      }
      const prior = previous ? undefined : await transaction.get(withinMember.limit(1));
      const registrationFeeMinor = prior?.empty ? plan.registrationFeeMinor : 0;
      const stamp = FieldValue.serverTimestamp();
      if (replacementReason && previousId) {
        transaction.update(memberships.doc(previousId), {
          isCancelled: true, cancelledAt: stamp, cancelledBy: actor.uid, cancellationReason: replacementReason,
          replacedByMembershipId: ref.id, updatedAt: stamp, updatedBy: actor.uid,
        });
      }
      transaction.create(ref, {
        ...membershipSnapshot({
          member: { id: memberId, name: `${member.firstName} ${member.lastName}`, reference: member.reference },
          planId, plan, startDate, registrationFeeMinor,
          currency: configuration.get('currency') ?? this.settings.defaults().currency, previousId,
        }),
        createdAt: stamp, updatedAt: stamp, createdBy: actor.uid, updatedBy: actor.uid,
      });
      transaction.update(memberRef, { membershipRevision: FieldValue.increment(1) });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: replacementReason ? 'changePlan' : previousId ? 'renew' : 'assign', entityType: 'membership',
        entityId: ref.id, timestamp: stamp, changes: { memberId, planId, startDate, endDate },
      });
    });
    const snapshot = await ref.get();
    return { success: true, data: this.data(ref.id, snapshot.data()!) };
  }

  @Post('memberships/:id/cancel')
  async cancel(@Param('id') id: string, @Body() body: CancelMembership, @CurrentStaff() actor: Staff) {
    if (!ID.test(id)) throw new NotFoundException('Membership not found');
    const { db } = this.firebase;
    const ref = db.collection('memberships').doc(id);
    await db.runTransaction(async (transaction) => {
      const doc = await transaction.get(ref);
      if (!doc.exists) throw new NotFoundException('Membership not found');
      if (doc.get('isCancelled')) return;
      const stamp = FieldValue.serverTimestamp();
      transaction.update(ref, {
        isCancelled: true, cancelledAt: stamp, cancelledBy: actor.uid, cancellationReason: body.reason.trim(),
        updatedAt: stamp, updatedBy: actor.uid,
      });
      transaction.update(db.collection('members').doc(doc.get('memberId')), { membershipRevision: FieldValue.increment(1) });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: 'cancel', entityType: 'membership', entityId: id, timestamp: stamp,
      });
    });
    return { success: true, data: this.data(id, (await ref.get()).data()!) };
  }
}
