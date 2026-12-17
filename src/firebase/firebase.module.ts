import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { App, cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

export const FIREBASE = Symbol('Firebase');

export function firebaseServices(app: App, firestoreImages = false) {
  return { firestoreImages, db: getFirestore(app), storage: getStorage(app) };
}

export type FirebaseServices = ReturnType<typeof firebaseServices>;

export function connectFirebase(env: (name: string) => string | undefined) {
  const projectId = env('FIREBASE_PROJECT_ID');
  const storageBucket = env('FIREBASE_STORAGE_BUCKET');
  const firestoreImages = env('IMAGE_STORAGE') === 'firestore';
  const emulatorHosts = [
    env('FIRESTORE_EMULATOR_HOST'),
    env('FIREBASE_STORAGE_EMULATOR_HOST'),
  ];
  if (!projectId || !storageBucket) {
    throw new Error('FIREBASE_PROJECT_ID and FIREBASE_STORAGE_BUCKET are required');
  }
  const emulated = emulatorHosts.some(Boolean);
  if (emulated) {
    if (env('NODE_ENV') === 'production' || !projectId.startsWith('demo-') || !emulatorHosts.every(Boolean)) {
      throw new Error('Local Firebase requires Firestore and Storage emulator hosts and a demo- project ID');
    }
    return firebaseServices(initializeApp({ projectId, storageBucket }), firestoreImages);
  }
  const clientEmail = env('FIREBASE_CLIENT_EMAIL');
  const privateKey = env('FIREBASE_PRIVATE_KEY');
  if (!clientEmail || !privateKey) throw new Error('Firebase service account configuration is required');
  return firebaseServices(initializeApp({
    projectId,
    storageBucket,
    credential: cert({ projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') }),
  }), firestoreImages);
}

@Global()
@Module({
  providers: [{
    provide: FIREBASE,
    inject: [ConfigService],
    useFactory: (config: ConfigService) => connectFirebase((name) => config.get<string>(name)),
  }],
  exports: [FIREBASE],
})
export class FirebaseModule {}
