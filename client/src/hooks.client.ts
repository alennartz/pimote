import { version } from '$app/env';
import type { HandleClientError } from '@sveltejs/kit/hooks';
import { recordBrowserError } from './lib/browser-error-report.js';

export const handleError: HandleClientError = ({ kind, error, event }) => {
  const status = kind === 'unknown' ? 500 : error.status;
  if (status >= 500) {
    try {
      recordBrowserError({ error: kind === 'unknown' ? error : error.message, status, route: event.route.id, version });
    } catch {
      // A failed report must not interrupt the framework's error handling.
    }
  }
  console.error(error);
};
