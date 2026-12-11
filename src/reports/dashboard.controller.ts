import { BadRequestException, Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentStaff, Staff } from '../auth/auth';
import { addDuration } from '../common/local-date';
import { AnalyticsService } from './analytics.service';

@ApiTags('Dashboard')
@ApiBearerAuth()
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('summary')
  async summary(@CurrentStaff() actor: Staff) {
    const { db } = this.analytics;
    const today = this.analytics.today();
    const month = this.analytics.monthStart(today);
    const scope = this.scope(actor);
    let members: FirebaseFirestore.Query = db.collection('members').where('isDeleted', '==', false);
    if (actor.role === 'trainer') members = members.where('trainerId', '==', actor.uid);
    const memberships = db.collection('memberships').where('isCancelled', '==', false);
    const products = db.collection('products').where('isActive', '==', true);
    const expiry = memberships.where('endDate', '>', today).where('endDate', '<=', this.analytics.warningBoundary(today)).where('startDate', '<=', today);
    const memberStats = actor.role === 'cashier' ? Promise.resolve({}) : Promise.all([
      this.analytics.count(members),
      this.analytics.count(members.where('isActive', '==', true)),
      this.analytics.count(members.where('registrationDate', '>=', month)),
    ]).then(([totalMembers, activeMembers, newMembers]) => ({ totalMembers, activeMembers, inactiveMembers: totalMembers - activeMembers, newMembers }));
    const entryStats = !scope.memberFinance ? Promise.resolve({}) : Promise.all([
      this.analytics.count(expiry),
      this.analytics.count(memberships.where('endDate', '<=', today)),
      this.analytics.count(this.analytics.range('attendance', 'businessDate', { from: today, to: today })),
      this.analytics.sums(memberships, { billed: 'totalMinor', paid: 'paidMinor' }),
    ]).then(([expiringMemberships, expiredMemberships, todaysAttendance, balances]) => ({
      expiringMemberships, expiredMemberships, todaysAttendance, outstandingMinor: balances.billed - balances.paid,
    }));
    const productStats = !scope.products ? Promise.resolve({}) : Promise.all([
      this.analytics.count(products), this.analytics.count(products.where('isLowStock', '==', true)),
      this.analytics.count(products.where('quantity', '==', 0)),
    ]).then(([inventoryProducts, lowStockProducts, outOfStockProducts]) => ({ inventoryProducts, lowStockProducts, outOfStockProducts }));
    const financialStats = !scope.finance ? Promise.resolve({}) : Promise.all([
      this.analytics.finance({ from: today, to: today }, scope.finance),
      this.analytics.finance({ from: month, to: today }, scope.finance),
      this.analytics.finance({}, scope.finance),
    ]).then(([daily, monthly, all]) => ({
      ...(scope.memberFinance ? { todayMembershipIncomeMinor: daily.membershipIncomeMinor, monthMembershipIncomeMinor: monthly.membershipIncomeMinor } : {}),
      ...(scope.products ? { todayProductSalesMinor: daily.productCollectedMinor, monthProductSalesMinor: monthly.productCollectedMinor } : {}),
      totalCollectedMinor: all.combinedCollectedMinor,
    }));
    const values = await Promise.all([memberStats, entryStats, productStats, financialStats]);
    return { success: true, data: { day: today, ...Object.assign({}, ...values) } };
  }

  @Get('revenue')
  async revenue(@CurrentStaff() actor: Staff) {
    const { finance } = this.scope(actor);
    if (!finance) return { success: true, data: [] };
    const month = this.analytics.monthStart();
    const dates = Array.from({ length: 6 }, (_, index) => addDuration(month, index - 5, 'months'));
    const data = await Promise.all(dates.map(async (from) => {
      const to = addDuration(addDuration(from, 1, 'months'), -1, 'days');
      return { month: from.slice(0, 7), ...await this.analytics.finance({ from, to }, finance) };
    }));
    return { success: true, data };
  }

  @Get('member-growth')
  async growth(@CurrentStaff() actor: Staff) {
    if (actor.role === 'cashier') return { success: true, data: [] };
    let members: FirebaseFirestore.Query = this.analytics.db.collection('members');
    if (actor.role === 'trainer') members = members.where('trainerId', '==', actor.uid);
    const month = this.analytics.monthStart();
    const dates = Array.from({ length: 6 }, (_, index) => addDuration(month, index - 5, 'months'));
    const data = await Promise.all(dates.map(async (from) => ({
      month: from.slice(0, 7),
      count: await this.analytics.count(members.where('registrationDate', '>=', from)
        .where('registrationDate', '<', addDuration(from, 1, 'months'))),
    })));
    return { success: true, data };
  }

  @Get('attendance')
  async attendance(@CurrentStaff() actor: Staff) {
    if (!this.scope(actor).memberFinance) return { success: true, data: [] };
    const today = this.analytics.today();
    const days = Array.from({ length: 7 }, (_, index) => addDuration(today, index - 6, 'days'));
    return { success: true, data: await Promise.all(days.map(async (day) => ({
      day, count: await this.analytics.count(this.analytics.range('attendance', 'businessDate', { from: day, to: day })),
    }))) };
  }

  @Get('recent-activities')
  async recent(@CurrentStaff() actor: Staff) {
    const { memberFinance, products } = this.scope(actor);
    const { db } = this.analytics;
    const day = this.analytics.today();
    const upcoming = db.collection('memberships').where('isCancelled', '==', false)
      .where('endDate', '>', day).where('endDate', '<=', this.analytics.warningBoundary(day)).where('startDate', '<=', day);
    const [members, payments, attendance, sales, lowStock, memberships] = await Promise.all([
      memberFinance ? this.analytics.recent('members', 'createdAt') : [],
      memberFinance ? this.analytics.recent('payments', 'createdAt') : [],
      memberFinance ? this.analytics.recent('attendance', 'checkInAt', 5, this.analytics.range('attendance', 'businessDate', { from: day, to: day })) : [],
      products ? this.analytics.recent('sales', 'createdAt') : [],
      products ? this.analytics.recent('products', 'updatedAt', 5, db.collection('products').where('isActive', '==', true).where('isLowStock', '==', true)) : [],
      memberFinance ? upcoming.orderBy('endDate').orderBy('startDate').limit(5).get().then(({ docs }) => docs.map((doc) => ({ ...doc.data(), id: doc.id } as Record<string, unknown> & { id: string }))) : [],
    ]);
    return { success: true, data: {
      members: members.map(({ id, firstName, lastName, reference }) => ({ id, firstName, lastName, reference })),
      payments: payments.map(({ id, receiptNumber, memberName, amountMinor, currency }) => ({ id, receiptNumber, memberName, amountMinor, currency })),
      attendance: attendance.map(({ id, memberName, method, isOpen }) => ({ id, memberName, method, isOpen })),
      sales: sales.map(({ id, invoiceNumber, customerName, totalMinor, currency }) => ({ id, invoiceNumber, customerName, totalMinor, currency })),
      lowStock: lowStock.map(({ id, name, quantity }) => ({ id, name, quantity })),
      memberships: memberships.map(({ id, memberId, memberName, endDate }) => ({ id, memberId, memberName, endDate })),
    } };
  }

  @Get('best-sellers')
  async best(@CurrentStaff() actor: Staff) {
    if (!this.scope(actor).products) return { success: true, data: [] };
    return { success: true, data: await this.analytics.bestSellers({ from: this.analytics.monthStart(), to: this.analytics.today() }) };
  }

  @Get('distributions')
  async distributions(@CurrentStaff() actor: Staff) {
    if (!this.scope(actor).memberFinance) return { success: true, data: { age: [], plans: [] } };
    const { db } = this.analytics;
    const day = this.analytics.today();
    const members = db.collection('members').where('isDeleted', '==', false);
    const [categories, periods] = await Promise.all([
      db.collection('ageCategories').where('isActive', '==', true).limit(200).get(),
      db.collection('memberships').where('isCancelled', '==', false).where('startDate', '<=', day)
        .where('endDate', '>', day).select('planId', 'planName').limit(5001).get(),
    ]);
    if (periods.size > 5000) throw new BadRequestException('The membership distribution exceeds the dashboard limit');
    const planCounts = new Map<string, { name: string; count: number }>();
    for (const doc of periods.docs) {
      const current = planCounts.get(doc.get('planId')) ?? { name: doc.get('planName'), count: 0 };
      current.count++;
      planCounts.set(doc.get('planId'), current);
    }
    const age = await Promise.all(categories.docs.map(async (doc) => {
      let query = members.where('dateOfBirth', '<=', addDuration(day, -doc.get('minAge'), 'years'));
      const maxAge = doc.get('maxAge');
      if (maxAge != null) query = query.where('dateOfBirth', '>', addDuration(day, -(maxAge + 1), 'years'));
      return { name: doc.get('name') as string, color: doc.get('color') as string, count: await this.analytics.count(query) };
    }));
    return { success: true, data: { age, plans: [...planCounts.values()] } };
  }

  private scope(actor: Staff) {
    const memberFinance = actor.role === 'administrator' || actor.role === 'receptionist';
    const products = actor.role === 'administrator' || actor.role === 'cashier';
    const finance = memberFinance && products ? 'all' : memberFinance ? 'memberships' : products ? 'sales' : undefined;
    return { finance, memberFinance, products } as const;
  }
}
