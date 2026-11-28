// Global exception filter (fix round 8, D5): the round-7 live re-check saw
// a red «تعذّر الاتصال بالخادم» banner once with no deploy running, and the
// server had NO record of what failed — Nest's default handler logs 500s
// only through its own logger, with no request path/method attached, and
// nothing at all is logged for unhandled rejections. This filter logs
// every 5xx with method + URL + stack (so the next intermittent 500 can
// be traced in the Railway logs), and passes the response through
// unchanged (HttpException bodies keep their exact shape).
import {
  ExceptionFilter, Catch, ArgumentsHost, HttpException,
} from '@nestjs/common';

@Catch()
export class LoggingExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse();
    const req = ctx.getRequest();
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    if (status >= 500) {
      // eslint-disable-next-line no-console
      console.error(
        `[http-500] ${req.method} ${req.url}`,
        exception instanceof Error ? (exception.stack ?? exception.message) : exception,
      );
    }
    const body = exception instanceof HttpException
      ? exception.getResponse()
      : { statusCode: 500, message: 'Internal server error' };
    res.status(status).json(
      typeof body === 'object' && body !== null
        ? body
        : { statusCode: status, message: body },
    );
  }
}
