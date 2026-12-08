import { Routes } from '@angular/router';

export const routes: Routes = [
  { path: '', loadComponent: () => import('./sessions/sessions-page').then((m) => m.SessionsPage), title: 'Sessions · Agent Flight Recorder' },
  { path: 's/:id', loadComponent: () => import('./session/session-page').then((m) => m.SessionPage), title: 'Session · Agent Flight Recorder' },
  { path: 'search', loadComponent: () => import('./search/search-page').then((m) => m.SearchPage), title: 'Search · Agent Flight Recorder' },
  { path: 'compare', loadComponent: () => import('./compare/compare-page').then((m) => m.ComparePage), title: 'Compare · Agent Flight Recorder' },
  { path: '**', redirectTo: '' },
];
