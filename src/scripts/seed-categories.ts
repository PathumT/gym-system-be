import 'reflect-metadata';
import { FieldValue } from 'firebase-admin/firestore';
import { connectFirebase } from '../firebase/firebase.module';

const ageRanges = [
  ['Junior', 0, 12], ['Teenager', 13, 17], ['Young Adult', 18, 25],
  ['Adult', 26, 40], ['Middle Age', 41, 59], ['Senior', 60, null],
] as const;
const durations = [
  ['Daily', 1, 'days'], ['Weekly', 1, 'weeks'], ['Monthly', 1, 'months'],
  ['2 Months', 2, 'months'], ['3 Months', 3, 'months'], ['6 Months', 6, 'months'],
  ['Annually', 1, 'years'], ['Custom Duration', 1, 'days'],
] as const;

async function seed() {
  if (process.env.NODE_ENV === 'production' || !process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error('Category seed requires the local Firebase emulators');
  }
  const { db } = connectFirebase((name) => process.env[name]);
  const age = db.collection('ageCategories');
  const payment = db.collection('paymentCategories');
  const marker = db.doc('settings/seedCategories');
  const locks = [db.doc('counters/ageCategories'), db.doc('counters/paymentCategories')];
  await db.runTransaction(async (transaction) => {
    const seeded = await transaction.get(marker);
    if (seeded.exists) return;
    await transaction.getAll(...locks);
    const existingAge = await transaction.get(age.limit(1));
    const existingPayment = await transaction.get(payment.limit(1));
    if (!existingAge.empty || !existingPayment.empty) throw new Error('Seed requires empty category collections');
    const stamp = FieldValue.serverTimestamp();
    const metadata = { isActive: true, demonstration: true, createdAt: stamp, updatedAt: stamp };
    for (const [name, minAge, maxAge] of ageRanges) {
      transaction.create(age.doc(name.toLowerCase().replaceAll(' ', '-')), {
        name, minAge, maxAge, color: '#a3e635', ...metadata,
      });
    }
    for (const [name, durationValue, durationUnit] of durations) {
      transaction.create(payment.doc(name.toLowerCase().replaceAll(' ', '-')), {
        name, durationValue, durationUnit, ...metadata,
      });
    }
    for (const lock of locks) transaction.set(lock, { updatedAt: stamp });
    transaction.create(marker, { createdAt: stamp });
  });
  console.log('FitCore demonstration categories are ready');
}

void seed().catch((error: unknown) => {
  console.error('Category seed failed.', error instanceof Error ? error.message : '');
  process.exitCode = 1;
});
