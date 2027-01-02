import type { PluginInstallProgress, PluginInstallRequestId } from '@deepseek-ai/dsh-plugin-manager/types'

/** One public QingClaw video entry normalized from the official Feed v1 response. */
export interface WorkbenchVideo {
  readonly id: string
  readonly title: string
  readonly coverUrl?: string
  readonly duration?: string
  readonly publishedAt?: string
  readonly courseTitle?: string
  readonly watchUrl: string
}

/** One public QingClaw course entry normalized from the official Feed v1 response. */
export interface WorkbenchCourse {
  readonly id: string
  readonly title: string
  readonly coverUrl?: string
  readonly lessonCount: number
  readonly courseUrl: string
}

/** Official Feed v1 fields after the Host has validated and normalized them. */
export interface WorkbenchFeed {
  readonly schemaVersion: 1
  readonly revision: string
  readonly updatedAt?: string
  readonly latestVideos: readonly WorkbenchVideo[]
  readonly featuredCourses: readonly WorkbenchCourse[]
  readonly links: {
    readonly allCourses: string
  }
}

/** Where the Host obtained the returned view of the official feed. */
export type WorkbenchFeedSource = 'network' | 'cache' | 'last-good'

/** Feed value and freshness metadata returned to the browser. */
export interface WorkbenchFeedResult {
  readonly feed: WorkbenchFeed
  readonly source: WorkbenchFeedSource
  readonly stale: boolean
}


/** QingClaw model entitlement projected for professional-plugin gates. */
export interface ProEntitlement {
  readonly active: boolean
  readonly plan: string | null
  readonly endsAt: string | null
}

/** One related-resource card a release declares, resolved into a title and cover when it is published. */
export interface WorkbenchLink {
  readonly url: string
  readonly title: string
  readonly image?: string
}

/** One published QingClaw plugin the desktop can install, adapted to the Cordis bundle protocol. */
export interface WorkbenchCatalogEntry {
  readonly packageName: string
  readonly version: string
  /** True when only the invited account can see this exact version. */
  readonly preview?: true
  /** Runtime range from the manifest of this exact catalog release. */
  readonly engines?: { readonly dsh: string }
  /** Present when the current profile cannot install the listed release on its running DSH version. */
  readonly candidateIncompatible?: WorkbenchIncompatibleVersion
  /** Main panel this release opens; absent when it registers its entry point elsewhere. */
  readonly panelId?: string
  readonly title: string
  readonly description: string
  readonly author: string
  readonly category: string
  readonly registry: string
  /** First preview image, kept for catalogs and clients that predate `previews`. */
  readonly previewUrl?: string
  /** Sidebar and card logo declared by the workbench manifest. */
  readonly iconUrl?: string
  /** Every preview image the workbench manifest declares, in display order. */
  readonly previews?: readonly string[]
  /** Related resources the release links to, shown as cards on the product page. */
  readonly links?: readonly WorkbenchLink[]
  readonly repositoryUrl?: string
}

/** What the Host reported for a workbench installation the browser requested. */
export interface WorkbenchInstallResult {
  readonly application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  /** Why the installation ended without applying, when the Host reported a reason. */
  readonly diagnostic?: string
  /** Versions involved when the Host rejects the plugin's compatibility requirements. */
  readonly incompatible?: WorkbenchIncompatibleVersion
}

/** Plugin version and the running DSH version that rejected it. */
export interface WorkbenchIncompatibleVersion {
  readonly version: string
  readonly runtimeVersion: string
  /** Declared runtime range, when the rejected requirements share one range. */
  readonly requiredRange?: string
  /** The running version is below every supported version in the declared range. */
  readonly clientTooOld?: true
}

/** The operation one workbench row is running, and the stage it reached. */
export interface WorkbenchPendingOperation {
  readonly kind: 'install' | 'update' | 'uninstall' | 'toggle'
  /** Queue wait, preflight, package installation, or activation on the Host. */
  readonly phase: 'queued' | 'preparing' | 'running' | 'applying' | 'cancelling'
  /** Current archive downloads, including dependencies shared by a batch. */
  readonly download?: NonNullable<PluginInstallProgress['download']>
}

/** One installation the Host still runs, for clients that mount while it is in flight. */
export interface WorkbenchActiveInstall {
  readonly name: string
  readonly version: string
  readonly kind: 'install' | 'update'
  readonly phase: WorkbenchPendingOperation['phase']
  readonly download?: NonNullable<WorkbenchPendingOperation['download']>
  readonly requestId: PluginInstallRequestId
}

/** Entries may be shown offline. New installation requires a successful refresh. */
export interface WorkbenchCatalogResult {
  readonly entries: WorkbenchCatalogEntry[]
  readonly stale: boolean
}

export type { SkillChange, SkillChangeResult, WorkbenchSkill } from '@qinglion/dsh-qingclaw-skills/types'
