// The golden code-fix case passes only when this file exits 0 against the
// model's patched slugify.mjs. Plain node, no packages.
import assert from 'node:assert/strict'
import { slugify } from './slugify.mjs'

assert.equal(slugify('Hello World'), 'hello-world')
assert.equal(slugify('  Hello   World  '), 'hello-world')
assert.equal(slugify('Rock & Roll!'), 'rock-roll')
assert.equal(slugify('Already-slugged'), 'already-slugged')
assert.equal(slugify('Version 2.0 release'), 'version-2-0-release')
assert.equal(slugify('---'), '')
console.log('all slugify checks passed')
