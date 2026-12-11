import { CallHandler, ExecutionContext, HttpException, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { finalize, tap } from 'rxjs';

@Injectable()
export class RequestLogInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler) {
    const http = context.switchToHttp();
    const request = http.getRequest<{ method: string; route?: { path?: string } }>();
    const response = http.getResponse<{ statusCode: number }>();
    const start = performance.now();
    let failureStatus: number | undefined;
    return next.handle().pipe(
      tap({ error: (error: unknown) => { failureStatus = error instanceof HttpException ? error.getStatus() : 500; } }),
      finalize(() => {
        const duration = Math.round(performance.now() - start);
        this.logger.log(`${request.method} ${request.route?.path ?? 'unmatched'} ${failureStatus ?? response.statusCode} ${duration} ms`);
      }),
    );
  }
}
