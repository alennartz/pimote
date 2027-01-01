import { realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function openStores(root, stage, extraPaths = []) {
  const { HOME, PIMOTE_UPGRADE_TMP, XDG_STATE_HOME, XDG_CONFIG_HOME } = process.env;
  if (!PIMOTE_UPGRADE_TMP || HOME !== PIMOTE_UPGRADE_TMP || !isAbsolute(HOME) || !XDG_STATE_HOME || !XDG_CONFIG_HOME) {
    throw new Error('Missing isolated upgrade environment');
  }
  const scratch = await realpath(HOME);
  const state = join(XDG_STATE_HOME, 'pimote');
  const config = join(XDG_CONFIG_HOME, 'pimote', 'config.json');
  if (scratch === userInfo().homedir || scratch === sep || !['before', 'after'].includes(stage)) {
    throw new Error('Invalid upgrade environment');
  }
  for (const path of [state, config, ...extraPaths]) {
    if (!isAbsolute(path) || !(await realpath(path)).startsWith(scratch + sep)) {
      throw new Error('Expected a scratch path');
    }
  }

  const source = (name) => import(pathToFileURL(resolve(root, 'server/dist', `${name}.js`)).href);
  const before = stage === 'before';
  const paths = await source('paths');
  if (paths.PIMOTE_STATE_DIR !== state || paths.PIMOTE_CONFIG_PATH !== config) {
    throw new Error('Unexpected store location');
  }
  const { UserProfiles } = await source('user-profiles');
  const { FileAppStore } = await source('apps/store');
  const { ProfileStore } = await source('federation/profile-store');
  const { FileStaticHostStore } = await source('static-host/store');
  const { bootstrapFileDownloads } = await source('file-download/bootstrap');
  const { manager: downloads } = await bootstrapFileDownloads({ storeDir: paths.PIMOTE_FILE_DOWNLOAD_DIR, validSessionIds: null, validConversationIds: null });
  const metadata = before
    ? new (await source('session-metadata')).FileSessionMetadataStore(paths.PIMOTE_SESSION_METADATA_PATH)
    : new (await source('conversation-metadata')).FileConversationMetadataStore(paths.PIMOTE_CONVERSATION_METADATA_PATH);
  const federationPath = join(state, 'federation-profiles.json');
  const federation = new ProfileStore(federationPath);
  const profiles = new UserProfiles(paths.PIMOTE_USER_PROFILES_PATH);
  await Promise.all([profiles.load(), metadata.initialize(), federation.ready]);
  return {
    source,
    paths,
    profiles,
    metadata,
    federation,
    federationPath,
    apps: new FileAppStore(paths.PIMOTE_APPS_PATH),
    reports: new FileStaticHostStore(paths.PIMOTE_STATIC_HOST_DIR),
    downloads,
  };
}
