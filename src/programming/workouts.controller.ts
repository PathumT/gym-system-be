import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Inject,
  NotFoundException, Param, Patch, Post, Query, Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FieldPath, FieldValue, type DocumentData, type Transaction } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { parseLocalDate } from '../common/local-date';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { programId } from './exercises.controller';
import { AssignmentPatch, ProgramAssignmentDto, WorkoutDto, WorkoutPatch } from './workout.dto';
import type { ServerResponse } from 'node:http';
import { programPdf, weekdays } from './program-pdf';

const scheduleCollection = 'workoutSchedules';
const versionCollection = 'workoutScheduleVersions';
const assignmentCollection = 'workoutAssignments';

const safeId = (id: string) => {
  if (typeof id !== 'string' || !programId.test(id)) throw new BadRequestException('Invalid workout identifier');
  return id;
};

@ApiTags('Workout schedules and assignments')
@ApiBearerAuth()
@Roles('administrator', 'trainer', 'receptionist')
@Controller()
export class WorkoutsController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  private get db() { return this.firebase.db; }

  private schedule(id: string) { return this.db.collection(scheduleCollection).doc(safeId(id)); }
  private assignment(id: string) { return this.db.collection(assignmentCollection).doc(safeId(id)); }

  async page(query: FirebaseFirestore.Query, cursor?: string) {
    const limit = 20;
    let ordered = query.orderBy(FieldPath.documentId());
    if (cursor !== undefined) ordered = ordered.startAfter(safeId(cursor));
    const { docs } = await ordered.limit(limit + 1).get();
    const items = docs.slice(0, limit);
    const hasMore = docs.length > limit;
    return { success: true, data: items.map((doc) => ({ ...doc.data(), id: doc.id })),
      pagination: { limit, hasMore, nextCursor: hasMore ? items.at(-1)?.id : null } };
  }

  @Get('workout-schedules')
  list(@Query('cursor') cursor?: string, @Query('active') active?: string) {
    if (active !== undefined && !['true', 'false'].includes(active)) throw new BadRequestException('Invalid status filter');
    let query: FirebaseFirestore.Query = this.db.collection(scheduleCollection);
    if (active !== undefined) query = query.where('isActive', '==', active === 'true');
    return this.page(query, cursor);
  }

  @Get('workout-schedules/:id')
  async get(@Param('id') id: string, @Query('versionId') versionId?: string) {
    const doc = await this.schedule(id).get();
    if (!doc.exists) throw new NotFoundException('Workout schedule not found');
    const version = await this.db.collection(versionCollection).doc(safeId(versionId ?? doc.get('currentVersionId'))).get();
    if (!version.exists || version.get('scheduleId') !== id) throw new NotFoundException('Workout version not found');
    return { success: true, data: {
      ...doc.data(), ...version.data(), createdBy: doc.get('createdBy'),
      currentVersionId: doc.get('currentVersionId'), id, versionId: version.id,
    } };
  }

  @Get('workout-schedules/:id/versions')
  versions(@Param('id') id: string, @Query('cursor') cursor?: string) {
    return this.page(this.db.collection(versionCollection).where('scheduleId', '==', safeId(id)), cursor);
  }

  @Get('workout-schedules/:id/pdf')
  async pdf(@Param('id') id: string, @Query('versionId') versionId: string | undefined, @Res() response: ServerResponse) {
    const { data } = await this.get(id, versionId);
    const workout = data as unknown as WorkoutDto & { versionNumber: number };
    const summary = `${workout.difficulty} · ${workout.weeks} weeks · ${workout.sessionMinutes} minutes per session · Version ${workout.versionNumber}\n${workout.description ?? ''}`;
    const sections = workout.days.map(({ weekday, rest, exercises }) => ({
      title: weekdays[weekday - 1],
      lines: rest ? ['Rest day'] : exercises.map((entry, index) =>
        `${index + 1}. ${entry.name} · ${entry.sets} sets · ${entry.type === 'reps' ? `${entry.reps} reps` : `${entry.seconds} seconds`}` +
        (entry.weightKg != null ? ` · ${entry.weightKg} kg` : '') + ` · ${entry.restSeconds}s rest` +
        (entry.instructions ? `\n${entry.instructions}` : '')),
    }));
    programPdf(response, 'workout', workout.name, summary, sections);
  }

  @Post('workout-schedules')
  @Roles('administrator', 'trainer')
  create(@Body() input: WorkoutDto, @CurrentStaff() actor: Staff) { return this.save(input, actor); }

  @Patch('workout-schedules/:id')
  @Roles('administrator', 'trainer')
  edit(@Param('id') id: string, @Body() input: WorkoutPatch, @CurrentStaff() actor: Staff) { return this.save(input, actor, id); }

  @Delete('workout-schedules/:id')
  @Roles('administrator', 'trainer')
  archive(@Param('id') id: string, @CurrentStaff() actor: Staff) { return this.save({ isActive: false }, actor, id); }

  @Post('workout-schedules/:id/duplicate')
  @Roles('administrator', 'trainer')
  async duplicate(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    const { data } = await this.get(id);
    const { name, description, difficulty, fitnessGoal, weeks, sessionMinutes, days } = data as unknown as WorkoutDto;
    return this.save({ name: `${name.slice(0, 92)} (copy)`, description, difficulty, fitnessGoal, weeks, sessionMinutes, days }, actor);
  }

  private async save(input: Partial<WorkoutDto>, actor: Staff, id?: string) {
    const ref = id ? this.schedule(id) : this.db.collection(scheduleCollection).doc();
    const genres = this.db.collection(versionCollection);
    const version = genres.doc();
    const defined = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    const { isActive, ...draft } = defined;
    await this.db.runTransaction(async (transaction) => {
      const previous = (await transaction.get(ref)).data();
      if (id && !previous) throw new NotFoundException('Workout schedule not found');
      if (previous && actor.role === 'trainer' && previous.createdBy !== actor.uid) {
        throw new ForbiddenException('Only the owner or an administrator can edit this schedule');
      }
      const stamp = FieldValue.serverTimestamp();
      if (previous && !Object.keys(draft).length) {
        if (typeof isActive === 'boolean') transaction.update(ref, { isActive, updatedAt: stamp, updatedBy: actor.uid });
        return;
      }
      const oldVersion = previous ? (await transaction.get(genres.doc(previous.currentVersionId))).data() : undefined;
      const merged = { ...oldVersion, ...draft } as unknown as WorkoutDto;
      const days = await this.validateDays(transaction, merged.days, Boolean(input.days));
      const versionNumber = (previous?.versionNumber ?? 0) + 1;
      const { name, description, difficulty, fitnessGoal, weeks, sessionMinutes } = merged;
      const fields = { name: name.trim(), description: description?.trim() || '', difficulty, fitnessGoal, weeks, sessionMinutes };
      transaction.create(version, {
        ...fields, scheduleId: ref.id, versionNumber, days,
        createdAt: stamp, createdBy: actor.uid,
      });
      transaction.set(ref, {
        ...previous, ...fields, workoutDays: days.filter((day) => !day.rest).length,
        currentVersionId: version.id, versionNumber, isActive: isActive ?? previous?.isActive ?? true,
        ...(previous ? {} : { createdAt: stamp, createdBy: actor.uid }),
        updatedAt: stamp, updatedBy: actor.uid,
      });
    });
    return this.get(ref.id);
  }

  private async validateDays(transaction: Transaction, input: WorkoutDto['days'], validateLibrary: boolean) {
    if (!Array.isArray(input) || input.length !== 7 || !input.some((day) => !day.rest)) {
      throw new BadRequestException('Add at least one workout day to the weekly schedule');
    }
    const ids = [...new Set(input.flatMap((day) => day.exercises.flatMap((item) => item.exerciseId ? [item.exerciseId] : [])))];
    const docs = validateLibrary && ids.length ? await transaction.getAll(...ids.map((id) => this.db.collection('exercises').doc(id))) : [];
    const library = new Map(docs.map((doc) => [doc.id, doc.data()]));
    return [...input].sort((a, b) => a.weekday - b.weekday).map((day) => {
      if (day.rest === Boolean(day.exercises.length)) {
        throw new BadRequestException('Rest days must be empty and workout days need at least one exercise');
      }
      const exercises = day.exercises.map((item, index) => {
        if (item.type === 'reps' ? !item.reps || item.seconds != null : !item.seconds || item.reps != null) {
          throw new BadRequestException('Use repetitions or duration for each exercise');
        }
        const linked = item.exerciseId && validateLibrary ? library.get(item.exerciseId) : undefined;
        if (validateLibrary && item.exerciseId && !linked) throw new NotFoundException('An exercise is missing from the library');
        return {
          exerciseId: item.exerciseId || null, name: linked?.name ?? item.name.trim(), type: item.type,
          sets: item.sets, reps: item.reps ?? null, seconds: item.seconds ?? null, weightKg: item.weightKg ?? null,
          restSeconds: item.restSeconds, instructions: item.instructions?.trim() ?? '', order: index + 1,
        };
      });
      return { weekday: day.weekday, rest: day.rest, exercises };
    });
  }

  private async checkMember(transaction: Transaction, actor: Staff, id: string, requireActive: boolean) {
    const member = this.db.collection('members').doc(safeId(id));
    const memberSnapshot = await transaction.get(member);
    const data = memberSnapshot.data();
    if (!data || (actor.role === 'trainer' && data.trainerId !== actor.uid)) throw new NotFoundException('Member not found');
    if (requireActive && (!data.isActive || data.isDeleted)) throw new ConflictException('Assignments require active members');
    return { ref: member, name: `${data.firstName} ${data.lastName}` };
  }

  @Post('workout-schedules/:id/assign')
  @Roles('administrator', 'trainer')
  async assign(@Param('id') id: string, @Body() input: ProgramAssignmentDto, @CurrentStaff() actor: Staff) {
    parseLocalDate(input.startDate);
    parseLocalDate(input.endDate);
    if (input.endDate <= input.startDate) throw new BadRequestException('End date must follow the start date');
    const schedule = this.schedule(id);
    const collection = this.db.collection(assignmentCollection);
    const refs = input.memberIds.map(() => collection.doc());
    const supplemental = input.supplemental ?? false;
    if (supplemental && input.replace) throw new BadRequestException('Supplemental assignments cannot replace a primary assignment');
    await this.db.runTransaction(async (transaction) => {
      const current = (await transaction.get(schedule)).data();
      if (!current?.isActive) throw new ConflictException('Select an active workout schedule');
      const members = await Promise.all(input.memberIds.map((memberId) => this.checkMember(transaction, actor, memberId, true)));
      const conflicts = await Promise.all(members.map(({ ref }) => transaction.get(collection
        .where('memberId', '==', ref.id).where('isEnded', '==', false)
        .where(supplemental ? 'scheduleId' : 'supplemental', '==', supplemental ? id : false)
        .where('startDate', '<', input.endDate).where('endDate', '>', input.startDate).limit(3))));
      if ((!input.replace && conflicts.some((list) => !list.empty)) || conflicts.some((list) => list.size > 1)) {
        throw new ConflictException('One or more members already have a conflicting workout assignment');
      }
      const stamp = FieldValue.serverTimestamp();
      for (const [index, member] of members.entries()) {
        for (const conflict of conflicts[index].docs) {
          transaction.update(conflict.ref, {
            isEnded: true, endedAt: stamp, endedBy: actor.uid, replacementId: refs[index].id,
          });
        }
        transaction.create(refs[index], {
          memberId: member.ref.id, memberName: member.name,
          scheduleId: id, scheduleName: current.name, versionId: current.currentVersionId,
          versionNumber: current.versionNumber, supplemental, startDate: input.startDate, endDate: input.endDate,
          notes: input.notes?.trim() || '', isEnded: false, createdAt: stamp, createdBy: actor.uid,
        });
        transaction.update(member.ref, { workoutAssignmentRevision: FieldValue.increment(1) });
        this.assignmentAudit(transaction, actor, refs[index].id, 'assign', { scheduleId: id, memberId: member.ref.id });
      }
    });
    return { success: true, data: refs.map(({ id: assignmentId }) => ({ id: assignmentId })) };
  }

  @Get('workout-assignments')
  listAssignments(
    @CurrentStaff() actor: Staff, @Query('cursor') cursor?: string, @Query('memberId') memberId?: string,
  ) { return this.findAssignments(actor, cursor, memberId); }

  @Get('workout-schedules/:id/members')
  scheduleMembers(@Param('id') id: string, @CurrentStaff() actor: Staff, @Query('cursor') cursor?: string, @Query('memberId') memberId?: string) {
    return this.findAssignments(actor, cursor, memberId, id);
  }

  @Get('members/:memberId/workout-schedules')
  memberSchedules(@Param('memberId') memberId: string, @CurrentStaff() actor: Staff, @Query('cursor') cursor?: string) {
    return this.findAssignments(actor, cursor, memberId);
  }

  private async findAssignments(actor: Staff, cursor?: string, memberId?: string, scheduleId?: string) {
    if (actor.role === 'trainer') {
      if (!memberId) throw new BadRequestException('Select an assigned member');
      const member = await this.db.collection('members').doc(safeId(memberId)).get();
      if (member.get('trainerId') !== actor.uid) throw new NotFoundException('Member not found');
    }
    let query: FirebaseFirestore.Query = this.db.collection(assignmentCollection);
    if (memberId) query = query.where('memberId', '==', safeId(memberId));
    if (scheduleId) query = query.where('scheduleId', '==', safeId(scheduleId));
    return this.page(query, cursor);
  }

  @Patch('workout-assignments/:id')
  @Roles('administrator', 'trainer')
  editAssignment(@Param('id') id: string, @Body() input: AssignmentPatch, @CurrentStaff() actor: Staff) {
    return this.mutateAssignment(id, actor, input);
  }

  @Delete('workout-assignments/:id')
  @Roles('administrator', 'trainer')
  endAssignment(@Param('id') id: string, @CurrentStaff() actor: Staff) {
    return this.mutateAssignment(id, actor);
  }

  private async mutateAssignment(id: string, actor: Staff, input?: AssignmentPatch) {
    const ref = this.assignment(id);
    await this.db.runTransaction(async (transaction) => {
      const existing = (await transaction.get(ref)).data();
      if (!existing) throw new NotFoundException('Workout assignment not found');
      await this.checkMember(transaction, actor, existing.memberId, false);
      if (existing.isEnded) {
        if (input) throw new ConflictException('Ended assignments cannot be edited');
        return;
      }
      const changes: DocumentData = {};
      const stamp = FieldValue.serverTimestamp();
      if (input) {
        if (typeof input.notes === 'string') changes.notes = input.notes.trim();
        if (input.useLatestVersion) {
          const schedule = (await transaction.get(this.schedule(existing.scheduleId))).data();
          if (!schedule?.isActive) throw new ConflictException('Workout schedule is archived');
          changes.versionId = schedule.currentVersionId;
          changes.versionNumber = schedule.versionNumber;
          changes.scheduleName = schedule.name;
        }
        transaction.update(ref, { ...changes, updatedAt: stamp, updatedBy: actor.uid });
      } else {
        transaction.update(ref, { isEnded: true, endedAt: stamp, endedBy: actor.uid });
      }
      this.assignmentAudit(transaction, actor, id, input ? 'updateAssignment' : 'endAssignment', { fields: Object.keys(changes) });
    });
    return { success: true, data: { ...(await ref.get()).data(), id } };
  }

  private assignmentAudit(transaction: Transaction, actor: Staff, id: string, action: string, changes: DocumentData) {
    transaction.create(this.db.collection('auditLogs').doc(), {
      userId: actor.uid, action, entityType: 'workoutAssignment', entityId: id,
      timestamp: FieldValue.serverTimestamp(), changes,
    });
  }
}
