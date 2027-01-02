import { describe, expect, it } from 'vitest'
import { resolveNpmPackageLock, type NpmLockPackage, type NpmPackageLock, type RegistryIndex } from './benchmark-npm-resolution.ts'
import {
  assertDualDshInstallLayout,
  assertRequiredPeerDeclared,
  assertResolutionWorkBudget,
  assertSingleExternalInstallation,
  buildDualDshRegistry,
  MAX_RESOLUTION_WORK_UNITS,
  QINGCLAW_RESOLUTION_WORK_UNITS,
  withNewerExternalRelease,
} from './verify-npm-install-layout.ts'

function validLayout(): NpmPackageLock {
  return {
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { '@deepseek-ai/dsh': '0.2.0', 'dsh-previous': 'npm:@deepseek-ai/dsh@0.1.0' } },
      'node_modules/@deepseek-ai/cordis': { version: '4.0.1' },
      'node_modules/@deepseek-ai/dsh': {
        version: '0.2.0',
        dependencies: { '@deepseek-ai/dsh-child': '^0.2.0' },
        peerDependencies: { '@deepseek-ai/cordis': '^4.0.1' },
      },
      'node_modules/@deepseek-ai/dsh-child': {
        version: '0.2.0',
        dependencies: { '@deepseek-ai/dsh-leaf': '^0.2.0' },
      },
      'node_modules/@deepseek-ai/dsh-leaf': { version: '0.2.0' },
      'node_modules/dsh-previous': {
        name: '@deepseek-ai/dsh',
        version: '0.1.0',
        dependencies: { '@deepseek-ai/dsh-child': '^0.1.0' },
        peerDependencies: { '@deepseek-ai/cordis': '^4.0.1' },
      },
      'node_modules/dsh-previous/node_modules/@deepseek-ai/dsh-child': {
        version: '0.1.0',
        dependencies: { '@deepseek-ai/dsh-leaf': '^0.1.0' },
      },
      'node_modules/dsh-previous/node_modules/@deepseek-ai/dsh-leaf': { version: '0.1.0' },
    },
  }
}

