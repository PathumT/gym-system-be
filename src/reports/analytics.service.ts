import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { AggregateField, type Query } from 'firebase-admin/firestore';
import { addDuration, gymDate, parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { GymSettingsService } from '../settings/gym-settings.service';

type Period = { from?: string; to?: string };

@Injectable()
export class AnalyticsService {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly settings: GymSettingsService) {}

  get db() { return this.firebase.db; }
  timeZone() { return this.settings.get('timeZone', this.settings.defaults().timeZone); }
  today() { return gymDate(this.timeZone()); }
  monthStart(day = this.today()) { return day.slice(0, 7) + '-01'; }
  warningBoundary(day = this.today()) {
    return addDuration(day, this.settings.get('expiryWarningDays', this.settings.defaults().expiryWarningDays), 'days');
  }

  range(collection: string, field: string, { from, to }: Period = {}): Query {
    let query: Query = this.db.collection(collection);
    if (from) query = query.where(field, '>=', from);
    if (to) query = query.where(field, '<=', to);
    return query;
  }

  period(from?: string, to?: string, fallback = true): Period {
    if (from !== undefined) parseLocalDate(from);
    if (to !== undefined) parseLocalDate(to);
    const lower = from || (fallback ? this.monthStart() : undefined);
    const upper = to || (fallback ? this.today() : undefined);
    if (lower && upper && lower > upper) throw new BadRequestException('The end date must be on or after the start date');
    return { from: lower, to: upper };
  }

  async count(query: Query) { return (await query.count().get()).data().count; }

  async sums<T extends string>(query: Query, aliases: Record<T, string>) {
    const fields = Object.fromEntries(Object.entries(aliases).map(([alias, field]) => [alias, AggregateField.sum(String(field))]));
    return (await query.aggregate(fields).get()).data() as Record<T, number>;
  }

  async finance(period: Period, scope: 'all' | 'memberships' | 'sales' = 'all') {
    const zeroMembership = { paymentsMinor: 0, paymentRefundsMinor: 0, registrationIncomeMinor: 0, registrationReversalMinor: 0 };
    const zeroSales = { salesMinor: 0, taxMinor: 0, salesDiscountMinor: 0, costMinor: 0, salesRefundsMinor: 0, refundNetMinor: 0, recoveredCostMinor: 0 };
    const [membership, sales] = await Promise.all([
      scope === 'sales' ? Promise.resolve(zeroMembership) : Promise.all([
        this.sums(this.range('payments', 'paymentDate', period), { paymentsMinor: 'amountMinor', registrationIncomeMinor: 'registrationIncomeMinor' }),
        this.sums(this.range('paymentAdjustments', 'adjustmentDate', period), { paymentRefundsMinor: 'amountMinor', registrationReversalMinor: 'registrationReversalMinor' }),
      ]).then(([paid, reversed]) => ({ ...paid, ...reversed })),
      scope === 'memberships' ? Promise.resolve(zeroSales) : Promise.all([
        this.sums(this.range('sales', 'saleDate', period),
          { salesMinor: 'totalMinor', taxMinor: 'taxMinor', salesDiscountMinor: 'discountMinor', costMinor: 'costMinor' }),
        this.sums(this.range('saleReturns', 'returnDate', period),
          { salesRefundsMinor: 'refundMinor', refundNetMinor: 'refundedNetMinor', recoveredCostMinor: 'recoveredCostMinor' }),
      ]).then(([sold, reversed]) => ({ ...sold, ...reversed })),
    ]);
    const membershipIncomeMinor = membership.paymentsMinor - membership.paymentRefundsMinor;
    const productCollectedMinor = sales.salesMinor - sales.salesRefundsMinor;
    const productNetRevenueMinor = sales.salesMinor - sales.taxMinor - sales.refundNetMinor;
    const netCostMinor = sales.costMinor - sales.recoveredCostMinor;
    return { ...membership, ...sales, membershipIncomeMinor,
      netRegistrationIncomeMinor: membership.registrationIncomeMinor - membership.registrationReversalMinor,
      productCollectedMinor, productNetRevenueMinor, netCostMinor,
      combinedCollectedMinor: membershipIncomeMinor + productCollectedMinor, grossProfitMinor: productNetRevenueMinor - netCostMinor };
  }

  async recent(collection: string, field: string, limit = 5, constraint?: Query) {
    const docs = (await (constraint ?? this.db.collection(collection)).orderBy(field, 'desc').limit(limit).get()).docs;
    return docs.map((doc) => ({ ...doc.data(), id: doc.id })) as ((Record<string, unknown>) & { id: string })[];
  }

  async bestSellers(period: Period) {
    const totals = new Map<string, { id: string; name: string; quantity: number; grossMinor: number }>();
    const rows = await this.range('sales', 'saleDate', period).select('items').limit(5001).get();
    const returns = await this.range('saleReturns', 'returnDate', period).select('items').limit(5001).get();
    if (rows.size > 5000 || returns.size > 5000) throw new BadRequestException('Narrow the date range for product rankings');
    for (const row of rows.docs) {
      for (const item of row.get('items') ?? []) {
        const current = totals.get(item.productId) ?? { id: item.productId, name: item.name, quantity: 0, grossMinor: 0 };
        current.quantity += item.quantity;
        current.grossMinor += item.totalMinor - item.taxMinor;
        totals.set(current.id, current);
      }
    }
    for (const row of returns.docs) {
      for (const item of row.get('items') ?? []) {
        const current = totals.get(item.productId);
        if (current) current.quantity -= item.quantity;
      }
    }
    return [...totals.values()].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name)).slice(0, 10);
  }
}
