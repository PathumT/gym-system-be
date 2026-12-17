import {
  BadRequestException, ConflictException, Controller, Get, Inject, NotFoundException,
  Param, Post, Res, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { PrivateImages, privateImageLimit } from '../firebase/private-images.service';
import type { ServerResponse } from 'node:http';
import { CurrentStaff, Staff } from '../workspace';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

@ApiTags('Member photos')
@Controller('members/:id/photo')
export class MemberPhotoController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly images: PrivateImages) {}

  private memberRef(id: string) {
    if (!/^[\w-]{1,128}$/.test(id)) throw new NotFoundException('Member not found');
    return this.firebase.db.collection('members').doc(id);
  }

  @Post()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['photo'], properties: { photo: { type: 'string', format: 'binary' } } } })
  @UseInterceptors(FileInterceptor('photo', { limits: { files: 1, fileSize: privateImageLimit, fields: 0 } }))
  async upload(@Param('id') id: string, @UploadedFile() file: { buffer: Buffer } | undefined, @CurrentStaff() staff: Staff) {
    if (!file?.buffer?.length) throw new BadRequestException('Select an image to upload');
    await this.images.put({
      file, actor: staff, ref: this.memberRef(id), scope: 'member-photos', entityType: 'member',
      authorize: (doc) => {
        if (!doc.exists) throw new NotFoundException('Member not found');
        if (doc.get('isDeleted')) throw new ConflictException('Restore this member before changing their photo');
      },
    });
    return { success: true, data: { hasPhoto: true } };
  }

  @Get()
  async download(@Param('id') id: string, @Res() response: ServerResponse) {
    await this.images.serve('member-photos', await this.memberRef(id).get(), response);
  }
}
