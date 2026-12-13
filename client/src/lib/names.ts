import { DEFAULT_SPACE, SPACE_RE } from '@ofs/core';

export const BACKGROUND_SYNC_PREFIX = 'ofs-sync:';

export function lockName(space: string): string {
  return `ofs-sync:${space}`;
}

/** The space comes from `?space=`; anything invalid falls back to the default. */
export function spaceFromUrl(href: string): string {
  const space = new URL(href).searchParams.get('space')?.toLowerCase() ?? '';
  return SPACE_RE.test(space) ? space : DEFAULT_SPACE;
}
