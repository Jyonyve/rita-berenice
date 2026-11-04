import { credentialStore } from '../store/credentialStore.js';
import { hasModelRoute } from '@rita-berenice/shared/util';
import type { AiModelInfo, ApiKeyType } from '@rita-berenice/shared/domain';

/**
 * Pre-flight check: can this user reach the recap model on any route?
 *
 * Both recap job services used to enqueue first and discover the missing credential only when the
 * worker called the provider. Every attempt then died at `requireUserKey` *after* writing its
 * background-job and pending-window rows, which is how one un-routable model turned a single chat
 * turn into repeated failed jobs and pending rows.
 *
 * This runs before any row is written, so an un-routable model costs one cheap credential read per
 * finalized turn instead of a durable row and a provider call per attempt. It is intentionally a
 * boolean rather than a resolved route: the actual route is chosen inside `llmService`, where the
 * credentials are read, so there is exactly one place that decides how the model is reached.
 *
 * It reports credential *presence* only. It does not and cannot verify that a remote key is valid -
 * only the provider can do that, by rejecting it.
 */
export const userHasModelRoute = async (userId: string, modelInfo: AiModelInfo): Promise<boolean> => {
  const userApiKeys = await credentialStore.getDecryptedUserApiKeys(userId);
  const configuredKeyTypes = (Object.keys(userApiKeys) as ApiKeyType[]).filter((keyType) =>
    Boolean(userApiKeys[keyType]),
  );
  return hasModelRoute(modelInfo, configuredKeyTypes);
};
