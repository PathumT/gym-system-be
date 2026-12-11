import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import http from 'supertest';

test('Firebase emulator staff, members, finance, programs, inventory, and sales', { timeout: 80_000 }, async () => {
  const projectId = 'demo-fitcore';
  for (const emulator of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST']) {
    assert.match(process.env[emulator] ?? '', /^(localhost|127\.0\.0\.1):\d+$/);
  }
  const authUrl = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`;
  async function signUp() {
    const email = `staff-${randomUUID()}@example.test`;
    const response = await fetch(`${authUrl}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: randomUUID(), returnSecureToken: true }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return { email, token: (await response.json()).idToken };
  }

  const admin = await signUp();
  const outsider = await signUp();
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: '14320',
    API_PREFIX: 'api/v1',
    FIREBASE_PROJECT_ID: projectId,
    FIREBASE_STORAGE_BUCKET: `${projectId}.appspot.com`,
    FITCORE_ADMIN_EMAIL: admin.email,
  };
  execFileSync(process.execPath, ['dist/scripts/bootstrap-admin.js'], { env });
  execFileSync(process.execPath, ['dist/scripts/bootstrap-admin.js'], { env });
  const api = spawn(process.execPath, ['dist/main.js'], { env, stdio: 'inherit' });
  const firebase = initializeApp({ projectId });
  const db = getFirestore(firebase);
  try {
    const request = (path, token, method = 'GET', body, key) => fetch(`http://127.0.0.1:14320/api/v1/${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body instanceof FormData ? body : body && JSON.stringify(body),
    });
    const getProfile = (token) => request('auth/me', token);
    let ready;
    for (let attempt = 0; attempt < 50 && !ready; attempt++) {
      ready = await getProfile().catch(() => undefined);
      if (!ready) await delay(100);
    }
    assert.equal(ready?.status, 401);
    await http('http://127.0.0.1:14320').get('/api/v1/auth/me')
      .expect('Content-Type', /json/).expect(401)
      .expect(({ body }) => assert.equal(body.success, false));
    assert.equal((await getProfile('invalid')).status, 401);
    assert.equal((await getProfile(outsider.token)).status, 403);
    const profile = await getProfile(admin.token);
    assert.equal(profile.status, 200, await profile.clone().text());
    assert.equal((await profile.json()).data.role, 'administrator');

    const staff = {
      email: `trainer-${randomUUID()}@example.test`,
      displayName: 'Test Trainer',
      role: 'trainer',
    };
    assert.equal((await request('users', outsider.token, 'POST', staff)).status, 403);
    assert.equal((await request('users', admin.token, 'POST', { ...staff, isActive: true })).status, 400);
    const created = await request('users', admin.token, 'POST', staff);
    assert.equal(created.status, 201, await created.clone().text());
    const { id } = (await created.json()).data;
    assert.equal((await request('users', admin.token, 'POST', staff)).status, 409);
    const status = await request(`users/${id}/status`, admin.token, 'PATCH', { isActive: false });
    assert.equal(status.status, 200, await status.clone().text());
    assert.equal((await status.json()).data.isActive, false);
    const password = randomUUID();
    await getAuth(firebase).updateUser(id, { password });
    const signIn = await fetch(`${authUrl}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: staff.email, password, returnSecureToken: true }),
    });
    assert.equal(signIn.status, 200, await signIn.clone().text());
    const { idToken: trainerToken } = await signIn.json();
    assert.equal((await getProfile(trainerToken)).status, 403);
    assert.equal((await request(`users/${id}/status`, admin.token, 'PATCH', { isActive: true })).status, 200);

    const ageCategory = { name: 'Adult', minAge: 18, maxAge: null, color: '#A3E635' };
    const ageResponse = await request('age-categories', admin.token, 'POST', ageCategory);
    assert.equal(ageResponse.status, 201, await ageResponse.clone().text());
    assert.equal((await request('age-categories', admin.token, 'POST', { ...ageCategory, name: 'Senior', minAge: 65 })).status, 409);
    const paymentResponse = await request('payment-categories', admin.token, 'POST', {
      name: 'Monthly', durationValue: 1, durationUnit: 'months',
    });
    assert.equal(paymentResponse.status, 201, await paymentResponse.clone().text());
    const paymentCategoryId = (await paymentResponse.json()).data.id;
    const input = {
      firstName: 'Devon', lastName: 'Perera', dateOfBirth: '1992-01-01', phone: '0712345678',
      address: 'Colombo', emergencyContactName: 'Jamie Perera', emergencyRelationship: 'Sibling',
      emergencyPhone: '0712345679', heightCm: 180, weightKg: 81, paymentCategoryId,
    };
    const responses = await Promise.all([{ ...input, trainerId: id }, { ...input, firstName: 'Sam' }].map((body) =>
      request('members', admin.token, 'POST', body),
    ));
    for (const response of responses) assert.equal(response.status, 201, await response.clone().text());
    const members = await Promise.all(responses.map(async (response) => (await response.json()).data));
    assert.equal(new Set(members.map(({ reference }) => reference)).size, 2);
    assert.equal(members[0].ageCategoryName, 'Adult');
    assert.equal(members[0].paymentCategoryId, paymentCategoryId);
    assert.equal(members[0].bmi, 25);
    const memberPath = `members/${members[0].id}`;
    const assigned = await request('members', trainerToken);
    assert.equal(assigned.status, 200, await assigned.clone().text());
    const trainerMembers = (await assigned.json()).data;
    assert.deepEqual(trainerMembers.map((member) => member.id), [members[0].id]);
    assert.equal(trainerMembers[0].address, undefined);
    assert.equal((await request(`members/${members[1].id}`, trainerToken)).status, 404);
    const healthPath = `${memberPath}/health`;
    assert.equal((await request(healthPath, admin.token, 'PATCH', { consent: false, allergies: 'Test allergy' })).status, 400);
    const health = await request(healthPath, admin.token, 'PATCH', { consent: true, allergies: 'Test allergy' });
    assert.equal(health.status, 200, await health.clone().text());
    assert.equal((await health.json()).data.allergies, 'Test allergy');
    assert.equal((await request(healthPath, trainerToken)).status, 403);
    assert.equal((await (await request(memberPath, admin.token)).json()).data.allergies, undefined);
    assert.equal((await request(healthPath, admin.token, 'PATCH', { consent: false })).status, 200);
    assert.equal((await (await request(healthPath, admin.token)).json()).data.consent, false);
    const planResponse = await request('membership-plans', admin.token, 'POST', {
      name: 'Monthly Fitness', paymentCategoryId, feeMinor: 100_000, registrationFeeMinor: 10_000, discountMinor: 5_000,
    });
    assert.equal(planResponse.status, 201, await planResponse.clone().text());
    const planId = (await planResponse.json()).data.id;
    const firstPeriod = { memberId: members[0].id, planId, startDate: '2024-01-31' };
    const periodResponse = await request('memberships', admin.token, 'POST', firstPeriod);
    assert.equal(periodResponse.status, 201, await periodResponse.clone().text());
    const period = (await periodResponse.json()).data;
    assert.equal(period.endDate, '2024-02-29');
    assert.equal(period.totalMinor, 105_000);
    assert.equal((await request('memberships', admin.token, 'POST', firstPeriod)).status, 409);
    assert.equal((await request(`membership-plans/${planId}`, admin.token, 'PATCH', { feeMinor: 120_000 })).status, 200);
    const renewalResponse = await request(`memberships/${period.id}/renew`, admin.token, 'POST', { startDate: '2024-03-31' });
    assert.equal(renewalResponse.status, 201, await renewalResponse.clone().text());
    const renewal = (await renewalResponse.json()).data;
    assert.equal(renewal.endDate, '2024-04-30');
    assert.equal(renewal.totalMinor, 115_000);
    const payment = { membershipId: period.id, amountMinor: 40_000, method: 'cash', paymentDate: '2024-01-31' };
    const paymentKey = randomUUID();
    const receipts = await Promise.all([
      request('payments', admin.token, 'POST', payment, paymentKey),
      request('payments', admin.token, 'POST', payment, paymentKey),
    ]);
    for (const receipt of receipts) assert.equal(receipt.status, 201, await receipt.clone().text());
    const [record, retry] = await Promise.all(receipts.map(async (receipt) => (await receipt.json()).data));
    assert.equal(record.id, retry.id);
    assert.equal(record.outstandingMinor, 65_000);
    assert.equal((await request('payments', admin.token, 'POST', { ...payment, amountMinor: 65_001 }, randomUUID())).status, 409);
    const balance = await request('payments', admin.token, 'POST', { ...payment, amountMinor: 65_000 }, randomUUID());
    assert.equal(balance.status, 201, await balance.clone().text());
    assert.equal((await balance.json()).data.outstandingMinor, 0);
    const pdf = await request(`payments/${record.id}/receipt?layout=thermal`, admin.token);
    assert.equal(pdf.status, 200, await pdf.clone().text());
    assert.match(pdf.headers.get('content-type'), /^application\/pdf/);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    const refund = await request(`payments/${record.id}/refund`, admin.token, 'POST', { reason: 'Test partial refund', amountMinor: 5_000 }, randomUUID());
    assert.equal(refund.status, 201, await refund.clone().text());
    const voided = await request(`payments/${record.id}/void`, admin.token, 'POST', { reason: 'Test void' }, randomUUID());
    assert.equal(voided.status, 201, await voided.clone().text());
    assert.equal((await voided.json()).data.adjustedMinor, 40_000);
    const history = await request(`${memberPath}/memberships`, admin.token);
    assert.equal(history.status, 200, await history.clone().text());
    const priorPeriod = (await history.json()).data.find(({ id }) => id === period.id);
    assert.equal(priorPeriod.feeMinor, 100_000);
    assert.equal(priorPeriod.outstandingMinor, 40_000);
    const exercise = await request('exercises', trainerToken, 'POST', {
      name: 'Bodyweight Squat', category: 'Legs', muscleGroup: 'Quadriceps', difficulty: 'beginner',
      instructions: 'Sit into a squat with your feet flat, then stand.',
    });
    assert.equal(exercise.status, 201, await exercise.clone().text());
    const exerciseId = (await exercise.json()).data.id;
    const workoutBody = {
      name: 'Foundations', fitnessGoal: 'Strength', difficulty: 'beginner', weeks: 4, sessionMinutes: 30,
      days: Array.from({ length: 7 }, (_, index) => ({
        weekday: index + 1, rest: index !== 0, exercises: index === 0 ? [
          { exerciseId, name: 'Bodyweight Squat', type: 'reps', sets: 3, reps: 10, restSeconds: 60 },
        ] : [],
      })),
    };
    const workoutResponse = await request('workout-schedules', trainerToken, 'POST', workoutBody);
    assert.equal(workoutResponse.status, 201, await workoutResponse.clone().text());
    const workout = (await workoutResponse.json()).data;
    const workoutPath = `workout-schedules/${workout.id}`;
    const assignment = { memberIds: members.map(({ id }) => id), startDate: '2026-01-01', endDate: '2026-02-01' };
    assert.equal((await request(`${workoutPath}/assign`, trainerToken, 'POST', assignment)).status, 404);
    const assignedWorkout = await request(`${workoutPath}/assign`, admin.token, 'POST', assignment);
    assert.equal(assignedWorkout.status, 201, await assignedWorkout.clone().text());
    assert.equal((await assignedWorkout.json()).data.length, 2);
    assert.equal((await request(`${workoutPath}/assign`, admin.token, 'POST', assignment)).status, 409);
    const updatedWorkout = await request(workoutPath, trainerToken, 'PATCH', { name: 'Foundations II' });
    assert.equal(updatedWorkout.status, 200, await updatedWorkout.clone().text());
    assert.equal((await updatedWorkout.json()).data.versionNumber, 2);
    const scheduled = await request(`${memberPath}/workout-schedules`, trainerToken);
    assert.equal(scheduled.status, 200, await scheduled.clone().text());
    const [original] = (await scheduled.json()).data;
    assert.equal(original.versionNumber, 1);
    const version = await request(`${workoutPath}?versionId=${original.versionId}`, trainerToken);
    assert.equal((await version.json()).data.name, 'Foundations');
    const workoutPdf = await request(`${workoutPath}/pdf?versionId=${original.versionId}`, trainerToken);
    assert.equal(workoutPdf.status, 200);
    assert.equal(Buffer.from(await workoutPdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    assert.equal((await request(`workout-assignments/${original.id}`, trainerToken, 'PATCH', { useLatestVersion: true })).status, 200);
    const foodResponse = await request('foods', trainerToken, 'POST', {
      name: 'Greek yogurt', category: 'Dairy', servingSize: 100, servingUnit: 'g', calories: 90,
      protein: 10, carbohydrates: 5, fat: 3.3, allergens: 'milk',
    });
    assert.equal(foodResponse.status, 201, await foodResponse.clone().text());
    const foodId = (await foodResponse.json()).data.id;
    const mealResponse = await request('meal-plans', trainerToken, 'POST', {
      name: 'Balanced meals', fitnessGoal: 'General fitness', duration: 7, durationUnit: 'days',
      dietaryPreference: 'Flexible', restrictive: false, targetCalories: 2000, targetProtein: 70,
      targetCarbohydrates: 200, targetFat: 60,
      days: Array.from({ length: 7 }, (_, index) => ({
        weekday: index + 1, meals: [{ type: 'Breakfast', items: [{ foodId, servings: 1.5 }] }],
      })),
    });
    assert.equal(mealResponse.status, 201, await mealResponse.clone().text());
    const meal = (await mealResponse.json()).data;
    assert.equal(meal.average.calories, 135);
    assert.equal(meal.average.protein, 15);
    const mealPath = `meal-plans/${meal.id}`;
    assert.equal((await request(healthPath, admin.token, 'PATCH', { consent: true, allergies: 'milk' })).status, 200);
    assert.equal((await request(`${mealPath}/assign`, admin.token, 'POST', { ...assignment, reviewed: true })).status, 409);
    assert.equal((await request(healthPath, admin.token, 'PATCH', { consent: false })).status, 200);
    assert.equal((await request(`${mealPath}/assign`, admin.token, 'POST', { ...assignment, reviewed: false })).status, 400);
    const assignedMeal = await request(`${mealPath}/assign`, admin.token, 'POST', { ...assignment, reviewed: true });
    assert.equal(assignedMeal.status, 201, await assignedMeal.clone().text());
    assert.equal((await assignedMeal.json()).data.length, 2);
    assert.equal((await request(mealPath, trainerToken, 'PATCH', { name: 'Balanced meals II' })).status, 200);
    const mealAssignments = await request(`${memberPath}/meal-plans`, trainerToken);
    const [originalMeal] = (await mealAssignments.json()).data;
    assert.equal(originalMeal.versionNumber, 1);
    assert.equal((await (await request(`${mealPath}?versionId=${originalMeal.versionId}`, trainerToken)).json()).data.name, 'Balanced meals');
    const mealPdf = await request(`${mealPath}/pdf`, trainerToken);
    assert.equal(mealPdf.status, 200);
    assert.equal(Buffer.from(await mealPdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    const productCategory = await request('product-categories', admin.token, 'POST', { name: 'Drinks' });
    assert.equal(productCategory.status, 201, await productCategory.clone().text());
    const categoryId = (await productCategory.json()).data.id;
    const productBody = {
      name: 'Spring water', sku: 'WATER-01', barcode: '11223344', categoryId, brand: 'FitCore',
      unitCostMinor: 3000, priceMinor: 6000, unit: 'bottle', minimumStock: 2, trackExpiry: true,
    };
    const product = await request('products', admin.token, 'POST', productBody);
    assert.equal(product.status, 201, await product.clone().text());
    const productId = (await product.json()).data.id;
    assert.equal((await request('products', admin.token, 'POST', productBody)).status, 409);
    assert.equal((await request(`products/${productId}`, admin.token, 'PATCH', { quantity: 999 })).status, 400);
    const stockBody = {
      productId, quantity: 6, unitCostMinor: 3000, type: 'stockAddition', batchNumber: 'WATER-A',
      expiryDate: '2099-01-01', purchaseDate: '2024-01-01', reason: 'Store opening',
    };
    const stock = await request('inventory/stock-in', admin.token, 'POST', stockBody);
    assert.equal(stock.status, 201, await stock.clone().text());
    assert.equal((await stock.json()).data.quantity, 6);
    const out = { productId, quantity: 1, type: 'damagedStock', reason: 'Damaged packaging' };
    assert.equal((await request('inventory/stock-out', admin.token, 'POST', { ...out, quantity: 7 })).status, 409);
    const removal = await request('inventory/stock-out', admin.token, 'POST', out);
    assert.equal(removal.status, 201, await removal.clone().text());
    assert.equal((await removal.json()).data.quantity, 5);
    const stockHistory = await request(`inventory/stock-movements?productId=${productId}`, admin.token);
    assert.equal((await stockHistory.json()).data.length, 2);
    const saleBody = { items: [{ productId, quantity: 3 }], discountMinor: 0, receivedMinor: 18_000, paymentMethod: 'cash' };
    const saleKeys = [randomUUID(), randomUUID()];
    const attempts = await Promise.all(saleKeys.map((key) => request('sales', admin.token, 'POST', saleBody, key)));
    assert.deepEqual(attempts.map((response) => response.status).sort(), [201, 409]);
    const successful = attempts.findIndex(({ status }) => status === 201);
    const sale = (await attempts[successful].json()).data;
    const duplicateSale = await request('sales', admin.token, 'POST', saleBody, saleKeys[successful]);
    assert.equal((await duplicateSale.json()).data.id, sale.id);
    assert.equal((await (await request(`products/${productId}`, admin.token)).json()).data.quantity, 2);
    const secondProduct = await request('products', admin.token, 'POST', { ...productBody, name: 'Sparkling water', barcode: '11223345', sku: 'WATER-02' });
    const secondProductId = (await secondProduct.json()).data.id;
    const expiredLot = await request('inventory/stock-in', admin.token, 'POST', { ...stockBody, productId: secondProductId });
    const expiredBatchId = (await expiredLot.json()).data.batchId;
    await db.collection('productBatches').doc(expiredBatchId).update({ expirySort: '2020-01-01', expiryDate: '2020-01-01' });
    const sellable = await request('products?barcode=11223345&sellable=true', admin.token);
    assert.equal((await sellable.json()).data[0].quantity, 0);
    const failedSale = await request('sales', admin.token, 'POST', {
      ...saleBody, receivedMinor: 12_000, items: [{ productId, quantity: 1 }, { productId: secondProductId, quantity: 1 }],
    }, randomUUID());
    assert.equal(failedSale.status, 409);
    assert.equal((await (await request(`products/${productId}`, admin.token)).json()).data.quantity, 2);
    const returnedSale = await request(`sales/${sale.id}/return`, admin.token, 'POST', {
      items: [{ productId, quantity: 1, restock: true }], reason: 'Unopened bottle returned',
    }, randomUUID());
    assert.equal(returnedSale.status, 201, await returnedSale.clone().text());
    assert.equal((await returnedSale.json()).data.refundedMinor, 6000);
    assert.equal((await (await request(`products/${productId}`, admin.token)).json()).data.quantity, 3);
    const invoice = await request(`sales/${sale.id}/invoice`, admin.token);
    assert.equal(invoice.status, 200);
    assert.equal(Buffer.from(await invoice.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    const lookup = await request(`attendance/lookup?code=fitcore:${members[0].reference}`, admin.token);
    assert.equal((await lookup.json()).data.id, members[0].id);
    const qr = await request(`${memberPath}/attendance-qr`, admin.token);
    assert.equal(qr.status, 200);
    assert.match(qr.headers.get('content-type'), /^image\/png/);
    const checkIn = { memberId: members[0].id, method: 'qr' };
    assert.equal((await request('attendance/check-in', admin.token, 'POST', checkIn)).status, 409);
    const checkedIn = await request('attendance/check-in', admin.token, 'POST', { ...checkIn, overrideReason: 'Gym orientation visit' });
    assert.equal(checkedIn.status, 201, await checkedIn.clone().text());
    assert.equal((await request('attendance/check-in', admin.token, 'POST', { ...checkIn, overrideReason: 'Duplicate' })).status, 409);
    const openSessions = await request('attendance/currently-checked-in', admin.token);
    assert.equal((await openSessions.json()).data.length, 1);
    const checkedOut = await request('attendance/check-out', admin.token, 'POST', { memberId: members[0].id });
    assert.equal(checkedOut.status, 201, await checkedOut.clone().text());
    assert.equal((await checkedOut.json()).data.isOpen, false);
    const todaySessions = await request('attendance/today', admin.token);
    assert.equal((await todaySessions.json()).data.length, 1);
    const progress = await request(`${memberPath}/progress`, trainerToken, 'POST', { date: '2025-04-01', heightCm: 180, weightKg: 81, photoConsent: true });
    assert.equal(progress.status, 201, await progress.clone().text());
    const progressRecord = (await progress.json()).data;
    assert.equal(progressRecord.bmi, 25);
    const progressHistory = await request(`${memberPath}/progress`, trainerToken);
    assert.equal((await progressHistory.json()).data.length, 1);
    assert.equal((await request(`members/${members[1].id}/progress`, trainerToken)).status, 404);
    const summary = await request('dashboard/summary', admin.token);
    assert.equal(summary.status, 200, await summary.clone().text());
    const stats = (await summary.json()).data;
    assert.equal(stats.totalMembers, 2);
    assert.equal(stats.todaysAttendance, 1);
    assert.equal(stats.todayProductSalesMinor, 12_000);
    assert.equal(stats.outstandingMinor, 155_000);
    const revenue = await request('reports/revenue?from=2024-01-01', admin.token);
    assert.equal(revenue.status, 200, await revenue.clone().text());
    assert.equal((await revenue.json()).data.rows[0].combinedCollectedMinor, 77_000);
    const gross = await request('reports/gross-profit', admin.token);
    assert.equal(gross.status, 200, await gross.clone().text());
    assert.equal((await gross.json()).data.rows[0].grossProfitMinor, 6000);
    const attendanceReport = await request('reports/attendance?format=csv', admin.token);
    assert.equal(attendanceReport.status, 200);
    assert.match(await attendanceReport.text(), /"Devon Perera"/);
    const reportPdf = await request('reports/gross-profit?format=pdf', admin.token);
    assert.equal(reportPdf.status, 200);
    assert.equal(Buffer.from(await reportPdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    const productPerformance = await request('reports/product-performance', admin.token);
    assert.equal((await productPerformance.json()).data.rows[0].netUnits, 2);
    const peakAttendance = await request('reports/attendance-patterns', admin.token);
    assert.equal((await peakAttendance.json()).data.rows[0].visits, 1);
    const firstNotices = await request('notifications/generate', admin.token, 'POST');
    assert.equal(firstNotices.status, 201, await firstNotices.clone().text());
    assert.ok((await firstNotices.json()).data.created > 0);
    const secondNotices = await request('notifications/generate', admin.token, 'POST');
    assert.equal((await secondNotices.json()).data.created, 0);
    const notifications = await request('notifications?state=unread', admin.token);
    const notices = await notifications.json();
    assert.ok(notices.unreadCount > 0);
    assert.equal((await request(`notifications/${notices.data[0].id}/read`, trainerToken, 'PATCH')).status, 404);
    assert.equal((await request('notifications/read-all', admin.token, 'POST')).status, 201);
    assert.equal((await (await request('notifications?state=unread', admin.token)).json()).unreadCount, 0);
    const settings = await request('settings', admin.token, 'PATCH', {
      gymName: 'FitCore Colombo', taxEnabled: true, taxBasisPoints: 750, defaultTheme: 'light',
    });
    assert.equal(settings.status, 200, await settings.clone().text());
    assert.equal((await settings.json()).data.gymName, 'FitCore Colombo');
    assert.equal((await (await request('sales/config', admin.token)).json()).data.taxBasisPoints, 750);
    assert.equal((await request('settings', trainerToken, 'PATCH', { gymName: 'Denied' })).status, 403);
    assert.equal((await request('settings', admin.token, 'PATCH', { currency: 'USD' })).status, 409);
    const logs = await request('audit-logs?entityType=settings', admin.token);
    assert.equal((await logs.json()).data[0].action, 'updateSettings');
    const photo = new FormData();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5q0AAAAASUVORK5CYII=', 'base64');
    photo.set('photo', new Blob([png], { type: 'image/png' }), 'profile.png');
    const privateImage = new FormData();
    privateImage.set('image', new Blob([png], { type: 'image/png' }), 'test.png');
    const logo = await request('settings/logo', admin.token, 'POST', privateImage);
    assert.equal(logo.status, 201, await logo.clone().text());
    const image = await request(`products/${productId}/image`, admin.token, 'POST', privateImage);
    assert.equal(image.status, 201, await image.clone().text());
    const progressPhoto = await request(`${memberPath}/progress/${progressRecord.id}/photo`, trainerToken, 'POST', privateImage);
    assert.equal(progressPhoto.status, 201, await progressPhoto.clone().text());
    assert.equal((await request(`${memberPath}/progress/${progressRecord.id}/photo`, admin.token)).status, 200);
    assert.equal((await request(`products/${productId}/image`)).status, 401);
    assert.equal((await request(`${memberPath}/photo`)).status, 401);
    const uploaded = await request(`${memberPath}/photo`, admin.token, 'POST', photo);
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const downloaded = await request(`${memberPath}/photo`, admin.token);
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), png);
    const updated = await request(memberPath, admin.token, 'PATCH', { firstName: 'Taylor', heightCm: null });
    assert.equal(updated.status, 200, await updated.clone().text());
    assert.equal((await updated.json()).data.bmi, null);
    const results = await request('members?search=Taylor&status=active&sort=desc', admin.token);
    assert.equal(results.status, 200, await results.clone().text());
    assert.deepEqual((await results.json()).data.map(({ id }) => id), [members[0].id]);
    const csv = await request('members/export?search=Taylor', admin.token);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /^text\/csv/);
    assert.match(await csv.text(), /"Taylor","Perera","Active"/);
    assert.equal((await request(memberPath, admin.token, 'DELETE')).status, 200);
    assert.equal((await (await request('members?status=archived', admin.token)).json()).data.length, 1);
    assert.equal((await request(`${memberPath}/restore`, admin.token, 'POST')).status, 201);
    assert.equal((await request('members', admin.token, 'POST', { ...input, dateOfBirth: '2000-02-30' })).status, 400);
    const registered = await request('members', admin.token, 'POST', {
      ...input, firstName: 'Casey', registrationDate: '2024-01-01',
      membershipPlanId: planId, membershipStartDate: '2024-01-31',
    });
    assert.equal(registered.status, 201, await registered.clone().text());
    const registeredId = (await registered.json()).data.id;
    const initialPeriods = (await (await request(`members/${registeredId}/memberships`, admin.token)).json()).data;
    assert.equal(initialPeriods[0].endDate, '2024-02-29');
    assert.equal(initialPeriods[0].registrationFeeMinor, 10_000);
    assert.equal((await request(`members/${registeredId}`, admin.token, 'DELETE')).status, 200);
    assert.equal((await request(`payment-categories/${paymentCategoryId}`, admin.token, 'DELETE')).status, 200);
    assert.equal((await request('members', admin.token, 'POST', input)).status, 400);
    assert.equal((await (await request(memberPath, admin.token)).json()).data.paymentCategoryId, paymentCategoryId);
    const batch = db.batch();
    for (let index = 0; index < 19; index++) {
      const label = String(index).padStart(2, '0');
      batch.create(db.collection('members').doc(), {
        reference: `TEST-${label}`, firstName: 'Pagination', lastName: label,
        normalizedName: `pagination ${label}`, normalizedReference: `test-${label}`,
        dateOfBirth: input.dateOfBirth, isActive: true, isDeleted: false,
      });
    }
    await batch.commit();
    const firstPage = await (await request('members', admin.token)).json();
    assert.equal(firstPage.data.length, 20);
    const nextPage = await (await request(`members?cursor=${firstPage.pagination.nextCursor}`, admin.token)).json();
    assert.equal(nextPage.data.length, 1);
    assert.equal(nextPage.pagination.hasMore, false);
    assert.ok(firstPage.data.every((member) => member.id !== nextPage.data[0].id));
  } finally {
    api.kill();
    await deleteApp(firebase);
  }
});
