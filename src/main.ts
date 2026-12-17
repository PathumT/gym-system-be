import 'reflect-metadata';
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { FirestoreUnavailable } from './settings/gym-settings.service';
import { AppModule } from './app.module';

@Catch()
class ApiErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const statusCode = error instanceof HttpException ? error.getStatus() : 500;
    const payload = error instanceof HttpException ? error.getResponse() : undefined;
    const detail = typeof payload === 'object' && 'message' in payload ? payload.message : payload;
    if (error instanceof FirestoreUnavailable) Logger.error(error.message);
    else if (statusCode >= 500) Logger.error(error instanceof Error ? error.name : 'Unknown API error');
    host.switchToHttp().getResponse().status(statusCode).json({
      success: false,
      message: statusCode >= 500 && !(error instanceof FirestoreUnavailable) ? 'Internal server error' : typeof detail === 'string' ? detail : 'Validation failed',
      errors: statusCode < 500 && Array.isArray(detail) ? detail : [],
      statusCode,
    });
  }
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { abortOnError: false });
  const config = app.get(ConfigService);
  const production = config.get('NODE_ENV') === 'production';
  const origin = new URL(config.get('FRONTEND_URL', 'http://localhost:5173'));
  const port = Number(config.get('PORT', '4000'));
  const expiryDays = Number(config.get('MEMBERSHIP_EXPIRY_WARNING_DAYS', '7'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  if (!Number.isInteger(expiryDays) || expiryDays < 0 || expiryDays > 365) {
    throw new Error('Invalid MEMBERSHIP_EXPIRY_WARNING_DAYS');
  }
  new Intl.DateTimeFormat('en', { timeZone: config.get('APP_TIMEZONE', 'Asia/Colombo') });
  new Intl.NumberFormat('en', { style: 'currency', currency: config.get('APP_CURRENCY', 'LKR') });
  if (!['http:', 'https:'].includes(origin.protocol) || (production && origin.protocol !== 'https:')) {
    throw new Error('Invalid FRONTEND_URL');
  }
  app.setGlobalPrefix(config.get('API_PREFIX', 'api/v1'));
  app.use(helmet());
  const origins = [origin.origin];
  if (!production && ['localhost', '127.0.0.1'].includes(origin.hostname)) {
    const alias = new URL(origin);
    alias.hostname = origin.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
    origins.push(alias.origin);
  }
  app.enableCors({ origin: origins, allowedHeaders: ['Content-Type', 'Idempotency-Key'] });
  app.use((request: { method: string; headers: { origin?: string } }, response: { status(code: number): { json(body: object): void } }, next: () => void) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.headers.origin && !origins.includes(request.headers.origin)) {
      response.status(403).json({ success: false, message: 'Request origin is not allowed', errors: [], statusCode: 403 });
      return;
    }
    next();
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new ApiErrors());
  if (!production) {
    const options = new DocumentBuilder().setTitle('FitCore API').setVersion('1').build();
    SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, options));
  }
  await app.listen(port, '127.0.0.1');
}

void bootstrap().catch(() => {
  Logger.error('FitCore startup failed. Check the environment configuration.');
  process.exitCode = 1;
});
