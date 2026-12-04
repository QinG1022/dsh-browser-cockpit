/**
 * `npm run check`: parse every shipped JavaScript file without executing it.
 *
 * Globs are expanded here rather than in package.json so the script behaves the
 * same in cmd.exe, PowerShell, and the GitHub Actions shell. `node --check`
 * parses as ESM because package.json declares "type": "module".
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const root = path.resolve(import.meta.dirname, '..')
const files = ['index.js', 'client.js']

function collect(directory) {
  for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const relative = path.join(directory, entry.name)
    if (entry.isDirectory()) collect(relative)
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(relative)
  }
}

collect('lib')

for (const file of files.sort()) {
  execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'inherit' })
}

console.log(`ok syntax: ${files.length} files`)