describe('npm install layout verifier', () => {
  it('keeps a separately versioned QingClaw plugin attached to each synthetic Host release', () => {
    const host = '@deepseek-ai/dsh'
    const bundle = '@deepseek-ai/dsh-qingclaw-bundle'
    const plugin = '@qinglion/dsh-qingclaw-workbench'
    const releases: (NpmLockPackage & { name: string; version: string })[] = [
      { name: host, version: '1.2.0', dependencies: { [bundle]: '1.2.0' } },
      { name: bundle, version: '1.2.0', dependencies: { [plugin]: '0.9.0' } },
      { name: plugin, version: '0.9.0', peerDependencies: { [host]: '1.2.0' } },
    ]
    const index: RegistryIndex = new Map(releases.map(manifest =>
      [manifest.name, new Map([[manifest.version, manifest]])]))
    const dual = buildDualDshRegistry(index, '1.2.0')
    for (const version of ['0.1.0', '0.2.0']) {
      expect(dual.get(bundle)?.get(version)?.dependencies?.[plugin]).toBe('^' + version)
      expect(dual.get(plugin)?.get(version)?.peerDependencies?.[host]).toBe('^' + version)
    }
  })

  it('follows the shared preview dependency through both providers and detects a missing nested copy', async () => {
    const host = '@deepseek-ai/dsh'
    const bundle = '@deepseek-ai/dsh-qingclaw-bundle'
    const llm = '@deepseek-ai/dsh-llm'
    const account = '@qinglion/dsh-llm-qingclaw-account'
    const openclacky = '@qinglion/dsh-llm-openclacky'
    const preview = '@qinglion/dsh-qingclaw-document-previews'
    const cordis = '@deepseek-ai/cordis'
    const rc = '0.3.0-rc.2'
    const releases: (NpmLockPackage & { name: string; version: string })[] = [
      { name: host, version: rc, dependencies: { [bundle]: rc, [llm]: rc, [cordis]: '4.0.1' } },
      { name: bundle, version: rc, dependencies: { [account]: '0.9.0', [openclacky]: '0.9.0' } },
      { name: llm, version: rc },
      { name: cordis, version: '4.0.1' },
      { name: account, version: '0.9.0', dependencies: { [preview]: '~' + rc } },
      { name: openclacky, version: '0.9.0', dependencies: { [preview]: '~' + rc } },
      { name: preview, version: rc, peerDependencies: { [llm]: rc } },
    ]
    const index: RegistryIndex = new Map(releases.map(manifest =>
      [manifest.name, new Map([[manifest.version, manifest]])]))
    const dual = buildDualDshRegistry(index, rc)
    const missing = new Map(index)
    missing.delete(preview)
    expect(() => buildDualDshRegistry(missing, rc)).toThrow('missing QingClaw package ' + preview)
    for (const version of ['0.1.0', '0.2.0']) {
      expect(dual.get(account)?.get(version)?.dependencies?.[preview]).toBe('^' + version)
      expect(dual.get(openclacky)?.get(version)?.dependencies?.[preview]).toBe('^' + version)
      expect(dual.get(preview)?.get(version)?.peerDependencies?.[llm]).toBe('^' + version)
    }
    const { packageLock } = await resolveNpmPackageLock(dual, {
      [host]: '0.2.0', 'dsh-previous': 'npm:' + host + '@0.1.0',
    }, 30_000)
    expect(assertDualDshInstallLayout(packageLock)).toEqual({ dshPackagesPerVersion: 6, checkedDshEdges: 14 })
    const packages = { ...packageLock.packages }
    Reflect.deleteProperty(packages, 'node_modules/dsh-previous/node_modules/' + preview)
    expect(() => assertDualDshInstallLayout({ ...packageLock, packages }))
      .toThrow(`${preview} resolves to node_modules/${preview}@0.2.0, expected 0.1.0`)
  }, 45_000)

  it('creates two incompatible versions of every DSH package', () => {
    const index: RegistryIndex = new Map([
      ['@deepseek-ai/dsh', new Map([['0.1.1-rc.2', {
        name: '@deepseek-ai/dsh',
        version: '0.1.1-rc.2',
        dependencies: { '@deepseek-ai/dsh-child': '^0.1.1-rc.2' },
        peerDependencies: { '@deepseek-ai/cordis': '^4.0.1' },
      }]])],
      ['@deepseek-ai/dsh-child', new Map([['0.1.1-rc.2', {
        name: '@deepseek-ai/dsh-child',
        version: '0.1.1-rc.2',
      }]])],
      ['@deepseek-ai/cordis', new Map([['4.0.1', {
        name: '@deepseek-ai/cordis',
        version: '4.0.1',
      }]])],
    ])

    const dual = buildDualDshRegistry(index, '0.1.1-rc.2')

    expect([...dual.get('@deepseek-ai/dsh')?.keys() ?? []]).toEqual(['0.1.0', '0.2.0'])
    expect(dual.get('@deepseek-ai/dsh')?.get('0.1.0')).toMatchObject({
      version: '0.1.0',
      dependencies: { '@deepseek-ai/dsh-child': '^0.1.0' },
      peerDependencies: { '@deepseek-ai/cordis': '^4.0.1' },
    })
    expect(dual.get('@deepseek-ai/dsh')?.get('0.2.0')).toMatchObject({
      version: '0.2.0',
      dependencies: { '@deepseek-ai/dsh-child': '^0.2.0' },
    })
    expect(dual.get('@deepseek-ai/cordis')).toBe(index.get('@deepseek-ai/cordis'))
  })

  it('accepts isolated DSH releases with one shared Cordis installation', () => {
    expect(assertDualDshInstallLayout(validLayout())).toEqual({
      dshPackagesPerVersion: 3,
      checkedDshEdges: 4,
    })
  })

  it.each([
    ['react', 'node_modules/react'],
    ['react-dom', 'node_modules/react-dom'],
    ['react', 'node_modules/dsh-previous/node_modules/react'],
    ['react-dom', 'node_modules/dsh-previous/node_modules/react-dom'],
  ])('rejects browser runtime %s installed at %s in the DSH-only consumer', (name, path) => {
    const layout = validLayout()
    const packages = { ...layout.packages, [path]: { version: '18.3.1' } }
    expect(() => assertDualDshInstallLayout({ ...layout, packages })).toThrow(
      `${path}: ${name} is a browser build input`,
    )
  })

  it('rejects an internal edge that crosses release versions', () => {
    const layout = validLayout()
    const packages = { ...layout.packages }
    Reflect.deleteProperty(packages, 'node_modules/dsh-previous/node_modules/@deepseek-ai/dsh-leaf')

    expect(() => assertDualDshInstallLayout({ ...layout, packages })).toThrow(
      'node_modules/dsh-previous/node_modules/@deepseek-ai/dsh-child: dependencies '
      + '@deepseek-ai/dsh-leaf resolves to node_modules/@deepseek-ai/dsh-leaf@0.2.0, expected 0.1.0',
    )
  })

  it('rejects a second Cordis installation', () => {
    const layout = validLayout()
    const packages = {
      ...layout.packages,
      'node_modules/dsh-previous/node_modules/@deepseek-ai/cordis': { version: '4.0.1' },
    }

    expect(() => assertDualDshInstallLayout({ ...layout, packages })).toThrow(
      'expected one shared @deepseek-ai/cordis',
    )
  })
})

