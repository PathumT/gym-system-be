import { BadRequestException, Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, Length } from 'class-validator';
import { FieldValue } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

class HealthDto {
  @IsBoolean()
  consent!: boolean;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  restrictions?: string;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  injuries?: string;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  allergies?: string;
}

@ApiTags('Member health information')
@ApiBearerAuth()
@Roles('administrator')
@Controller('members/:id/health')
export class MemberHealthController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  private member(id: string) {
    if (!/^[\w-]{1,128}$/.test(id)) throw new NotFoundException('Member not found');
    return this.firebase.db.collection('members').doc(id);
  }

  @Get()
  async read(@Param('id') id: string) {
    const ref = this.member(id);
    const [member, information] = await Promise.all([ref.get(), ref.collection('private').doc('health').get()]);
    if (!member.exists) throw new NotFoundException('Member not found');
    return { success: true, data: information.data() ?? { consent: false } };
  }

  @Patch()
  async write(@Param('id') id: string, @Body() body: HealthDto, @CurrentStaff() actor: Staff) {
    const form = {
      restrictions: body.restrictions?.trim() || '',
      injuries: body.injuries?.trim() || '',
      allergies: body.allergies?.trim() || '',
    };
    if (!body.consent && Object.values(form).some(Boolean)) {
      throw new BadRequestException('Member consent is required to record health information');
    }
    const { db } = this.firebase;
    const ref = this.member(id);
    const health = ref.collection('private').doc('health');
    await db.runTransaction(async (transaction) => {
      const [member, previous] = await transaction.getAll(ref, health);
      if (!member.exists) throw new NotFoundException('Member not found');
      if (member.get('isDeleted')) throw new ConflictException('Restore this member before editing health information');
      const stamp = FieldValue.serverTimestamp();
      if (body.consent) {
        transaction.set(health, {
          consent: true, ...form,
          consentRecordedAt: previous.get('consentRecordedAt') ?? stamp,
          consentRecordedBy: previous.get('consentRecordedBy') ?? actor.uid,
          updatedAt: stamp, updatedBy: actor.uid,
        });
      } else if (previous.exists) {
        transaction.delete(health);
      }
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: body.consent ? 'updateHealth' : 'revokeHealthConsent',
        entityType: 'member', entityId: id, timestamp: stamp,
      });
    });
    return this.read(id);
  }
}
