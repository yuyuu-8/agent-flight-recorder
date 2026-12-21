import { provideHttpClient, withFetch, withInterceptors } from '@angular/common/http';
import { ApplicationConfig, provideBrowserGlobalErrorListeners, signal } from '@angular/core';
import { provideRouter, withComponentInputBinding, withHashLocation } from '@angular/router';
import { Subject } from 'rxjs';

import { routes } from './app.routes';
import { DEMO } from './demo/demo';
import { demoBackend } from './demo/demo-backend';
import { Live } from './live';

/** Replaces `app.config.ts` in the `demo` build: saved answers instead of a server, and routes kept in the URL hash. */
export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(withFetch(), withInterceptors([demoBackend])),
    provideRouter(routes, withComponentInputBinding(), withHashLocation()),
    { provide: DEMO, useValue: true },
    { provide: Live, useValue: { sessionUpdated: new Subject<string>(), connected: signal(false) } },
  ],
};
