import { strict as assert } from 'node:assert'
import { mock } from 'bun:test'
import type { Prisma } from '../../server/generated/prisma/index.js'

const id = '00000000-0000-4000-8000-000000000001'
const conversationId = '00000000-0000-4000-8000-000000000002'
const group = '120363000000000000@g.us'
const date = new Date('2025-01-01T00:00:00Z')
const row = {
  id, sessionId: 'session-a', conversationId, messageId: 'WA123', clientRequestId: null,
  createdAt: date, updatedAt: date, revision: 1, fromMe: false, senderJid: '5511999@s.whatsapp.net',
  senderName: 'Ana', type: 'text', text: 'hello group', hasLink: false, status: null,
  sentAt: date, orderAt: date, editedAt: null, deletedAt: null, rawContent: {}, content: {}, media: null,
}
const mediaRow = {
  id: '00000000-0000-4000-8000-000000000004', sessionId: 'session-a', conversationId,
  messageId: '00000000-0000-4000-8000-000000000003', kind: 'image', mimeType: 'image/jpeg', fileName: null,
  size: null, duration: null, width: null, height: null, voice: false, thumbnailBase64: null,
  thumbnailMimeType: null, thumbnailWidth: null, thumbnailHeight: null, storage: null, key: null,
  persistedAt: null, storageStatus: 'not_saved', createdAt: date, updatedAt: date, revision: 1,
}
const conversations: Record<string, { id: string; isGroup: boolean }> = {
  [`session-a|${group}`]: { id: conversationId, isGroup: true },
  'session-a|5511999@s.whatsapp.net': { id: '00000000-0000-4000-8000-000000000009', isGroup: false },
}
const lookups: Prisma.WaConversationFindUniqueArgs[] = []
const queries: Prisma.WaMessageFindManyArgs[] = []
const prisma = {
  globalWebhook: { findMany: async () => [] },
  waSession: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      ['session-a', 'session-b'].includes(where.id) ? { id: where.id, userId: 'owner' } : null,
  },
  user: {
    findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id, role: 'USER', banned: false }),
  },
  waConversation: {
    findUnique: async (query: Prisma.WaConversationFindUniqueArgs) => {
      lookups.push(query)
      const key = query.where.sessionId_jid
      return conversations[`${key?.sessionId}|${key?.jid}`] ?? null
    },
  },
  waMessage: {
    findMany: async (query: Prisma.WaMessageFindManyArgs) => {
      queries.push(query)
      return [
        row,
        { ...row, id: '00000000-0000-4000-8000-000000000003', messageId: 'WA 456', type: 'image', media: mediaRow },
      ]
    },
  },
}
mock.module('@db/prisma', () => ({ prisma }))
mock.module('@server/db/prisma', () => ({ prisma }))
mock.module('@server/lib/auth.ts', () => ({ auth: { api: {
  getSession: async () => null,
  verifyApiKey: async ({ body }: { body: { key: string } }) => ({
    valid: body.key === 'scoped',
    key: { referenceId: 'owner', permissions: { sessions: ['session-a'] } },
  }),
} } }))

const { listGroupMessages } = await import('../../server/src/modules/whatsapp-groups/service.ts')

const first = await listGroupMessages('session-a', group, { limit: 1 })
assert.equal(first.data[0]?.id, id)
assert.equal(first.data[0]?.text, 'hello group')
assert.deepEqual(first.data[0]?.sender, { jid: '5511999@s.whatsapp.net', name: 'Ana' })
assert.equal(first.page.hasMore, true)
assert.ok(first.page.nextCursor)
assert.deepEqual(lookups.at(-1), {
  where: { sessionId_jid: { sessionId: 'session-a', jid: group } },
  select: { id: true, isGroup: true },
})
assert.deepEqual(queries.at(-1), {
  where: { sessionId: 'session-a', conversationId },
  orderBy: [{ orderAt: 'desc' }, { id: 'desc' }], take: 2, include: { media: true },
})
// The chat's media route refuses groups, so group media links to the download by WhatsApp message id.
const withMedia = await listGroupMessages('session-a', group, { limit: 2 })
const image = withMedia.data.find((message) => message.messageId === 'WA 456')
assert.equal(image?.media?.id, mediaRow.id)
assert.equal(image?.media?.contentPath, '/api/v1/session/session-a/message/WA%20456/media/binary')
assert.equal(withMedia.data.find((message) => message.messageId === 'WA123')?.media, null)
await listGroupMessages('session-a', group, { limit: 1, before: first.page.nextCursor! })
assert.ok(queries.at(-1)?.where?.OR)
await listGroupMessages('session-a', group, { limit: 1, after: first.boundaries.last! })
assert.deepEqual(queries.at(-1)?.orderBy, [{ orderAt: 'asc' }, { id: 'asc' }])
// Cursors are bound to the session and the group.
conversations[`session-a|120363000000000001@g.us`] = { id: conversationId, isGroup: true }
await assert.rejects(
  () => listGroupMessages('session-a', '120363000000000001@g.us', { limit: 1, before: first.page.nextCursor! }),
  /Invalid pagination cursor/,
)
const beforeMissing = queries.length
await assert.rejects(() => listGroupMessages('session-a', '120363999999999999@g.us', { limit: 1 }), /Group not found/)
await assert.rejects(() => listGroupMessages('session-b', group, { limit: 1 }), /Group not found/)
// A private chat is never returned through the group route.
await assert.rejects(() => listGroupMessages('session-a', '5511999@s.whatsapp.net', { limit: 1 }), /Group not found/)
assert.equal(queries.length, beforeMissing)

const { default: createApp } = await import('../../server/src/create-app.ts')
const { errorHandler } = await import('../../server/src/common/http/error-handler.ts')
const { default: router } = await import('../../server/src/modules/whatsapp-groups/route.ts')
const app = createApp()
app.onError(errorHandler)
app.route('/', router)
const request = (path: string, key?: string) => app.request(`/api/v1/session/${path}`, {
  headers: key ? { 'x-api-key': key } : {},
})
const path = `session-a/group/${encodeURIComponent(group)}/messages`
const beforeDenied = queries.length
assert.equal((await request(path)).status, 401)
assert.equal((await request(path, 'invalid')).status, 401)
assert.equal((await request(path.replace('session-a', 'session-b'), 'scoped')).status, 401)
assert.equal(queries.length, beforeDenied)
assert.equal((await request('session-a/group/5511999%40s.whatsapp.net/messages', 'scoped')).status, 400)
assert.equal((await request(`${path}?limit=101`, 'scoped')).status, 400)
assert.equal((await request(`${path}?before=a&after=b`, 'scoped')).status, 400)
assert.equal((await request('session-a/group/120363999999999999%40g.us/messages', 'scoped')).status, 404)
const response = await request(`${path}?limit=1`, 'scoped')
assert.equal(response.status, 200)
const body = await response.json()
assert.equal(body.status, 'success')
assert.equal(body.data[0].id, id)
