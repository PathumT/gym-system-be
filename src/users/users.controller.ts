import {
  Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { CurrentStaff, Role, Roles, roles, Staff } from '../auth/auth';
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
@ApiBearerAuth()
@Roles('administrator')
@Controller('users')
export class UsersController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  @Get()
  async list(@Query('cursor') cursor?: string) {
    const limit = 20;
    const ordered = this.firebase.db.collection('users').orderBy(FieldPath.documentId());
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
    const { auth, db } = this.firebase;
    let uid: string;
    try {
      ({ uid } = await auth.createUser({ email, displayName }));
    } catch (error) {
      if ((error as { code?: string }).code === 'auth/email-already-exists') {
        throw new ConflictException('A Firebase account already exists for this email');
      }
      throw error;
    }
    try {
      const batch = db.batch();
      batch.create(db.collection('users').doc(uid), {
        email, displayName, role: body.role, isActive: true,
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        createdBy: actor.uid, updatedBy: actor.uid,
      });
      batch.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: 'create', entityType: 'user', entityId: uid,
        timestamp: FieldValue.serverTimestamp(), changes: { role: body.role },
      });
      await batch.commit();
    } catch (error) {
      const persisted = await db.collection('users').doc(uid).get();
      if (!persisted.exists) {
        await auth.deleteUser(uid);
        throw error;
      }
    }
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
      if (id === actor.uid && (changes.isActive === false || (changes.role && changes.role !== 'administrator'))) {
        throw new ConflictException('You cannot remove your own administrator access');
      }
      if (Object.keys(changes).length === 0) return;
      if (snapshot.get('role') === 'administrator' && snapshot.get('isActive') === true &&
          (changes.isActive === false || (changes.role && changes.role !== 'administrator'))) {
        const admins = await transaction.get(db.collection('users')
          .where('role', '==', 'administrator').where('isActive', '==', true).limit(2));
        if (admins.size < 2) throw new ConflictException('At least one active administrator is required');
      }
      transaction.update(ref, {
        ...changes, updatedBy: actor.uid, updatedAt: FieldValue.serverTimestamp(),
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
