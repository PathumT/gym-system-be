import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { FieldPath, FieldValue, type DocumentData, type Query } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import { addDuration, gymDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { GymSettingsService } from '../settings/gym-settings.service';

type Audience = 'membership' | 'inventory' | 'assignments';
type Alert = {
  type: string; title: string; message: string; entityId: string; link: string;
  priority: 'normal' | 'high'; audience: Audience; dedupe: string;
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private running?: Promise<number>;

  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly settings: GymSettingsService) {}
  private get db() { return this.firebase.db; }

  @Cron('0 */15 * * * *')
  async scheduledNotifications() {
    try { await this.generate(); } catch (error) {
      this.logger.error(error instanceof Error ? error.name : 'Notification generation failed');
    }
  }

  generate() {
    if (!this.running) this.running = this.scan().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async scan() {
    const settings = await this.settings.load();
    if (settings.notificationsEnabled === false) return 0;
    const today = gymDate(String(settings.timeZone));
    const warning = addDuration(today, Number(settings.expiryWarningDays), 'days');
    const memberships = this.db.collection('memberships').where('isCancelled', '==', false);
    const products = this.db.collection('products').where('isActive', '==', true);
    const batches = this.db.collection('productBatches').where('hasStock', '==', true);
    const alerts: { query: Query; alert: (id: string, value: DocumentData) => Alert }[] = [
      { query: memberships.where('endDate', '>', today).where('endDate', '<=', warning), alert: (id, row) =>
        this.alert('membershipExpiring', 'Membership expiring', `${row.memberName} expires on ${row.endDate}.`, id, `/members/${row.memberId}`, 'membership') },
      { query: memberships.where('endDate', '>=', addDuration(today, -7, 'days')).where('endDate', '<=', today), alert: (id, row) =>
        this.alert('membershipExpired', 'Membership expired', `${row.memberName} expired on ${row.endDate}.`, id, `/members/${row.memberId}`, 'membership', 'high') },
      { query: memberships.where('hasOutstanding', '==', true).where('startDate', '<=', today), alert: (id, row) =>
        this.alert('balanceOutstanding', 'Outstanding membership balance', `${row.memberName} has an outstanding balance for ${row.planName}.`, id, `/members/${row.memberId}`, 'membership') },
      { query: products.where('isLowStock', '==', true).where('quantity', '>', 0), alert: (id, row) =>
        this.alert('lowStock', 'Low stock', `${row.name} has ${row.quantity} in stock.`, id, `/inventory/stock?product=${id}`, 'inventory', 'normal', today) },
      { query: products.where('quantity', '==', 0), alert: (id, row) =>
        this.alert('outOfStock', 'Out of stock', `${row.name} is out of stock.`, id, `/inventory/stock?product=${id}`, 'inventory', 'high', today) },
      { query: batches.where('expirySort', '>', today).where('expirySort', '<=', addDuration(today, 30, 'days')), alert: (id, row) =>
        this.alert('productExpiring', 'Product batch expiring', `${row.productName} batch ${row.batchNumber} expires on ${row.expiryDate}.`, id, `/inventory/stock?product=${row.productId}`, 'inventory') },
      { query: batches.where('expirySort', '<=', today), alert: (id, row) =>
        this.alert('productExpired', 'Product batch expired', `${row.productName} batch ${row.batchNumber} has expired.`, id, `/inventory/stock?product=${row.productId}`, 'inventory', 'high') },
    ];
    const recipients = await this.db.collection('users').where('isActive', '==', true).get();
    const users = recipients.docs.map((doc) => ({ uid: doc.id, role: doc.get('role'), preferences: doc.get('notificationPreferences') ?? {} }));
    let writes = 0;
    for (const source of alerts) {
      for await (const page of this.pages(source.query)) {
        const work = page.flatMap((doc) => {
          const notice = source.alert(doc.id, doc.data());
          const roles = notice.audience === 'membership' ? ['administrator', 'receptionist'] : ['administrator', 'cashier'];
          return users.filter(({ role, preferences }) => roles.includes(role) && preferences[notice.audience] !== false)
            .map(({ uid, role }) => this.deliver(notice, uid, role));
        });
        for (const inserted of await Promise.all(work)) if (inserted) writes++;
      }
    }
    const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const lookup = new Map(users.map((user) => [user.uid, user]));
    for (const kind of ['workout', 'meal'] as const) {
      const collection = kind === 'workout' ? 'workoutAssignments' : 'mealPlanAssignments';
      const records = this.db.collection(collection).where('createdAt', '>=', since).where('isEnded', '==', false);
      for await (const page of this.pages(records)) {
        const refs = [...new Set(page.map((doc) => doc.get('memberId') as string))].map((id) => this.db.collection('members').doc(id));
        const members = await this.db.getAll(...refs);
        const byId = new Map(members.map((doc) => [doc.id, doc.data()]));
        const work = page.flatMap((doc) => {
          const row = doc.data();
          const member = byId.get(row.memberId);
          if (!member || member.isDeleted) return [];
          const assignedUser = lookup.get(member.trainerId);
          const assigned = assignedUser?.role === 'trainer' ? assignedUser : undefined;
          const creatingUser = lookup.get(row.createdBy);
          const creator = creatingUser?.role === 'administrator' ? creatingUser : undefined;
          const recipients = new Map([creator, assigned].flatMap((user) => user ? [[user.uid, user] as const] : []));
          const name = kind === 'workout' ? row.scheduleName : row.planName;
          const entityName = kind === 'workout' ? 'Workout' : 'Meal plan';
          const notice = this.alert(`${kind}Assigned`, `${entityName} assigned`, `${name} was assigned to ${row.memberName}.`, doc.id,
            `/members/${row.memberId}`, 'assignments');
          return [...recipients.values()].filter(({ preferences }) => preferences.assignments !== false)
            .map(({ uid, role }) => this.deliver(notice, uid, role));
        });
        for (const inserted of await Promise.all(work)) if (inserted) writes++;
      }
    }
    return writes;
  }

  private async *pages(source: Query) {
    let query = source;
    for (;;) {
      const { docs } = await query.limit(100).get();
      if (docs.length) yield docs;
      const last = docs.at(-1);
      if (!last || docs.length < 100) return;
      query = source.startAfter(last);
    }
  }

  private alert(type: string, title: string, message: string, entityId: string, link: string, audience: Audience, priority: Alert['priority'] = 'normal', cycle = ''): Alert {
    return { type, title, message, entityId, link, audience, priority, dedupe: `${type}:${entityId}:${cycle}` };
  }

  private async deliver({ dedupe, ...notice }: Alert, uid: string, role: string) {
    const id = createHash('sha256').update(`${uid}:${dedupe}`).digest('hex');
    try {
      await this.db.collection('notifications').doc(id).create({
        ...notice, recipientUid: uid, recipientRole: role, isRead: false, createdAt: FieldValue.serverTimestamp(),
      });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 6) return false;
      throw error;
    }
  }

  async markAll(uid: string) {
    const query = this.db.collection('notifications').where('recipientUid', '==', uid).where('isRead', '==', false)
      .orderBy(FieldPath.documentId());
    let updated = 0;
    for await (const docs of this.pages(query)) {
      const batch = this.db.batch();
      for (const doc of docs) batch.update(doc.ref, { isRead: true, readAt: FieldValue.serverTimestamp() });
      await batch.commit();
      updated += docs.length;
    }
    return updated;
  }
}
