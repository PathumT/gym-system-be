import {
  BadRequestException, ConflictException, Controller, Get, Inject, NotFoundException,
  Param, Post, Res, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { FieldValue } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

const MAX_PHOTO_SIZE = 3 * 1024 * 1024;

function photoType(buffer: Buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new BadRequestException('Upload a JPEG, PNG, or WebP image');
}

@ApiTags('Member photos')
@ApiBearerAuth()
@Roles('administrator', 'receptionist')
@Controller('members/:id/photo')
export class MemberPhotoController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  private memberRef(id: string) {
    if (!/^[\w-]{1,128}$/.test(id)) throw new NotFoundException('Member not found');
    return this.firebase.db.collection('members').doc(id);
  }

  @Post()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['photo'], properties: { photo: { type: 'string', format: 'binary' } } } })
  @UseInterceptors(FileInterceptor('photo', { limits: { files: 1, fileSize: MAX_PHOTO_SIZE, fields: 0 } }))
  async upload(@Param('id') id: string, @UploadedFile() file: { buffer: Buffer } | undefined, @CurrentStaff() staff: Staff) {
    if (!file?.buffer?.length) throw new BadRequestException('Select an image to upload');
    const type = photoType(file.buffer);
    const ref = this.memberRef(id);
    const member = await ref.get();
    if (!member.exists) throw new NotFoundException('Member not found');
    if (member.get('isDeleted')) throw new ConflictException('Restore this member before changing their photo');
    const { db, storage } = this.firebase;
    const bucket = storage.bucket();
    const path = `member-photos/${id}/${randomUUID()}`;
    const object = bucket.file(path);
    await object.save(file.buffer, { resumable: false, contentType: type, metadata: { cacheControl: 'private, no-store' } });
    const previous = await db.runTransaction(async (transaction) => {
      const current = await transaction.get(ref);
      if (!current.exists || current.get('isDeleted')) throw new ConflictException('Member is unavailable');
      const stamp = FieldValue.serverTimestamp();
      transaction.update(ref, { photoPath: path, updatedAt: stamp, updatedBy: staff.uid });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: staff.uid, action: 'updatePhoto', entityType: 'member', entityId: id, timestamp: stamp,
      });
      return current.get('photoPath') as string | undefined;
    }).catch(async (error: unknown) => {
      const current = await ref.get();
      if (current.get('photoPath') !== path) await object.delete({ ignoreNotFound: true });
      throw error;
    });
    if (previous?.startsWith(`member-photos/${id}/`)) {
      await bucket.file(previous).delete({ ignoreNotFound: true }).catch(() => undefined);
    }
    return { success: true, data: { hasPhoto: true } };
  }

  @Get()
  async download(@Param('id') id: string, @Res() response: ServerResponse) {
    const member = await this.memberRef(id).get();
    const path = member.get('photoPath') as string | undefined;
    if (!path?.startsWith(`member-photos/${id}/`)) throw new NotFoundException('Member photo not found');
    const object = this.firebase.storage.bucket().file(path);
    const [metadata] = await object.getMetadata();
    const type = metadata.contentType;
    if (!type || !['image/png', 'image/jpeg', 'image/webp'].includes(type)) throw new NotFoundException('Member photo unavailable');
    response.setHeader('Content-Type', type);
    response.setHeader('Cache-Control', 'private, no-store');
    await pipeline(object.createReadStream(), response).catch(() => response.destroy());
  }
}
