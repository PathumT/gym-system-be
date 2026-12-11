import { ConflictException, Controller, Get, Inject, NotFoundException, Param, Post, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import type { ServerResponse } from 'node:http';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { GymSettingsService } from '../settings/gym-settings.service';
import { FIREBASE, FirebaseServices } from './firebase.module';
import { ImageUpload, PrivateImages, privateImageLimit } from './private-images.service';

const image = () => UseInterceptors(FileInterceptor('image', { limits: { files: 1, fileSize: privateImageLimit, fields: 0 } }));

@ApiTags('Private media')
@ApiBearerAuth()
@Controller()
export class MediaController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly images: PrivateImages, private readonly settings: GymSettingsService) {}
  private get db() { return this.firebase.db; }
  private ref(collection: string, id: string) {
    if (!/^[\w-]{1,128}$/.test(id)) throw new NotFoundException('Record not found');
    return this.db.collection(collection).doc(id);
  }

  @Get('products/:id/image')
  @Roles('administrator', 'cashier')
  async getProduct(@Param('id') id: string, @Res() response: ServerResponse) {
    await this.images.serve('product-images', await this.ref('products', id).get(), response);
  }

  @Post('products/:id/image')
  @Roles('administrator', 'cashier')
  @ApiConsumes('multipart/form-data')
  @image()
  async putProduct(@Param('id') id: string, @UploadedFile() file: ImageUpload | undefined, @CurrentStaff() actor: Staff) {
    await this.images.put({
      file, actor, scope: 'product-images', ref: this.ref('products', id), entityType: 'product',
      authorize: (doc) => {
        if (!doc.exists) throw new NotFoundException('Product not found');
        if (!doc.get('isActive')) throw new ConflictException('Restore the product before changing its image');
      },
    });
    return { success: true, data: { hasImage: true } };
  }

  @Get('settings/logo')
  async getLogo(@Res() response: ServerResponse) {
    await this.images.serve('gym-logo', await this.db.doc('settings/gym').get(), response);
  }

  @Post('settings/logo')
  @Roles('administrator')
  @ApiConsumes('multipart/form-data')
  @image()
  async putLogo(@UploadedFile() file: ImageUpload | undefined, @CurrentStaff() actor: Staff) {
    await this.images.put({
      file, actor, scope: 'gym-logo', ref: this.db.doc('settings/gym'), entityType: 'settings', allowWebp: false,
      authorize: () => undefined,
    });
    this.settings.invalidate();
    return { success: true, data: { hasLogo: true } };
  }

  @Get('members/:memberId/progress/:id/photo')
  @Roles('administrator', 'trainer')
  async getProgress(@Param('memberId') memberId: string, @Param('id') id: string, @CurrentStaff() actor: Staff, @Res() response: ServerResponse) {
    const doc = await this.ref('fitnessProgress', id).get();
    await this.progressAccess(memberId, doc, actor);
    await this.images.serve('progress-photos', doc, response);
  }

  @Post('members/:memberId/progress/:id/photo')
  @Roles('administrator', 'trainer')
  @ApiConsumes('multipart/form-data')
  @image()
  async putProgress(@Param('memberId') memberId: string, @Param('id') id: string, @UploadedFile() file: ImageUpload | undefined, @CurrentStaff() actor: Staff) {
    await this.images.put({
      file, actor, scope: 'progress-photos', ref: this.ref('fitnessProgress', id), entityType: 'fitnessProgress',
      authorize: (doc, transaction) => this.progressAccess(memberId, doc, actor, transaction, true),
    });
    return { success: true, data: { hasImage: true } };
  }

  private async progressAccess(
    memberId: string, doc: FirebaseFirestore.DocumentSnapshot, actor: Staff, transaction?: FirebaseFirestore.Transaction, write = false,
  ) {
    if (doc.get('memberId') !== memberId || doc.get('photoConsent') !== true) throw new NotFoundException('Consented progress record not found');
    const ref = this.ref('members', memberId);
    const member = await (transaction ? transaction.get(ref) : ref.get());
    if (!member.exists || (actor.role === 'trainer' && (member.get('trainerId') !== actor.uid || member.get('isDeleted')))) {
      throw new NotFoundException('Member not found');
    }
    if (write && member.get('isDeleted')) throw new ConflictException('Restore the member before changing progress photos');
  }
}
