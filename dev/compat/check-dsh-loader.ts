// Loads the Workbench bundles through a DSH source checkout's real profile loader.
// Usage (from the DSH checkout, e.g. tag dsh-v0.2.3-alpha.4):
//   pnpm exec tsx <workbench>/dev/compat/check-dsh-loader.ts <dsh-checkout> [<workbench-root>]
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dshRoot = resolve(process.argv[2] ?? '.')
const workbenchRoot = resolve(process.argv[3] ?? fileURLToPath(new URL('../..', import.meta.url)))
const installAnchor = join(dshRoot, 'apps/cli/package.json')

async function main() {
  const { createRuntimeResolution, evaluatePluginCompatibility, getDshRuntimeVersion, loadProfileDirectory, readProfileManifest } = await import(pathToFileURL(join(dshRoot, 'packages/boot/app-boot/src/index.ts')).href)
  console.log('DSH runtime version:', getDshRuntimeVersion())
  for (const kind of ['core', 'workbench'] as const) {
    const bundleDir = join(workbenchRoot, 'bundles', kind)
    const manifest = readProfileManifest('compat-probe', bundleDir)
    const compat = evaluatePluginCompatibility(manifest, {})
    console.log(`\n=== bundles/${kind} (${manifest.name}@${manifest.version}) ===`)
    console.log('Compatibility:', compat ?? 'PASS')
    if (compat) throw new Error(`Incompatible: ${JSON.stringify(compat)}`)

    const tmp = mkdtempSync(join(tmpdir(), `dsh-loader-${kind}-`))
    try {
      const nm = join(tmp, 'node_modules')
      mkdirSync(nm, { recursive: true })
      symlinkSync(bundleDir, join(nm, manifest.name!))
      for (const dep of ['dsh-x-memory', 'dsh-context', 'dsh-plugin-chatgpt', 'agent-browser', 'agent-desktop', 'yaml']) {
        const src = join(workbenchRoot, 'bundles', kind, 'node_modules', dep)
        const fallback = join(workbenchRoot, 'node_modules', dep)
        const resolved = (() => {
          try { readFileSync(join(src, 'package.json')); return src } catch {}
          try { readFileSync(join(fallback, 'package.json')); return fallback } catch {}
          return undefined
        })()
        if (resolved) symlinkSync(resolved, join(nm, dep))
      }
      writeFileSync(join(tmp, 'package.json'), JSON.stringify({
        name: 'test-profile',
        private: true,
        dsh: { profile: { bundles: [manifest.name] } },
      }, null, 2))
      const profile = loadProfileDirectory('dsh', tmp, installAnchor)
      if (profile.skippedBundles.length > 0) throw new Error(`Skipped: ${JSON.stringify(profile.skippedBundles)}`)
      const res = await createRuntimeResolution({ installAnchor, profile })
      if ((res.bundlePluginWarnings ?? []).length > 0) throw new Error(`Warnings: ${JSON.stringify(res.bundlePluginWarnings)}`)
      console.log('Loaded layers:', profile.layers.map(l => `${l.packageName} (${l.patches.length} patches)`))
      console.log('Bound bundlePlugins:', res.bundlePlugins.map(b => b.name))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
  console.log('\nALL_DSH_LOADER_CHECKS_PASSED')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
