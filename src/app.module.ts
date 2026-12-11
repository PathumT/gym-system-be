import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthController, StaffGuard } from './auth/auth';
import { FirebaseModule } from './firebase/firebase.module';
import { UsersController } from './users/users.controller';
import { MembersController } from './members/members.controller';
import { MemberPhotoController } from './members/member-photo.controller';
import { MemberHealthController } from './members/member-health.controller';
import { AgeCategoriesController, PaymentCategoriesController } from './categories/categories.controller';
import { MembershipPlansController } from './memberships/membership-plans.controller';
import { MembershipsController } from './memberships/memberships.controller';
import { PaymentsController } from './payments/payments.controller';
import { ExercisesController } from './programming/exercises.controller';
import { WorkoutsController } from './programming/workouts.controller';
import { NutritionController } from './programming/nutrition.controller';
import { InventoryController } from './inventory/inventory.controller';
import { StockService } from './inventory/stock.service';
import { SalesController } from './inventory/sales.controller';
import { AttendanceController } from './attendance/attendance.controller';
import { FitnessProgressController } from './members/fitness-progress.controller';
import { AnalyticsService } from './reports/analytics.service';
import { DashboardController } from './reports/dashboard.controller';
import { ReportsController } from './reports/reports.controller';
import { GymSettingsInterceptor, GymSettingsService } from './settings/gym-settings.service';
import { SettingsController } from './settings/settings.controller';
import { ScheduleModule } from '@nestjs/schedule';
import { NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';
import { AuditController } from './common/audit.controller';
import { MediaController } from './firebase/media.controller';
import { PrivateImages } from './firebase/private-images.service';
import { RequestLogInterceptor } from './common/request-log.interceptor';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    FirebaseModule,
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 180 }]),
  ],
  controllers: [
    AuthController, UsersController, MembersController, MemberPhotoController,
    MemberHealthController, AgeCategoriesController, PaymentCategoriesController, MembershipPlansController, MembershipsController,
    PaymentsController, ExercisesController, WorkoutsController, NutritionController, InventoryController, SalesController, AttendanceController,
    FitnessProgressController, DashboardController, ReportsController, SettingsController, NotificationsController, AuditController, MediaController,
  ],
  providers: [
    StockService,
    AnalyticsService,
    GymSettingsService,
    NotificationsService,
    PrivateImages,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: StaffGuard },
    { provide: APP_INTERCEPTOR, useClass: RequestLogInterceptor },
    { provide: APP_INTERCEPTOR, useClass: GymSettingsInterceptor },
  ],
})
export class AppModule {}
