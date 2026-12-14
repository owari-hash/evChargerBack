import type { StoredUser } from './store';

/**
 * Current version of the Terms of Service ("Үйлчилгээний нөхцөл").
 *
 * Bumping this value requires every driver — new and existing — to review
 * and accept the updated terms before performing any further actions.
 */
export const CURRENT_TERMS_VERSION = '2026-12-14';

export function hasAcceptedCurrentTerms(
  user: Pick<StoredUser, 'termsAcceptedVersion' | 'termsAcceptedAt'>,
): boolean {
  return Boolean(user.termsAcceptedVersion || user.termsAcceptedAt);
}
