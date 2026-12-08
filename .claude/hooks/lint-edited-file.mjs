// PostToolUse hook: lint the file Claude just edited and feed ESLint *errors*
// back to Claude (exit 2 + stderr). Warnings are ignored to keep the loop quiet.
import { ESLint } from 'eslint'
import path from 'node:path'

let raw = ''
for await (const chunk of process.stdin) raw += chunk

const input = JSON.parse(raw || '{}')
const file = input.tool_input?.file_path ?? input.tool_response?.filePath
if (!file || !/\.(ts|tsx|mts|mjs|js|jsx)$/.test(file)) process.exit(0)

const root = process.env.CLAUDE_PROJECT_DIR || process.cwd()
const rel = path.relative(root, file)
if (rel.startsWith('..') || path.isAbsolute(rel)) process.exit(0) // outside this repo

const eslint = new ESLint({ cwd: root })
if (await eslint.isPathIgnored(file)) process.exit(0)

const results = await eslint.lintFiles([file])
const errorsOnly = ESLint.getErrorResults(results)
if (errorsOnly.length === 0) process.exit(0)

const formatter = await eslint.loadFormatter('stylish')
process.stderr.write(`ESLint errors in ${rel} — fix before moving on:\n`)
process.stderr.write(await formatter.format(errorsOnly))
process.exit(2)
