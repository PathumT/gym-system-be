import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { FieldValue, type DocumentReference, type DocumentSnapshot } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Staff } from '../workspace';
import { FIREBASE, FirebaseServices } from './firebase.module';

export const privateImageLimit = 3 * 1024 * 1024;
export type ImageUpload = { buffer: Buffer };

// Keep image bytes out of normal record reads and below Firestore's 1 MiB document limit.
const chunkSize = 768 * 1024;

function chunks(firebase: FirebaseServices, path: string) {
  const match = /^[\w-]+\/[\w-]+\/fs-[a-f0-9-]{36}-([1-4])$/.exec(path);
  return match ? Array.from({ length: Number(match[1]) }, (_, i) => firebase.db.doc(path + '/' + i)) : [];
}

export async function readImage(firebase: FirebaseServices, path: string) {
  const refs = chunks(firebase, path);
  if (!refs.length) return (await firebase.storage.bucket().file(path).download())[0];
  const docs = await firebase.db.getAll(...refs);
  const parts = docs.map((doc) => doc.get('bytes'));
  if (!parts.every(Buffer.isBuffer)) throw new NotFoundException('Image unavailable');
  return Buffer.concat(parts);
}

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
    await authorize(await ref.get());
    const field = scope === 'member-photos' ? 'photoPath' : 'imagePath';
    const prefix = scope + '/' + ref.id + '/';
    const id = randomUUID();
    const path = prefix + (this.firebase.firestoreImages ? 'fs-' + id + '-' + Math.ceil(file.buffer.length / chunkSize) : id);
    const parts = chunks(this.firebase, path);
    const object = parts.length ? undefined : this.firebase.storage.bucket().file(path);
    await object?.save(file.buffer, { resumable: false, contentType, metadata: { cacheControl: 'private, no-store' } });
    let previous: string | undefined;
    try {
      previous = await this.firebase.db.runTransaction(async (transaction) => {
        const current = await transaction.get(ref);
        await authorize(current, transaction);
        const stamp = FieldValue.serverTimestamp();
        const old = current.get(field) as string | undefined;
        if (old?.startsWith(prefix)) {
          for (const part of chunks(this.firebase, old)) transaction.delete(part);
        }
        parts.forEach((part, i) => {
          transaction.create(part, { bytes: file.buffer.subarray(i * chunkSize, (i + 1) * chunkSize) });
        });
        transaction.set(ref, { [field]: path, updatedAt: stamp, updatedBy: actor.uid }, { merge: true });
        transaction.create(this.firebase.db.collection('auditLogs').doc(), {
          userId: actor.uid, action: field === 'photoPath' ? 'updatePhoto' : 'updateImage', entityType, entityId: ref.id, timestamp: stamp,
        });
        return old;
      });
    } catch (error) {
      if (object && (await ref.get()).get(field) !== path) await object.delete({ ignoreNotFound: true });
      throw error;
    }
    if (previous?.startsWith(prefix) && !chunks(this.firebase, previous).length) {
      await this.firebase.storage.bucket().file(previous).delete({ ignoreNotFound: true }).catch(() => undefined);
    }
  }

  async serve(scope: string, doc: DocumentSnapshot, response: ServerResponse) {
    const path = doc.get(scope === 'member-photos' ? 'photoPath' : 'imagePath') as string | undefined;
    if (!path?.startsWith(`${scope}/${doc.id}/`)) throw new NotFoundException('Image not found');
    const bytes = await readImage(this.firebase, path);
    response.setHeader('Content-Type', this.contentType(bytes, scope !== 'gym-logo'));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'private, no-store');
    response.end(bytes);
  }
}
