import { HarnessError } from '@deepseek-ai/dsh-error'

type PublishFailure =
  | 'PUBLISH_ACCOUNT_CHANGED'
  | 'PUBLISH_AMBIGUOUS_PACKAGE'
  | 'PUBLISH_ARCHIVE_CHANGED'
  | 'PUBLISH_ARCHIVE_TOO_LARGE'
  | 'PUBLISH_GRANT_INVALID'
  | 'PUBLISH_GRANT_REJECTED'
  | 'PUBLISH_GRANT_UNAVAILABLE'
  | 'PUBLISH_INTEGRITY_MISMATCH'
  | 'PUBLISH_INVALID_ARCHIVE'
  | 'PUBLISH_INVALID_MANIFEST'
  | 'PUBLISH_INVALID_REGISTRY'
  | 'PUBLISH_INVALID_REGISTRY_REPLY'
  | 'PUBLISH_INVALID_TAG'
  | 'PUBLISH_OUTCOME_UNKNOWN'
  | 'PUBLISH_PACKAGE_CHANGED'
  | 'PUBLISH_PACKAGE_NOT_FOUND'
  | 'PUBLISH_PERMISSION_DENIED'
  | 'PUBLISH_PRO_REQUIRED'
  | 'PUBLISH_REGISTRY_UNAVAILABLE'
  | 'PUBLISH_SIGN_IN_REQUIRED'
  | 'PUBLISH_VERSION_CONFLICT'
  | 'PUBLISH_WORKSPACE_CHANGED'
  | 'PUBLISH_WORKSPACE_TOO_LARGE'

/** A publishing failure the registry can record without exposing npm request credentials. */
export class QingClawPublishError extends HarnessError {
  constructor(message: string, code: PublishFailure, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'QingClawPublishError'
  }
}