/**
 * One DSH release in which `dsh-first` depends on a package that requires zod as a peer and `dsh-second`
 * pins zod. npm processes `dsh-first` before `dsh-second`.
 */
function sharedZodRegistry(firstDeclaresZod: boolean): RegistryIndex {
  const manifest = (name: string, fields: object = {}) =>
    [name, new Map([['1.0.0', { name, version: '1.0.0', ...fields }]])] as const
  return new Map([
    manifest('@deepseek-ai/dsh', {
      dependencies: { '@deepseek-ai/dsh-first': '1.0.0', '@deepseek-ai/dsh-second': '1.0.0' },
    }),
    manifest('@deepseek-ai/dsh-first', {
      dependencies: { 'zod-peer-host': '1.0.0', ...(firstDeclaresZod ? { zod: '4.6.6' } : {}) },
    }),
    manifest('@deepseek-ai/dsh-second', { dependencies: { zod: '4.6.6' } }),
    manifest('zod-peer-host', { peerDependencies: { zod: '^4.0.0' } }),
    ['zod', new Map([['4.6.6', { name: 'zod', version: '4.6.6' }]])],
  ])
}

describe('shared external package installation', () => {
  it('adds one release a minor above the newest indexed version', () => {
    const index: RegistryIndex = new Map([
      ['zod', new Map([
        ['4.6.6', { name: 'zod', version: '4.6.6', engines: { node: '>=20' } }],
        ['4.4.3', { name: 'zod', version: '4.4.3' }],
      ])],
      ['other', new Map([['1.0.0', { name: 'other', version: '1.0.0' }]])],
    ])

    const newer = withNewerExternalRelease(index, 'zod')

    expect([...newer.get('zod')?.keys() ?? []]).toEqual(['4.6.6', '4.4.3', '4.7.0'])
    expect(newer.get('zod')?.get('4.7.0')).toEqual({ name: 'zod', version: '4.7.0', engines: { node: '>=20' } })
    expect(newer.get('other')).toBe(index.get('other'))
    expect([...index.get('zod')?.keys() ?? []]).toEqual(['4.6.6', '4.4.3'])
  })

  it('rejects an index without the external package', () => {
    expect(() => withNewerExternalRelease(new Map(), 'zod')).toThrow('registry contains no release of zod')
  })

  it('rejects a DSH package that leaves a required peer of its dependency undeclared', () => {
    expect(() => { assertRequiredPeerDeclared(sharedZodRegistry(false), 'zod') }).toThrow(
      'DSH package(s) depend on a package that requires zod as a peer without declaring zod:\n'
      + '  - @deepseek-ai/dsh-first: zod-peer-host@1.0.0 requires zod@^4.0.0\n',
    )
  })

  it('accepts a declared peer, an optional peer, and a dependency range no indexed version satisfies', () => {
    expect(() => { assertRequiredPeerDeclared(sharedZodRegistry(true), 'zod') }).not.toThrow()

    const index = new Map(sharedZodRegistry(false))
    index.set('zod-peer-host', new Map([['1.0.0', {
      name: 'zod-peer-host',
      version: '1.0.0',
      peerDependencies: { zod: '^4.0.0' },
      peerDependenciesMeta: { zod: { optional: true } },
    }]]))
    expect(() => { assertRequiredPeerDeclared(index, 'zod') }).not.toThrow()

    index.set('zod-peer-host', new Map([['2.0.0', {
      name: 'zod-peer-host',
      version: '2.0.0',
      peerDependencies: { zod: '^4.0.0' },
    }]]))
    expect(() => { assertRequiredPeerDeclared(index, 'zod') }).not.toThrow()
  })

  it('accepts one top-level installation', () => {
    expect(() => {
      assertSingleExternalInstallation({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { '@deepseek-ai/dsh': '1.0.0' } },
          'node_modules/@deepseek-ai/dsh': { version: '1.0.0', dependencies: { zod: '4.6.6' } },
          'node_modules/zod': { version: '4.6.6' },
        },
      }, 'zod')
    }).not.toThrow()
  })

  it('rejects private copies and names the hoisted release and their paths', () => {
    expect(() => {
      assertSingleExternalInstallation({
        lockfileVersion: 3,
        packages: {
          'node_modules/@deepseek-ai/dsh-a': { version: '1.0.0' },
          'node_modules/@deepseek-ai/dsh-a/node_modules/zod': { version: '4.6.6' },
          'node_modules/@deepseek-ai/dsh-b/node_modules/zod': { version: '4.6.6' },
          'node_modules/zod': { version: '4.7.0' },
        },
      }, 'zod')
    }).toThrow(
      'expected one zod installation at node_modules/zod, got 3: node_modules/zod@4.7.0 and 2 other(s) such as '
      + 'node_modules/@deepseek-ai/dsh-a/node_modules/zod, node_modules/@deepseek-ai/dsh-b/node_modules/zod',
    )
  })

  it('rejects a layout whose only installation is a private copy', () => {
    expect(() => {
      assertSingleExternalInstallation({
        lockfileVersion: 3,
        packages: { 'node_modules/@deepseek-ai/dsh-a/node_modules/zod': { version: '4.6.6' } },
      }, 'zod')
    }).toThrow('got 1: no node_modules/zod and 1 other(s)')
  })

  it('rejects the layout npm computes when a peer places the newer release first', async () => {
    const result = await resolveNpmPackageLock(
      withNewerExternalRelease(sharedZodRegistry(false), 'zod'),
      { '@deepseek-ai/dsh': '1.0.0' },
      10_000,
    )

    expect(result.packageLock.packages['node_modules/zod']?.version).toBe('4.7.0')
    expect(() => { assertSingleExternalInstallation(result.packageLock, 'zod') }).toThrow(
      'node_modules/zod@4.7.0 and 1 other(s) such as node_modules/@deepseek-ai/dsh-second/node_modules/zod',
    )
  })

  it('accepts the layout npm computes once the package with the peer pins the same version', async () => {
    const result = await resolveNpmPackageLock(
      withNewerExternalRelease(sharedZodRegistry(true), 'zod'),
      { '@deepseek-ai/dsh': '1.0.0' },
      10_000,
    )

    expect(result.packageLock.packages['node_modules/zod']?.version).toBe('4.6.6')
    expect(() => { assertSingleExternalInstallation(result.packageLock, 'zod') }).not.toThrow()
  })
})

