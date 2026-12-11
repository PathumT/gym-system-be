import { BadRequestException, Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FieldPath } from 'firebase-admin/firestore';
import { Roles } from '../auth/auth';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

@ApiTags('Audit logs')
@ApiBearerAuth()
@Roles('administrator')
@Controller()
export class AuditController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  @Get('audit-logs')
  all(@Query('cursor') cursor?: string, @Query('entityType') entityType?: string) { return this.page(cursor, entityType); }

  @Get('members/:id/activity')
  member(@Param('id') id: string, @Query('cursor') cursor?: string) { return this.page(cursor, 'member', id); }

  private async page(cursor?: string, entityType?: string, entityId?: string) {
    if ([cursor, entityType, entityId].some((value) => value !== undefined && (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)))) {
      throw new BadRequestException('Invalid audit query');
    }
    const collection = this.firebase.db.collection('auditLogs');
    let query: FirebaseFirestore.Query = collection;
    if (entityType) query = query.where('entityType', '==', entityType);
    if (entityId) query = query.where('entityId', '==', entityId);
    query = query.orderBy('timestamp', 'desc').orderBy(FieldPath.documentId(), 'desc');
    if (cursor) {
      const anchor = await collection.doc(cursor).get();
      if (!anchor.exists || (entityId && anchor.get('entityId') !== entityId)) throw new BadRequestException('Invalid audit cursor');
      query = query.startAfter(anchor);
    }
    const limit = 25;
    const { docs } = await query.limit(limit + 1).get();
    const page = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return { success: true, data: page.map((doc) => ({ ...doc.data(), id: doc.id, timestamp: doc.get('timestamp').toDate().toISOString() })),
      pagination: { limit, hasMore, nextCursor: hasMore ? page.at(-1)?.id : null } };
  }
}
