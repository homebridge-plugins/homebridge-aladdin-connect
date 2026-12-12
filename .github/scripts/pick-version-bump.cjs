#!/usr/bin/env node

// homebridge/.github's resolve-version-bump.cjs, except that on a Dependabot PR the labels
// Dependabot applied itself (major/minor/patch by the dependency's own jump) are ignored.
// It has its own name because each release overwrites .github/scripts/resolve-version-bump.cjs.

const fs = require('node:fs')
const https = require('node:https')
const process = require('node:process')

const DEPENDABOT = 'dependabot[bot]'

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
  }
  console.log(`${name}=${value}`)
}

function resolveFromLabels(labels) {
  const majorLabels = new Set(['major', 'semver:major', 'release:major', 'breaking', 'breaking-change'])
  const minorLabels = new Set(['minor', 'semver:minor', 'release:minor', 'feature'])
  const patchLabels = new Set(['patch', 'semver:patch', 'release:patch', 'fix'])

  if (labels.some(label => majorLabels.has(label))) return 'major'
  if (labels.some(label => minorLabels.has(label))) return 'minor'
  if (labels.some(label => patchLabels.has(label))) return 'patch'
  return 'patch'
}

function githubGet(path, token) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.github.com',
        method: 'GET',
        path,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'homebridge-pick-version-bump',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`GitHub API request failed (${res.statusCode}): ${body}`))
            return
          }
          try {
            resolve(JSON.parse(body))
          } catch (error) {
            reject(new Error(`Failed to parse GitHub API response: ${error.message}`))
          }
        })
      },
    )

    req.on('error', reject)
    req.end()
  })
}

async function labelsAppliedByDependabot(repoPath, number, token) {
  const lastApplier = new Map()
  for (let page = 1; ; page++) {
    const events = await githubGet(`${repoPath}/issues/${number}/events?per_page=100&page=${page}`, token)
    for (const event of events) {
      if (event.event === 'labeled') {
        lastApplier.set(event.label.name.toLowerCase(), event.actor?.login)
      }
    }
    if (events.length < 100) break
  }
  return new Set([...lastApplier].filter(([, login]) => login === DEPENDABOT).map(([label]) => label))
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY || ''
  const sha = process.env.GITHUB_SHA || ''
  const token = process.env.GITHUB_TOKEN || ''

  if (!repository || !sha || !token || !repository.includes('/')) {
    console.error('Missing GITHUB_REPOSITORY, GITHUB_SHA, or GITHUB_TOKEN. Defaulting to patch.')
    setOutput('version_bump', 'patch')
    return
  }

  const [owner, repo] = repository.split('/')
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`

  try {
    const prs = await githubGet(`${repoPath}/commits/${sha}/pulls`, token)
    const pr = prs.find((candidate) => candidate.merged_at) || prs[0]

    if (!pr) {
      console.error('No PR associated with commit; defaulting to patch.')
      setOutput('version_bump', 'patch')
      return
    }

    let labels = (pr.labels || []).map((label) => label.name.toLowerCase())

    if (pr.user?.login === DEPENDABOT) {
      const fromDependabot = await labelsAppliedByDependabot(repoPath, pr.number, token)
      const ignored = labels.filter((label) => fromDependabot.has(label))
      labels = labels.filter((label) => !fromDependabot.has(label))
      console.error(`Ignoring labels Dependabot applied to PR #${pr.number}: ${ignored.join(', ') || '(none)'}`)
    }

    const bump = resolveFromLabels(labels)
    console.error(`Resolved bump '${bump}' from PR #${pr.number} labels: ${labels.join(', ') || '(none)'}`)
    setOutput('version_bump', bump)
  } catch (error) {
    console.error(`Failed to inspect PR labels, defaulting to patch: ${error.message}`)
    setOutput('version_bump', 'patch')
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
