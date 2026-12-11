import {
  Body, CanActivate, Controller, createParamDecorator, ExecutionContext, ForbiddenException,
  Get, Inject, Injectable, Patch, SetMetadata, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsString, Length, Matches } from 'class-validator';
import { FieldValue } from 'firebase-admin/firestore';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

export const roles = ['administrator', 'receptionist', 'trainer', 'cashier'] as const;
export type Role = typeof roles[number];
export interface Staff {
  uid: string;
  email: string;
  displayName: string;
  role: Role;
}

const ROLE_METADATA = Symbol('Role metadata');
export const Roles = (...allowed: Role[]) => SetMetadata(ROLE_METADATA, allowed);
export const CurrentStaff = createParamDecorator((_, context: ExecutionContext): Staff =>
  context.switchToHttp().getRequest<{ staff: Staff }>().staff,
);

@Injectable()
export class StaffGuard implements CanActivate {
  constructor(
    @Inject(FIREBASE) private readonly firebase: FirebaseServices,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{ headers: { authorization?: string }; staff?: Staff }>();
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('A Firebase ID token is required');
    let uid: string;
    try {
      ({ uid } = await this.firebase.auth.verifyIdToken(token, true));
    } catch {
      throw new UnauthorizedException('The session is invalid or has expired');
    }
    const staff = (await this.firebase.db.collection('users').doc(uid).get()).data();
    if (!staff || staff.isActive !== true || !roles.includes(staff.role)) {
      throw new ForbiddenException('An active staff account is required');
    }
    const allowed = this.reflector.getAllAndOverride<Role[]>(ROLE_METADATA, [context.getHandler(), context.getClass()]);
    if (allowed && !allowed.includes(staff.role)) throw new ForbiddenException('Insufficient permissions');
    request.staff = { uid, role: staff.role, email: staff.email, displayName: staff.displayName };
    return true;
  }
}

class ProfileDto {
  @IsString()
  @Length(1, 100)
  @Matches(/\S/)
  displayName!: string;
}

@ApiTags('Authentication')
@ApiBearerAuth()
@Controller('auth')
export class AuthController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices) {}

  @Get('me')
  me(@CurrentStaff() staff: Staff) {
    return { success: true, data: staff };
  }

  @Patch('me')
  async profile(@Body() input: ProfileDto, @CurrentStaff() staff: Staff) {
    const { db } = this.firebase;
    const displayName = input.displayName.trim();
    const batch = db.batch();
    const stamp = FieldValue.serverTimestamp();
    batch.update(db.collection('users').doc(staff.uid), { displayName, updatedAt: stamp, updatedBy: staff.uid });
    batch.create(db.collection('auditLogs').doc(), {
      userId: staff.uid, action: 'updateProfile', entityType: 'user', entityId: staff.uid,
      timestamp: stamp, changes: { fields: ['displayName'] },
    });
    await batch.commit();
    return { success: true, data: { ...staff, displayName } };
  }
}
