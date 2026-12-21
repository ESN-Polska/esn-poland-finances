import { Injectable, Injector, inject } from '@angular/core';
import {
  HttpInterceptor,
  HttpRequest,
  HttpHandler,
  HttpEvent,
  HttpErrorResponse
} from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { AppService } from './app.service';

@Injectable()
export class AuthInterceptor implements HttpInterceptor {
  private injector = inject(Injector);

  intercept(req: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
    // Ignore static asset requests like i18n JSON files
    if (req.url.includes('/assets/') || req.url.endsWith('.json')) {
      return next.handle(req);
    }

    return next.handle(req).pipe(
      catchError((error: HttpErrorResponse) => {
        if (error.status === 401 || error.status === 403) {
          try {
            const appService = this.injector.get(AppService);
            const actor = appService.realUser || appService.currentUser;
            const rawMsg = String(error?.error?.message || error?.message || '').toLowerCase();
            const isSuspended =
              rawMsg.includes('suspended') ||
              appService.isUserBlocked(actor, appService.configurations);
            const isAuthorizerDenyPayload =
              error?.error &&
              typeof error.error === 'object' &&
              !Array.isArray(error.error) &&
              Object.keys(error.error).length === 1 &&
              typeof error.error.message === 'string';
            const isAuthRevoked =
              error.status === 403 &&
              isAuthorizerDenyPayload &&
              (rawMsg === 'forbidden' || rawMsg === 'unauthorized');
            if (
              (error.status === 401 ||
                (error.status === 403 &&
                  (isAuthRevoked ||
                    isSuspended ||
                    (appService.configurations?.appLocked && !actor?.isAdministrator)))) &&
              appService.isAuthenticated
            ) {
              if (isSuspended) {
                appService.logout('suspended');
              } else {
                const isLocked = Boolean(
                  !isAuthRevoked && (appService.configurations?.appLocked || rawMsg.includes('locked'))
                );
                appService.logout(isLocked ? 'lock' : false);
              }
            }
          } catch {
            // Guard against DI resolution issues
          }
        }
        return throwError(() => error);
      })
    );
  }
}
