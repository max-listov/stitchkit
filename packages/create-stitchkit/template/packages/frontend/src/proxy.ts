import type { NextRequest, NextResponse } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { routing } from './i18n/routing';

const localized = createMiddleware(routing);

/** Runs before every page: the language is decided here, and access can be. */
export default function proxy(request: NextRequest): NextResponse {
  return localized(request);
}

export const config = { matcher: ['/', '/(en|de)/:path*'] };
