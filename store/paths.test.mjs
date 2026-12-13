import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dataPaths } from './paths.mjs'

test('durable defaults do not depend on the plugin version or source location', () => {
 assert.deepEqual(dataPaths({}, '/users/tester'), { dataDir: '/users/tester/.local/share/needs-attention', db: '/users/tester/.local/share/needs-attention/queue.db', overlay: '/users/tester/.local/share/needs-attention/profile.json' })
})
test('data directory and individual path overrides are preserved', () => {
 assert.deepEqual(dataPaths({ AQ_DATA_DIR: '/test/data', AQ_DB: '/test/shared.db', AQ_OVERLAY: '/test/profile.json' }), { dataDir: '/test/data', db: '/test/shared.db', overlay: '/test/profile.json' })
 assert.equal(dataPaths({ AQ_DATA_DIR: '/test/data' }).db, '/test/data/queue.db')
})
test('relative data paths are refused instead of splitting the queue by working directory', () => {
 for (const name of ['AQ_DATA_DIR','AQ_DB','AQ_OVERLAY']) assert.throws(() => dataPaths({ [name]: 'relative' }), /must be an absolute path/)
})
