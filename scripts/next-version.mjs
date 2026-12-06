import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/
const [bump = 'patch', assignedVersion] = process.argv.slice(2)
const componentToBump = ['major', 'minor', 'patch'].indexOf(bump)
const { version } = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))

if (componentToBump === -1) {
  console.error('Choose patch, minor, or major.')
  process.exit(1)
}
if (typeof version !== 'string' || !versionPattern.test(version)) {
  console.error('Expected an app version in major.minor.patch format.')
  process.exit(1)
}

const repository = new URL('../', import.meta.url)
const tags = execFileSync('git', ['tag', '--list', 'v*', '--sort=-version:refname'], {
  cwd: repository,
  encoding: 'utf8',
}).split('\n')
const latestTag = tags.find((tag) => versionPattern.test(tag.slice(1)))
const taggedVersion = latestTag?.slice(1).split('.').map(BigInt) ?? [0n, 0n, 0n]

function isOlderThanTag(components) {
  const difference = components.findIndex((component, index) => component !== taggedVersion[index])
  return difference !== -1 && components[difference] < taggedVersion[difference]
}

if (assignedVersion !== undefined) {
  if (!versionPattern.test(assignedVersion)) {
    console.error('Expected the assigned version in major.minor.patch format.')
    process.exit(1)
  }
  if (isOlderThanTag(assignedVersion.split('.').map(BigInt))) {
    console.error('A newer version tag exists. Start a new release run.')
    process.exit(1)
  }
  console.log(assignedVersion)
} else {
  const appVersion = version.split('.').map(BigInt)
  const base = isOlderThanTag(appVersion) ? taggedVersion : appVersion
  const nextVersion = base.map((component, index) => {
    if (index < componentToBump) return component
    if (index === componentToBump) return component + 1n
    return 0n
  })
  console.log(nextVersion.join('.'))
}
