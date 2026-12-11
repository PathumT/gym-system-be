import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Inject, NotFoundException, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import { FieldPath, FieldValue, type DocumentData, type Transaction } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { calculateAge, gymDate, parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { programId } from './exercises.controller';
import { FoodDto, FoodPatch, MealPlanDto, MealPlanPatch } from './nutrition.dto';
import { AssignmentPatch, ProgramAssignmentDto } from './workout.dto';
import { GymSettingsService } from '../settings/gym-settings.service';
import type { ServerResponse } from 'node:http';
import { programPdf, weekdays } from './program-pdf';

const nutrients = ['calories', 'protein', 'carbohydrates', 'fat'] as const;
type Totals = Record<typeof nutrients[number], number>;
const emptyTotals = (): Totals => ({ calories: 0, protein: 0, carbohydrates: 0, fat: 0 });
const rounded = (value: number) => Math.round(value * 100) / 100;
function total(rows: Totals[], divisor = 1) {
  const result = emptyTotals();
  for (const key of nutrients) result[key] = rounded(rows.reduce((sum, row) => sum + row[key], 0) / divisor);
  return result;
}

function identifier(id: string) {
  if (typeof id !== 'string' || !programId.test(id)) throw new BadRequestException('Invalid nutrition record identifier');
  return id;
}

async function page(query: FirebaseFirestore.Query, cursor?: string) {
  const limit = 20;
  let ordered = query.orderBy(FieldPath.documentId());
  if (cursor !== undefined) ordered = ordered.startAfter(identifier(cursor));
  const { docs } = await ordered.limit(limit + 1).get();
  const results = docs.slice(0, limit);
  const hasMore = docs.length > limit;
  return { success: true, data: results.map((doc) => ({ ...doc.data(), id: doc.id })),
    pagination: { limit, hasMore, nextCursor: hasMore ? results.at(-1)?.id : null } };
}

class MealAssignmentDto extends ProgramAssignmentDto {
  @IsBoolean()
  reviewed!: boolean;
}

@ApiTags('Nutrition')
@ApiBearerAuth()
@Roles('administrator', 'trainer', 'receptionist')
@Controller()
export class NutritionController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly settings: GymSettingsService) {}

  private get db() { return this.firebase.db; }
  private get foods() { return this.db.collection('foods'); }
  private get plans() { return this.db.collection('mealPlans'); }
  private get versions() { return this.db.collection('mealPlanVersions'); }
  private get assignments() { return this.db.collection('mealPlanAssignments'); }

  @Get('foods')
  listFoods(@Query('cursor') cursor?: string, @Query('active') active?: string) {
    return page(this.filterActive(this.foods, active), cursor);
  }

  @Post('foods')
  @Roles('administrator', 'trainer')
  addFood(@Body() input: FoodDto, @CurrentStaff() actor: Staff) { return this.saveFood(input, actor); }

  @Patch('foods/:id')
  @Roles('administrator', 'trainer')
  editFood(@Param('id') id: string, @Body() input: FoodPatch, @CurrentStaff() actor: Staff) {
    return this.saveFood(input, actor, id);
  }

  @Delete('foods/:id')
  @Roles('administrator', 'trainer')
  archiveFood(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.saveFood({ isActive: false }, actor, id); }

  private async saveFood(input: Partial<FoodDto>, actor: Staff, id?: string) {
    const ref = id ? this.foods.doc(identifier(id)) : this.foods.doc();
    const values = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    const stamp = FieldValue.serverTimestamp();
    await this.db.runTransaction(async (transaction) => {
      if (id && !(await transaction.get(ref)).exists) throw new NotFoundException('Food item not found');
      transaction.set(ref, {
        ...(id ? {} : { isActive: true, createdAt: stamp, createdBy: actor.uid }),
        ...values, updatedAt: stamp, updatedBy: actor.uid,
      }, { merge: true });
    });
    return { success: true, data: { ...(await ref.get()).data(), id: ref.id } };
  }

  private filterActive(collection: FirebaseFirestore.Query, active?: string) {
    if (active !== undefined && !['true', 'false'].includes(active)) throw new BadRequestException('Invalid status filter');
    return active === undefined ? collection : collection.where('isActive', '==', active === 'true');
  }

  @Get('meal-plans')
  listPlans(@Query('cursor') cursor?: string, @Query('active') active?: string) {
    return page(this.filterActive(this.plans, active), cursor);
  }

  @Get('meal-plans/:id')
  async getPlan(@Param('id') id: string, @Query('versionId') versionId?: string) {
    const record = await this.plans.doc(identifier(id)).get();
    const plan = record.data();
    if (!plan) throw new NotFoundException('Meal plan not found');
    const version = await this.versions.doc(identifier(versionId ?? plan.currentVersionId)).get();
    if (version.get('planId') !== id) throw new NotFoundException('Meal plan version not found');
    return { success: true, data: { ...plan, ...version.data(), createdBy: plan.createdBy, id, versionId: version.id } };
  }

  @Get('meal-plans/:id/versions')
  listVersions(@Param('id') id: string, @Query('cursor') cursor?: string) {
    return page(this.versions.where('planId', '==', identifier(id)), cursor);
  }

  @Get('meal-plans/:id/pdf')
  async pdf(@Param('id') id: string, @Query('versionId') versionId: string | undefined, @Res() response: ServerResponse) {
    const { data } = await this.getPlan(id, versionId);
    const plan = data as unknown as MealPlanDto & { versionNumber: number; average: Totals };
    type FoodSnapshot = { name: string; servings: number; servingSize: number; servingUnit: string; preparation?: string; alternatives?: string };
    const days = (data as unknown as { days: { weekday: number; totals: Totals; meals: { type: string; items: FoodSnapshot[] }[] }[] }).days;
    const summary = `${plan.dietaryPreference} · ${plan.duration} ${plan.durationUnit} · Version ${plan.versionNumber}\n` +
      `Average day: ${plan.average.calories} kcal · ${plan.average.protein} g protein · ${plan.average.carbohydrates} g carbs · ${plan.average.fat} g fat`;
    const sections = days.map(({ weekday, meals, totals }) => ({
      title: weekdays[weekday - 1],
      lines: meals.length ? [
        ...meals.flatMap(({ type, items }) => [type, ...items.map((item) =>
          `  • ${item.name} · ${item.servings} × ${item.servingSize} ${item.servingUnit}` +
          (item.preparation ? `\n    ${item.preparation}` : '') +
          (item.alternatives ? `\n    Alternatives: ${item.alternatives}` : ''))]),
        `Daily total: ${totals.calories} kcal · ${totals.protein} g protein · ${totals.carbohydrates} g carbs · ${totals.fat} g fat`,
      ] : ['No meals planned'],
    }));
    programPdf(response, 'meal-plan', plan.name, summary, sections);
  }

  @Post('meal-plans')
  @Roles('administrator', 'trainer')
  createPlan(@Body() input: MealPlanDto, @CurrentStaff() actor: Staff) { return this.savePlan(input, actor); }

  @Patch('meal-plans/:id')
  @Roles('administrator', 'trainer')
  editPlan(@Param('id') id: string, @Body() input: MealPlanPatch, @CurrentStaff() actor: Staff) {
    return this.savePlan(input, actor, id);
  }

  @Delete('meal-plans/:id')
  @Roles('administrator', 'trainer')
  archivePlan(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.savePlan({ isActive: false }, actor, id); }

  @Post('meal-plans/:id/duplicate')
  @Roles('administrator', 'trainer')
  async duplicate(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    const { data } = await this.getPlan(id);
    const plan = data as unknown as MealPlanDto;
    const { name, description, fitnessGoal, duration, durationUnit, dietaryPreference, restrictive,
      targetCalories, targetProtein, targetCarbohydrates, targetFat } = plan;
    return this.savePlan({
      name: `${name.slice(0, 92)} (copy)`, description, fitnessGoal, duration, durationUnit, dietaryPreference, restrictive,
      targetCalories, targetProtein, targetCarbohydrates, targetFat,
    }, actor, undefined, plan.days);
  }

  private async savePlan(input: Partial<MealPlanDto>, actor: Staff, id?: string, copiedDays?: MealPlanDto['days']) {
    const ref = id ? this.plans.doc(identifier(id)) : this.plans.doc();
    const version = this.versions.doc();
    const { isActive, ...patch } = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    await this.db.runTransaction(async (transaction) => {
      const prior = (await transaction.get(ref)).data();
      if (id && !prior) throw new NotFoundException('Meal plan not found');
      if (prior && actor.role === 'trainer' && prior.createdBy !== actor.uid) throw new ForbiddenException('Only the owner or an administrator can edit this plan');
      const stamp = FieldValue.serverTimestamp();
      if (prior && !Object.keys(patch).length) {
        if (typeof isActive === 'boolean') transaction.update(ref, { isActive, updatedAt: stamp, updatedBy: actor.uid });
        return;
      }
      const previousVersion = prior ? (await transaction.get(this.versions.doc(prior.currentVersionId))).data() : undefined;
      const value = { ...previousVersion, ...patch } as unknown as MealPlanDto;
      const days = input.days ? await this.calculateNutrition(transaction, input.days) : copiedDays ?? previousVersion?.days;
      if (!days?.some((day: { meals: unknown[] }) => day.meals.length)) throw new BadRequestException('Add at least one meal to the plan');
      const {
        name, description, fitnessGoal, duration, durationUnit, dietaryPreference, restrictive,
        targetCalories, targetProtein, targetCarbohydrates, targetFat,
      } = value;
      const fields = {
        name: name.trim(), description: description ?? '', fitnessGoal, duration, durationUnit, dietaryPreference, restrictive,
        targetCalories, targetProtein, targetCarbohydrates, targetFat,
      };
      const versionNumber = (prior?.versionNumber ?? 0) + 1;
      const average = total(days.map((day: { totals: Totals }) => day.totals), 7);
      transaction.create(version, { ...fields, days, average, versionNumber, planId: ref.id, createdAt: stamp, createdBy: actor.uid });
      transaction.set(ref, {
        ...prior, ...fields, currentVersionId: version.id, versionNumber, isActive: isActive ?? prior?.isActive ?? true,
        ...(prior ? {} : { createdAt: stamp, createdBy: actor.uid }), updatedAt: stamp, updatedBy: actor.uid,
      });
    });
    return this.getPlan(ref.id);
  }

  private async calculateNutrition(transaction: Transaction, days: MealPlanDto['days']) {
    const ids = [...new Set(days.flatMap((day) => day.meals.flatMap((meal) => meal.items.map((item) => item.foodId))))];
    if (ids.length > 150) throw new BadRequestException('Use up to 150 distinct foods in one plan');
    const snapshots = ids.length ? await transaction.getAll(...ids.map((id) => this.foods.doc(id))) : [];
    const foods = new Map(snapshots.map((doc) => [doc.id, doc.data()]));
    return [...days].sort((a, b) => a.weekday - b.weekday).map((day) => {
      const meals = day.meals.map((meal) => {
        const items = meal.items.map((item) => {
          const food = foods.get(item.foodId);
          if (!food) throw new NotFoundException('A food item is missing from the library');
          const nutrition = emptyTotals();
          for (const key of nutrients) nutrition[key] = rounded(food[key] * item.servings);
          return {
            ...nutrition, foodId: item.foodId, name: food.name, servings: item.servings, servingSize: food.servingSize,
            servingUnit: food.servingUnit, allergens: food.allergens || '', preparation: item.preparation || '', alternatives: item.alternatives || '',
          };
        });
        return { type: meal.type.trim(), items, totals: total(items) };
      });
      return { weekday: day.weekday, meals, totals: total(meals.map((meal) => meal.totals)) };
    });
  }

  @Post('meal-plans/:id/assign')
  @Roles('administrator', 'trainer')
  async assign(@Param('id') id: string, @Body() input: MealAssignmentDto, @CurrentStaff() actor: Staff) {
    identifier(id);
    parseLocalDate(input.startDate);
    parseLocalDate(input.endDate);
    if (input.endDate <= input.startDate) throw new BadRequestException('End date must follow the start date');
    if (!input.reviewed) throw new BadRequestException('An authorized staff member must review the plan before assignment');
    if (input.supplemental) throw new BadRequestException('Meal plans use one primary assignment at a time');
    const refs = input.memberIds.map(() => this.assignments.doc());
    await this.db.runTransaction(async (transaction) => {
      const plan = (await transaction.get(this.plans.doc(id))).data();
      if (!plan?.isActive) throw new ConflictException('Select an active meal plan');
      const version = (await transaction.get(this.versions.doc(plan.currentVersionId))).data();
      if (!version) throw new NotFoundException('Meal plan version not found');
      const members = await Promise.all(input.memberIds.map((memberId) => this.checkAssignmentMember(transaction, memberId, actor, version, input.startDate)));
      const overlaps = await Promise.all(members.map(({ ref }) => transaction.get(this.assignments.where('memberId', '==', ref.id)
        .where('isEnded', '==', false).where('startDate', '<', input.endDate).where('endDate', '>', input.startDate).limit(2))));
      if (overlaps.some((snapshot) => snapshot.size > 1 || (!input.replace && snapshot.size))) {
        throw new ConflictException('One or more members already have an overlapping meal plan');
      }
      const stamp = FieldValue.serverTimestamp();
      for (const [index, member] of members.entries()) {
        const ref = refs[index];
        for (const row of overlaps[index].docs) transaction.update(row.ref, {
          isEnded: true, endedAt: stamp, endedBy: actor.uid, replacementId: ref.id,
        });
        transaction.create(ref, {
          memberId: member.ref.id, memberName: member.name, planId: id, planName: version.name,
          versionId: plan.currentVersionId, versionNumber: plan.versionNumber,
          startDate: input.startDate, endDate: input.endDate, notes: input.notes?.trim() || '',
          isEnded: false, createdAt: stamp, createdBy: actor.uid, reviewedAt: stamp, reviewedBy: actor.uid,
        });
        transaction.update(member.ref, { mealAssignmentRevision: FieldValue.increment(1) });
        this.audit(transaction, actor, ref.id, 'assign', { memberId: member.ref.id, planId: id });
      }
    });
    return { success: true, data: refs.map((ref) => ({ id: ref.id })) };
  }

  private async checkAssignmentMember(transaction: Transaction, id: string, actor: Staff, version: DocumentData, startDate: string) {
    const ref = this.db.collection('members').doc(identifier(id));
    const [member, health] = await transaction.getAll(ref, ref.collection('private').doc('health'));
    const data = member.data();
    if (!data || (actor.role === 'trainer' && data.trainerId !== actor.uid)) throw new NotFoundException('Member not found');
    if (!data.isActive || data.isDeleted) throw new ConflictException('Assignments require active members');
    const name = `${data.firstName} ${data.lastName}`;
    const today = gymDate(this.settings.get('timeZone', this.settings.defaults().timeZone));
    if (version.restrictive && (calculateAge(data.dateOfBirth, today) < 18 || calculateAge(data.dateOfBirth, startDate) < 18)) {
      throw new ConflictException(`A restrictive plan cannot be assigned to ${name}`);
    }
    const declared = health.get('consent') ? String(health.get('allergies') ?? '').toLowerCase().split(/[,;\n]+/).map((item) => item.trim()).filter(Boolean) : [];
    if (declared.length) {
      const declaredFoods = version.days.flatMap((day: { meals: { items: { allergens: string }[] }[] }) =>
        day.meals.flatMap((meal) => meal.items.flatMap((food) => food.allergens.toLowerCase().split(/[,;\n]+/).map((item) => item.trim()))));
      const match = declared.find((item) => declaredFoods.includes(item));
      if (match) throw new ConflictException(`Declared allergy conflict for ${name}: ${match}`);
    }
    return { ref, name };
  }

  @Get('meal-plan-assignments')
  listAssignments(@CurrentStaff() actor: Staff, @Query('cursor') cursor?: string, @Query('memberId') memberId?: string) {
    return this.findAssignments(actor, cursor, memberId);
  }

  @Get('meal-plans/:id/members')
  assignedMembers(@Param('id') id: string, @CurrentStaff() actor: Staff, @Query('cursor') cursor?: string, @Query('memberId') memberId?: string) {
    return this.findAssignments(actor, cursor, memberId, id);
  }

  @Get('members/:id/meal-plans')
  memberPlans(@Param('id') id: string, @CurrentStaff() actor: Staff, @Query('cursor') cursor?: string) {
    return this.findAssignments(actor, cursor, id);
  }

  private async findAssignments(actor: Staff, cursor?: string, memberId?: string, planId?: string) {
    if (actor.role === 'trainer') {
      if (!memberId) throw new BadRequestException('Select an assigned member');
      const member = await this.db.collection('members').doc(identifier(memberId)).get();
      if (member.get('trainerId') !== actor.uid) throw new NotFoundException('Member not found');
    }
    let query: FirebaseFirestore.Query = this.assignments;
    if (memberId) query = query.where('memberId', '==', identifier(memberId));
    if (planId) query = query.where('planId', '==', identifier(planId));
    return page(query, cursor);
  }

  @Patch('meal-plan-assignments/:id')
  @Roles('administrator', 'trainer')
  updateAssignment(@Param('id') id: string, @Body() input: AssignmentPatch, @CurrentStaff() actor: Staff) {
    return this.changeAssignment(id, actor, input);
  }

  @Delete('meal-plan-assignments/:id')
  @Roles('administrator', 'trainer')
  endAssignment(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    return this.changeAssignment(id, actor);
  }

  private async changeAssignment(id: string, actor: Staff, input?: AssignmentPatch) {
    const ref = this.assignments.doc(identifier(id));
    await this.db.runTransaction(async (transaction) => {
      const current = (await transaction.get(ref)).data();
      if (!current) throw new NotFoundException('Meal assignment not found');
      const member = await transaction.get(this.db.collection('members').doc(current.memberId));
      if (!member.exists || (actor.role === 'trainer' && member.get('trainerId') !== actor.uid)) throw new NotFoundException('Member not found');
      if (current.isEnded) {
        if (input) throw new ConflictException('Ended assignments cannot be edited');
        return;
      }
      const stamp = FieldValue.serverTimestamp();
      const changes: DocumentData = {};
      if (input) {
        if (typeof input.notes === 'string') changes.notes = input.notes.trim();
        if (input.useLatestVersion) throw new BadRequestException('Review and replace the assignment to apply a new version');
        transaction.update(ref, { ...changes, updatedAt: stamp, updatedBy: actor.uid });
      } else {
        transaction.update(ref, { isEnded: true, endedAt: stamp, endedBy: actor.uid });
      }
      this.audit(transaction, actor, id, input ? 'updateAssignment' : 'endAssignment', { fields: Object.keys(changes) });
    });
    return { success: true, data: { ...(await ref.get()).data(), id } };
  }

  private audit(transaction: Transaction, actor: Staff, id: string, action: string, changes: DocumentData) {
    transaction.create(this.db.collection('auditLogs').doc(), {
      userId: actor.uid, action, entityType: 'mealPlanAssignment', entityId: id, timestamp: FieldValue.serverTimestamp(), changes,
    });
  }
}
