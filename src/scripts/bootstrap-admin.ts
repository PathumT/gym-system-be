import 'reflect-metadata';
import { FieldValue } from 'firebase-admin/firestore';
import { connectFirebase } from '../firebase/firebase.module';

async function bootstrap() {
  const email = process.env.FITCORE_ADMIN_EMAIL?.trim().toLowerCase();
  if (!email) throw new Error('FITCORE_ADMIN_EMAIL must identify an existing Firebase Auth account');
  const firebase = connectFirebase((key) => process.env[key]);
  const account = await firebase.auth.getUserByEmail(email);
  if (account.disabled || (!process.env.FIREBASE_AUTH_EMULATOR_HOST && !account.emailVerified)) {
    throw new Error('The Firebase account must be active and verified');
  }
  const marker = firebase.db.doc('settings/administratorBootstrap');
  const staff = firebase.db.collection('users').doc(account.uid);
  await firebase.db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(marker);
    if (snapshot.exists) {
      if (snapshot.get('uid') === account.uid) return;
      throw new Error('The initial administrator was already configured');
    }
    transaction.create(staff, {
      email,
      displayName: account.displayName || email,
      isActive: true,
      role: 'administrator',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(marker, { uid: account.uid, createdAt: FieldValue.serverTimestamp() });
  });
  console.log('FitCore administrator bootstrap completed');
}

void bootstrap().catch((error: unknown) => {
  console.error('Administrator bootstrap failed.', error instanceof Error ? error.message : '');
  process.exitCode = 1;
});
