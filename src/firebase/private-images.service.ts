import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { FieldValue, type DocumentReference, type DocumentSnapshot } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { Staff } from '../auth/auth';
import { FIREBASE, FirebaseServices } from './firebase.module';

export const privateImageLimit = 3 * 1024 * 1024;
export type ImageUpload = { buffer: Buffer };

@Injectable()
export class PrivateImages {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  private contentType(buffer: Buffer, allowWebp: boolean) {
    if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
    if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
    if (allowWebp && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    throw new BadRequestException(allowWebp ? 'Select a JPEG, PNG or WebP image' : 'Select a JPEG or PNG image');
  }

  async put(options: {
    file?: ImageUpload; scope: string; ref: DocumentReference; actor: Staff;
    authorize: (doc: DocumentSnapshot, transaction?: FirebaseFirestore.Transaction) => void | Promise<void>;
    entityType: string; allowWebp?: boolean;
  }) {
    const { file, scope, ref, actor, authorize, entityType, allowWebp = true } = options;
    if (!file?.buffer?.length || file.buffer.length > privateImageLimit) throw new BadRequestException('Select an image up to 3 MB');
    const contentType = this.contentType(file.buffer, allowWebp);
    const bucket = this.firebase.storage.bucket();
    await authorize(await ref.get());
    const path = `${scope}/${ref.id}/${randomUUID()}`;
    const object = bucket.file(path);
    await object.save(file.buffer, { resumable: false, contentType, metadata: { cacheControl: 'private, no-store' } });
    let previous: string | undefined;
    try {
      previous = await this.firebase.db.runTransaction(async (transaction) => {
        const current = await transaction.get(ref);
        await authorize(current, transaction);
        const stamp = FieldValue.serverTimestamp();
        transaction.set(ref, { imagePath: path, updatedAt: stamp, updatedBy: actor.uid }, { merge: true });
        transaction.create(this.firebase.db.collection('auditLogs').doc(), {
          userId: actor.uid, action: 'updateImage', entityType, entityId: ref.id, timestamp: stamp,
        });
        return current.get('imagePath') as string | undefined;
      });
    } catch (error) {
      if ((await ref.get()).get('imagePath') !== path) await object.delete({ ignoreNotFound: true });
      throw error;
    }
    if (previous?.startsWith(`${scope}/${ref.id}/`)) {
      await bucket.file(previous).delete({ ignoreNotFound: true }).catch(() => undefined);
    }
  }

  async serve(scope: string, doc: DocumentSnapshot, response: ServerResponse) {
    const path = doc.get('imagePath') as string | undefined;
    if (!path?.startsWith(`${scope}/${doc.id}/`)) throw new NotFoundException('Image not found');
    const object = this.firebase.storage.bucket().file(path);
    const [metadata] = await object.getMetadata();
    const type = metadata.contentType;
    if (!type || !['image/png', 'image/jpeg', 'image/webp'].includes(type)) throw new NotFoundException('Image unavailable');
    response.setHeader('Content-Type', type);
    response.setHeader('Cache-Control', 'private, no-store');
    await pipeline(object.createReadStream(), response).catch(() => response.destroy());
  }
}
