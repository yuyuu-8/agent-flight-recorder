import { InjectionToken } from '@angular/core';

/** True in the static build that shows made-up sessions and has no server behind it. */
export const DEMO = new InjectionToken<boolean>('demo', { providedIn: 'root', factory: () => false });
