import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import { FieldValue } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { NotificationsService } from './notifications.service';

class NotificationPreferences {
  @IsBoolean() membership!: boolean;
  @IsBoolean() inventory!: boolean;
  @IsBoolean() assignments!: boolean;
}

@ApiTags('Notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly service: NotificationsService) {}
  private get collection() { return this.firebase.db.collection('notifications'); }
  private user(uid: string) { return this.firebase.db.collection('users').doc(uid); }

  @Get()
  async list(@CurrentStaff() actor: Staff, @Query('state') state = 'all', @Query('cursor') cursor?: string) {
    if (!['all', 'unread', 'read'].includes(state) || (cursor !== undefined && (typeof cursor !== 'string' || !/^[a-f0-9]{64}$/.test(cursor)))) {
      throw new BadRequestException('Invalid notification filter');
    }
    const owned = this.collection.where('recipientUid', '==', actor.uid);
    let query = (state === 'all' ? owned : owned.where('isRead', '==', state === 'read')).orderBy('createdAt', 'desc');
    if (cursor) {
      const anchor = await this.collection.doc(cursor).get();
      if (anchor.get('recipientUid') !== actor.uid) throw new BadRequestException('Invalid notification cursor');
      query = query.startAfter(anchor);
    }
    const limit = 20;
    const [{ docs }, unread] = await Promise.all([query.limit(limit + 1).get(), owned.where('isRead', '==', false).count().get()]);
    const rows = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return { success: true, data: rows.map((row) => ({ ...row.data(), id: row.id, createdAt: row.get('createdAt').toDate().toISOString() })),
      unreadCount: unread.data().count, pagination: { limit, hasMore, nextCursor: hasMore ? rows.at(-1)?.id : null } };
  }

  @Get('preferences')
  async preferences(@CurrentStaff() actor: Staff) {
    const values = (await this.user(actor.uid).get()).get('notificationPreferences');
    return { success: true, data: { membership: true, inventory: true, assignments: true, ...values } };
  }

  @Patch('preferences')
  async editPreferences(@Body() input: NotificationPreferences, @CurrentStaff() actor: Staff) {
    await this.user(actor.uid).update({
      notificationPreferences: { membership: input.membership, inventory: input.inventory, assignments: input.assignments },
    });
    return this.preferences(actor);
  }

  @Patch(':id/read')
  async read(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new NotFoundException('Notification not found');
    const ref = this.collection.doc(id);
    await this.firebase.db.runTransaction(async (transaction) => {
      const item = await transaction.get(ref);
      if (item.get('recipientUid') !== actor.uid) throw new NotFoundException('Notification not found');
      if (!item.get('isRead')) transaction.update(ref, { isRead: true, readAt: FieldValue.serverTimestamp() });
    });
    return { success: true, data: { id, isRead: true } };
  }

  @Post('read-all')
  async readAll(@CurrentStaff() actor: Staff) {
    return { success: true, data: { updated: await this.service.markAll(actor.uid) } };
  }

  @Post('generate')
  @Roles('administrator')
  async generate() { return { success: true, data: { created: await this.service.generate() } }; }
}