describe('resolution work budget', () => {
  it.each([
    [277, 2524, 699_148],
    [316, 2780, 878_480],
    [316, 2786, 880_376],
    [317, 2786, 883_162],
    [320, 2836, 907_520],
    [340, 3320, 1_128_800],
    [341, 3332, 1_136_212],
    [377, 3740, 1_409_980],
    [377, 3744, 1_411_488],
  ])('accepts the measured dual-release graph with %i packages and %i edges', (packages, edges, units) => {
    expect(assertResolutionWorkBudget({ dshPackagesPerVersion: packages, checkedDshEdges: edges }))
      .toBe(units)
  })

  it('accepts the measured Office install graph', () => {
    expect(assertResolutionWorkBudget({ dshPackagesPerVersion: 317, checkedDshEdges: 2800 }))
      .toBe(887_600)
  })

  it('rejects one extra internal edge above the measured QingClaw video sampling layout', () => {
    const layout = { dshPackagesPerVersion: 396, checkedDshEdges: 3952 }
    expect(assertResolutionWorkBudget(layout, QINGCLAW_RESOLUTION_WORK_UNITS)).toBe(1_564_992)
    expect(() => assertResolutionWorkBudget({ ...layout, checkedDshEdges: 3953 }, QINGCLAW_RESOLUTION_WORK_UNITS))
      .toThrow('budget 1564992 unit(s)')
  })

  it('accepts a graph exactly at the budget and rejects one internal edge above it', () => {
    const packages = 377
    const edgesAtBudget = Math.floor(MAX_RESOLUTION_WORK_UNITS / packages)

    expect(packages * edgesAtBudget).toBe(MAX_RESOLUTION_WORK_UNITS)
    expect(assertResolutionWorkBudget({ dshPackagesPerVersion: packages, checkedDshEdges: edgesAtBudget }))
      .toBe(MAX_RESOLUTION_WORK_UNITS)
    expect(() => assertResolutionWorkBudget({
      dshPackagesPerVersion: packages,
      checkedDshEdges: edgesAtBudget + 1,
    })).toThrow(`= ${String(MAX_RESOLUTION_WORK_UNITS + packages)} unit(s), budget ${String(MAX_RESOLUTION_WORK_UNITS)} unit(s)`)
  })

  it('accepts the headroom and rejects a runaway graph with its own measured counts', () => {
    expect(assertResolutionWorkBudget({ dshPackagesPerVersion: 400, checkedDshEdges: 4400 }))
      .toBe(1_760_000)
    expect(() => assertResolutionWorkBudget({ dshPackagesPerVersion: 420, checkedDshEdges: 4300 }))
      .toThrow(`420 package(s) per release x 4300 internal edge(s) = 1806000 unit(s), budget ${String(MAX_RESOLUTION_WORK_UNITS)} unit(s)`)
  })
})
