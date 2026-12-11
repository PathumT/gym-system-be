import 'reflect-metadata';
import { FieldValue } from 'firebase-admin/firestore';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { addDuration, gymDate } from '../common/local-date';
import { connectFirebase } from '../firebase/firebase.module';

async function seedDemo() {
  if (process.env.NODE_ENV === 'production' || !process.env.FIRESTORE_EMULATOR_HOST ||
      !process.env.FIREBASE_PROJECT_ID?.startsWith('demo-')) throw new Error('Demo seed requires the local Firebase emulators');
  execFileSync(process.execPath, [join(__dirname, 'seed-categories.js')], { stdio: 'inherit' });
  const { db } = connectFirebase((name) => process.env[name]);
  const marker = db.doc('settings/demoSeed');
  const memberCounter = db.doc('counters/members');
  const productCounter = db.doc('counters/products');
  const settings = db.doc('settings/gym');
  const zone = process.env.APP_TIMEZONE || 'Asia/Colombo';
  const today = gymDate(zone);
  await db.runTransaction(async (transaction) => {
    const [seeded, memberSequence, productSequence, existingSettings] = await transaction.getAll(marker, memberCounter, productCounter, settings);
    if (seeded.exists) return;
    const stamp = FieldValue.serverTimestamp();
    const metadata = { demonstration: true, isActive: true, createdBy: 'emulator-seed', updatedBy: 'emulator-seed', createdAt: stamp, updatedAt: stamp };
    const add = (path: string, values: object) => transaction.create(db.doc(path), { ...metadata, ...values });
    const memberNumber = (memberSequence.get('value') ?? 0) + 1;
    const productNumber = (productSequence.get('value') ?? 0) + 1;
    const memberReference = `GYM-M${String(memberNumber).padStart(6, '0')}`;
    const productReference = `GYM-PRD-${String(productNumber).padStart(6, '0')}`;
    const sku = 'DEMO-WATER-01';
    const skuKey = createHash('sha256').update(sku.toLowerCase()).digest('hex');
    add('members/demo-sasha', {
      reference: memberReference, normalizedReference: memberReference.toLowerCase(), normalizedName: 'sasha perera',
      firstName: 'Sasha', lastName: 'Perera', dateOfBirth: '1995-04-03', phone: '0710000000',
      email: 'sasha@example.test', address: 'Demonstration address', emergencyContactName: 'Jamie Perera',
      emergencyRelationship: 'Sibling', emergencyPhone: '0710000001', registrationDate: today,
      isDeleted: false, paymentCategoryId: 'monthly', heightCm: 170, weightKg: 68, fitnessGoal: 'General fitness',
    });
    add('membershipPlans/demo-monthly', {
      name: 'Demo Monthly Basic', paymentCategoryId: 'monthly', durationValue: 1, durationUnit: 'months',
      feeMinor: 400_000, registrationFeeMinor: 100_000, discountMinor: 0, graceDays: 2,
      description: 'Demonstration membership plan', facilities: ['Strength area', 'Cardio area'],
    });
    add('memberships/demo-sasha-monthly', {
      memberId: 'demo-sasha', memberName: 'Sasha Perera', memberReference, planId: 'demo-monthly', planName: 'Demo Monthly Basic',
      paymentCategoryId: 'monthly', durationValue: 1, durationUnit: 'months', graceDays: 2,
      startDate: today, endDate: addDuration(today, 1, 'months'), feeMinor: 400_000, registrationFeeMinor: 100_000,
      discountMinor: 0, totalMinor: 500_000, paidMinor: 0, hasOutstanding: true, currency: process.env.APP_CURRENCY || 'LKR',
      previousMembershipId: null, isCancelled: false,
    });
    add('exercises/demo-squat', {
      name: 'Bodyweight squat', category: 'Legs', muscleGroup: 'Quadriceps', difficulty: 'beginner', equipment: '',
      instructions: 'Bend the hips and knees and stand back up with your weight through the midfoot.',
      safetyInstructions: 'Use a comfortable range and ask a trainer to check your technique.',
    });
    const workout = {
      name: 'Demo Strength Foundations', description: 'Demonstration workout', fitnessGoal: 'General fitness',
      difficulty: 'beginner', weeks: 4, sessionMinutes: 30,
    };
    add('workoutSchedules/demo-foundations', { ...workout, currentVersionId: 'demo-foundations-v1', versionNumber: 1, workoutDays: 1 });
    add('workoutScheduleVersions/demo-foundations-v1', {
      ...workout, versionNumber: 1, scheduleId: 'demo-foundations',
      days: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, rest: index !== 0,
        exercises: index ? [] : [{
          exerciseId: 'demo-squat', name: 'Bodyweight squat', type: 'reps', sets: 3, reps: 10, seconds: null,
          weightKg: null, restSeconds: 60, instructions: '', order: 1,
        }],
      })),
    });
    const oats = { calories: 150, protein: 5, carbohydrates: 27, fat: 3 };
    add('foods/demo-oats', { name: 'Rolled oats', category: 'Whole grains', servingSize: 40, servingUnit: 'g', ...oats, fiber: 4, allergens: '', notes: 'Illustrative values for demonstration data' });
    const meal = {
      name: 'Demo Breakfast Plan', fitnessGoal: 'General fitness', description: 'Demonstration plan for trainer review',
      duration: 7, durationUnit: 'days', dietaryPreference: 'Flexible', restrictive: false,
      targetCalories: 0, targetProtein: 0, targetCarbohydrates: 0, targetFat: 0,
    };
    add('mealPlans/demo-breakfast', { ...meal, currentVersionId: 'demo-breakfast-v1', versionNumber: 1 });
    add('mealPlanVersions/demo-breakfast-v1', {
      ...meal, planId: 'demo-breakfast', versionNumber: 1, average: oats,
      days: Array.from({ length: 7 }, (_, index) => ({ weekday: index + 1, totals: oats, meals: [{
        type: 'Breakfast', totals: oats, items: [{ foodId: 'demo-oats', name: 'Rolled oats', servings: 1,
          servingUnit: 'g', servingSize: 40, allergens: '', preparation: 'Cook with water as directed on the label.', alternatives: '', ...oats }],
      }] })),
    });
    add('productCategories/demo-drinks', { name: 'Demo Drinks', normalizedName: 'demo drinks' });
    add('suppliers/demo-supplier', {
      name: 'Demo Supplier', normalizedName: 'demo supplier', contactName: 'Sample contact',
      phone: '0710000002', email: 'supplier@example.test', address: 'Demonstration address', categoryIds: ['demo-drinks'],
    });
    add('products/demo-water', {
      name: 'Demo Spring Water', normalizedName: 'demo spring water', reference: productReference, sku, categoryId: 'demo-drinks',
      brand: 'Demo', description: 'Demonstration inventory item', supplierId: 'demo-supplier', unitCostMinor: 5000, priceMinor: 8000,
      minimumStock: 5, trackExpiry: false, isLowStock: false, quantity: 24, unit: 'bottle', unitGrossProfitMinor: 3000,
    });
    transaction.create(db.doc(`productSkuKeys/${skuKey}`), { productId: 'demo-water' });
    add('productBatches/demo-water-opening', {
      productId: 'demo-water', productName: 'Demo Spring Water', batchNumber: 'DEMO-OPEN', supplierId: 'demo-supplier',
      purchaseDate: today, quantity: 24, remaining: 24, unitCostMinor: 5000, expiryDate: null, expirySort: '9999-12-31', hasStock: true,
    });
    add('stockMovements/demo-water-opening', {
      productId: 'demo-water', productName: 'Demo Spring Water', type: 'openingStock', previous: 0, quantity: 24, delta: 24,
      reason: 'Demonstration opening stock', relatedId: 'demo-water-opening', businessDate: today,
      allocations: [{ batchId: 'demo-water-opening', costMinor: 5000, quantity: 24 }], performedBy: 'emulator-seed',
    });
    if (!existingSettings.exists) add('settings/gym', {
      gymName: 'FitCore Demo Gym', address: 'Demonstration address', timeZone: zone, currency: process.env.APP_CURRENCY || 'LKR',
      defaultTheme: 'dark', requireActiveMembership: true, notificationsEnabled: true,
    });
    transaction.set(memberCounter, { value: memberNumber });
    transaction.set(productCounter, { value: productNumber });
    transaction.create(marker, { createdAt: stamp });
  });
  console.log('FitCore demonstration records are ready');
}

void seedDemo().catch((error: unknown) => {
  console.error('Demo seed failed.', error instanceof Error ? error.message : '');
  process.exitCode = 1;
});
