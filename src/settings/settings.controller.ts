import { BadRequestException, Body, ConflictException, Controller, Get, Inject, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUrl, Length, Matches, Max, Min } from 'class-validator';
import { FieldValue } from 'firebase-admin/firestore';
import { CurrentStaff, Roles, Staff } from '../auth/auth';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';
import { GymSettingsService } from './gym-settings.service';

class SettingsPatch {
  @IsOptional() @IsString() @Length(1, 120) @Matches(/\S/) gymName?: string;
  @IsOptional() @IsString() @Length(0, 100) businessRegistration?: string;
  @IsOptional() @IsString() @Length(0, 400) address?: string;
  @IsOptional() @IsString() @Length(0, 40) phone?: string;
  @IsOptional() @IsEmail() @Length(3, 254) email?: string | null;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) website?: string | null;
  @IsOptional() @IsString() @Length(0, 300) openingHours?: string;
  @IsOptional() @Matches(/^[A-Z]{3}$/) currency?: string;
  @IsOptional() @IsString() @Length(0, 12) currencySymbol?: string;
  @IsOptional() @IsInt() @Min(0) @Max(100_000_000) defaultRegistrationFeeMinor?: number;
  @IsOptional() @IsBoolean() taxEnabled?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(10_000) taxBasisPoints?: number;
  @IsOptional() @Matches(/^[A-Z][A-Z0-9-]{1,20}-$/) receiptPrefix?: string;
  @IsOptional() @Matches(/^[A-Z][A-Z0-9-]{1,20}-$/) invoicePrefix?: string;
  @IsOptional() @IsString() @Length(1, 100) timeZone?: string;
  @IsOptional() @IsIn(['yyyy-MM-dd', 'dd/MM/yyyy', 'MM/dd/yyyy']) dateFormat?: string;
  @IsOptional() @IsIn(['dark', 'light']) defaultTheme?: string;
  @IsOptional() @IsInt() @Min(0) @Max(365) expiryWarningDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) lowStockThreshold?: number;
  @IsOptional() @IsBoolean() requireActiveMembership?: boolean;
  @IsOptional() @IsBoolean() allowMembershipGrace?: boolean;
  @IsOptional() @IsBoolean() notificationsEnabled?: boolean;
  @IsOptional() @IsString() @Length(0, 500) receiptFooter?: string;
  @IsOptional() @IsString() @Length(0, 1000) receiptTerms?: string;
  @IsOptional() @IsIn(['a4', 'thermal']) receiptLayout?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(40) @ArrayUnique()
  @IsString({ each: true }) @Length(1, 100, { each: true }) @Matches(/\S/, { each: true }) fitnessGoals?: string[];
}

@ApiTags('Settings')
@ApiBearerAuth()
@Controller('settings')
export class SettingsController {
  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly settings: GymSettingsService) {}

  @Get()
  async get() {
    const { updatedBy, updatedAt, imagePath, ...values } = await this.settings.load();
    return { success: true, data: { ...values, hasLogo: Boolean(imagePath) } };
  }

  @Patch()
  @Roles('administrator')
  async edit(@Body() input: SettingsPatch, @CurrentStaff() actor: Staff) {
    if (input.timeZone) {
      try { new Intl.DateTimeFormat('en', { timeZone: input.timeZone }); } catch {
        throw new BadRequestException('Enter a valid IANA time zone');
      }
    }
    const values = Object.fromEntries(Object.entries(input).filter(([field, value]) =>
      value !== undefined && (value !== null || field === 'website' || field === 'email'),
    ).map(([field, value]) => [field, typeof value === 'string' ? value.trim() : value]));
    const { db } = this.firebase;
    const ref = db.doc('settings/gym');
    await db.runTransaction(async (transaction) => {
      const current = await transaction.get(ref);
      if (values.currency && values.currency !== (current.get('currency') ?? this.settings.defaults().currency)) {
        if (!Intl.supportedValuesOf('currency').includes(values.currency)) throw new BadRequestException('Use a valid ISO currency code');
        const data = await Promise.all(['memberships', 'sales', 'products', 'membershipPlans']
          .map((collection) => transaction.get(db.collection(collection).limit(1))));
        if (data.some((snapshot) => !snapshot.empty)) throw new ConflictException('Currency cannot change after monetary records exist');
      }
      const stamp = FieldValue.serverTimestamp();
      transaction.set(ref, { ...values, updatedAt: stamp, updatedBy: actor.uid }, { merge: true });
      transaction.create(db.collection('auditLogs').doc(), {
        userId: actor.uid, action: 'updateSettings', entityType: 'settings', entityId: 'gym',
        timestamp: stamp, changes: { fields: Object.keys(values) },
      });
    });
    this.settings.invalidate();
    return this.get();
  }
}
