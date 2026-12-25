/**
 * Verification of a manually created GitHub Bot. A plain `gh` login cannot prove that an App installation reaches the
 * watched repository, so the request carries the App private key and Bots checks the installation with a short-lived App
 * JWT over the App REST client: the App must be installed on the watched repository, and the installation must belong to
 * that App and match the supplied ids. It never goes through `gh`, and neither the key nor a token is ever returned.
 */
import { sameName } from '../../infra/text.ts'
import type { GithubApp } from './app.ts'
import { APP_LOGIN, GithubBotError } from '../store.ts'

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** What a manual Bot creation supplies for verification: the App id, the installation id, the App private key and the login it claims. */
export interface ManualAppIdentity { appId: string; installationId: string; privateKey: string; appLogin?: string }
/** The identity GitHub confirmed: the App bot login derived from the App's slug, and the ids as GitHub reports them. */
export interface VerifiedApp { appLogin: string; appId: string; installationId: string }

function fail(message: string): never { throw new GithubBotError('validation', message) }

/**
 * Verifies a manual Bot's App identity against `repository`, returning the identity GitHub confirmed.
 * @throws GithubBotError with code `validation` when the request is incomplete or GitHub does not confirm it, and the
 * App client's own error when the call itself fails, so nothing is created on any failure.
 */
export async function verifyManualApp(app: GithubApp, repository: string, identity: ManualAppIdentity): Promise<VerifiedApp> {
  if (!REPOSITORY.test(repository)) fail('repository must be written owner/name')
  if (!identity.privateKey.trim()) fail('A manual Bot needs the App private key to be verified')
  if (!/^\d+$/.test(identity.appId) || !/^\d+$/.test(identity.installationId)) fail('The App id and installation id must be numeric')
  const creds = { appId: identity.appId, privateKey: identity.privateKey }
  const installed = await app.repositoryInstallation(creds, repository)
  if (!installed) fail(`The App is not installed on ${repository}`)
  if (String(installed.id) !== identity.installationId || String(installed.app_id) !== identity.appId)
    fail('The installation on the repository does not match the supplied App id and installation id')
  const own = await app.installation(creds, identity.installationId)
  if (!own) fail('The installation does not belong to this App')
  const appLogin = `${own.app_slug}[bot]`
  if (!APP_LOGIN.test(appLogin)) fail(`The App slug ${own.app_slug} cannot be a Policy bot login`)
  if (identity.appLogin !== undefined && !sameName(identity.appLogin, appLogin)) fail(`The App's bot login is ${appLogin}`)
  return { appLogin, appId: String(own.app_id), installationId: String(own.id) }
}
