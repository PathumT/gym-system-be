import { readImage } from '../firebase/private-images.service';
import { CallHandler, ExecutionContext, Inject, Injectable, NestInterceptor, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Observable } from 'rxjs';
import { FIREBASE, FirebaseServices } from '../firebase/firebase.module';

export class FirestoreUnavailable extends ServiceUnavailableException {
  constructor(error: unknown) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 5) {
      super('Firestore could not find the (default) database. Check FIREBASE_PROJECT_ID and create the default Firestore database in Native mode if missing.', { cause: error });
      return;
    }
    const details = error instanceof Error && 'details' in error ? String(error.details) : '';
    const disabled = code === 7 && /has not been used|SERVICE_DISABLED|is disabled/i.test(details);
    const message = disabled
      ? 'The Cloud Firestore API is disabled for the backend Firebase project. Enable it to use cloud gym data.'
      : code === 7 || code === 16
        ? 'Firestore rejected the connection. Check the Firebase project and backend service account permissions.'
        : 'Firestore is unavailable. Check that the database or local Firebase emulator is running.';
    super(message, { cause: error });
  }
}

@Injectable()
export class GymSettingsService {
  private readonly context = new AsyncLocalStorage<Readonly<Record<string, unknown>>>();
  private cached?: { expires: number; values: Readonly<Record<string, unknown>> };
  private pending?: Promise<Readonly<Record<string, unknown>>>;

  constructor(@Inject(FIREBASE) private readonly firebase: FirebaseServices, private readonly config: ConfigService) {}

  defaults() {
    return {
      gymName: this.config.get('APP_NAME', 'FitCore'), currency: this.config.get('APP_CURRENCY', 'LKR'),
      timeZone: this.config.get('APP_TIMEZONE', 'Asia/Colombo'), taxEnabled: false, taxBasisPoints: 0,
      lowStockThreshold: Number(this.config.get('LOW_STOCK_THRESHOLD', 5)),
      expiryWarningDays: Number(this.config.get('MEMBERSHIP_EXPIRY_WARNING_DAYS', 7)),
      defaultTheme: 'dark', dateFormat: 'yyyy-MM-dd', receiptLayout: 'a4', notificationsEnabled: true,
      requireActiveMembership: true, allowMembershipGrace: false, defaultRegistrationFeeMinor: 0,
      receiptPrefix: 'GYM-REC-', invoicePrefix: 'GYM-INV-',
      fitnessGoals: ['Weight loss', 'Muscle gain', 'Strength improvement', 'General fitness', 'Endurance improvement', 'Weight maintenance', 'Bodybuilding'],
    };
  }

  get<T>(key: keyof ReturnType<GymSettingsService['defaults']> | string, fallback: T): T {
    const value = this.context.getStore()?.[key];
    return (value ?? fallback) as T;
  }

  async load(): Promise<Readonly<Record<string, unknown>>> {
    if (this.cached && this.cached.expires > Date.now()) return this.cached.values;
    if (this.pending) return this.pending;
    this.pending = this.firebase.db.doc('settings/gym').get().then((doc) => {
      const values = { ...this.defaults(), ...doc.data() };
      this.cached = { values, expires: Date.now() + 15_000 };
      return values;
    }, (error: unknown) => { throw new FirestoreUnavailable(error); }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  invalidate() { this.cached = undefined; }

  async logo() {
    const path = this.get('imagePath', '');
    if (!path.startsWith('gym-logo/gym/')) return undefined;
    return readImage(this.firebase, path).catch(() => undefined);
  }

  within<T>(values: Readonly<Record<string, unknown>>, callback: () => T) {
    return this.context.run(values, callback);
  }
}

@Injectable()
export class GymSettingsInterceptor implements NestInterceptor {
  constructor(private readonly settings: GymSettingsService) {}

  async intercept(_context: ExecutionContext, next: CallHandler) {
    const values = await this.settings.load();
    return new Observable((subscriber) => this.settings.within(values, () => next.handle().subscribe(subscriber)));
  }
}
