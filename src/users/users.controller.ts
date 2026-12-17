import {
  Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';
import { createHash } from 'node:crypto';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { CurrentStaff, Role, roles, Staff } from '../workspace';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

class CreateStaff {
  @ApiProperty()
  @IsEmail()
  email!: string;

  @ApiProperty()
  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  displayName!: string;

  @ApiProperty({ enum: roles })
  @IsIn(roles)
  role!: Role;
}

class UpdateStaff {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  displayName?: string;

  @ApiPropertyOptional({ enum: roles })
  @IsOptional()
  @IsIn(roles)
  role?: Role;
}

class StaffStatus {
  @ApiProperty()
  @IsBoolean()
  isActive!: boolean;
}

@ApiTags('Staff administration')
@Controller('users')
export class UsersController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  @Get()
  async list(@Query('cursor') cursor?: string) {
    const limit = 20;
    const users = this.firebase.db.collection('users');
    const ordered = users.orderBy(FieldPath.documentId());
    const query = cursor ? ordered.startAfter(cursor) : ordered;
    const { docs } = await query.limit(limit + 1).get();
    const page = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return {
      success: true,
      data: page.map((doc) => ({ ...doc.data(), id: doc.id })),
      pagination: { limit, hasMore, nextCursor: hasMore ? page.at(-1)?.id : null },
    };
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    const doc = await this.firebase.db.collection('users').doc(id).get();
    if (!doc.exists) throw new NotFoundException('Staff account not found');
    return { success: true, data: { ...doc.data(), id } };
  }

  @Post()
  async create(@Body() body: CreateStaff, @CurrentStaff() actor: Staff) {
    const email = body.email.trim().toLowerCase();
    const displayName = body.displayName.trim();
    const { db } = this.firebase;
    const uid = 'staff-' + createHash('sha256').update(email).digest('hex');
    const users = db.collection('users');
    await db.runTransaction(async (transaction) => {
      const existing = await transaction.get(users.where('email', '==', email).limit(1));
      if (!existing.empty) throw new ConflictException('A staff record already uses this email');
      const timestamp = FieldValue.serverTimestamp();
      transaction.create(users.doc(uid), {
        email, displayName, role: body.role, isActive: true,
        createdAt: timestamp, updatedAt: timestamp, createdBy: actor.uid, updatedBy: actor.uid,
      });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: 'create', entityType: 'user', entityId: uid,
        timestamp, changes: { role: body.role },
      });
    });
    return this.get(uid);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: UpdateStaff, @CurrentStaff() actor: Staff) {
    const changes: { displayName?: string; role?: Role } = {};
    if (typeof body.displayName === 'string') changes.displayName = body.displayName.trim();
    if (body.role) changes.role = body.role;
    return this.change(id, actor, changes);
  }

  @Patch(':id/status')
  status(@Param('id') id: string, @Body() body: StaffStatus, @CurrentStaff() actor: Staff) {
    return this.change(id, actor, { isActive: body.isActive });
  }

  private async change(id: string, actor: Staff, changes: { displayName?: string; role?: Role; isActive?: boolean }) {
    const { db } = this.firebase;
    const ref = db.collection('users').doc(id);
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new NotFoundException('Staff account not found');
      transaction.update(ref, {
        ...changes, approvalState: FieldValue.delete(), updatedBy: actor.uid, updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: 'update', entityType: 'user', entityId: id,
        timestamp: FieldValue.serverTimestamp(),
        changes: { fields: Object.keys(changes), ...(changes.role ? { role: changes.role } : {}) },
      });
    });
    return this.get(id);
  }
}
