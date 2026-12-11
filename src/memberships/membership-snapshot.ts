import type { DocumentData } from 'firebase-admin/firestore';
import { addDuration } from '../common/local-date';

export function membershipSnapshot(values: {
  member: { id: string; name: string; reference: string };
  planId: string;
  plan: DocumentData;
  startDate: string;
  registrationFeeMinor: number;
  currency: string;
  previousId?: string;
}) {
  const { member, plan, planId, startDate, registrationFeeMinor, currency, previousId } = values;
  const endDate = addDuration(startDate, plan.durationValue, plan.durationUnit);
  const totalMinor = plan.feeMinor + registrationFeeMinor - plan.discountMinor;
  return {
    memberId: member.id, memberName: member.name, memberReference: member.reference,
    planId, planName: plan.name, paymentCategoryId: plan.paymentCategoryId,
    durationValue: plan.durationValue, durationUnit: plan.durationUnit, graceDays: plan.graceDays,
    startDate, endDate, feeMinor: plan.feeMinor, registrationFeeMinor, discountMinor: plan.discountMinor,
    totalMinor, paidMinor: 0, currency, hasOutstanding: totalMinor > 0,
    previousMembershipId: previousId ?? null, isCancelled: false,
  };
}
