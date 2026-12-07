import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { expect, it, vi } from 'vitest'
import { WorkbenchCommands } from '../src/host/workbench/commands.js'
import { LocalWorkbenchProtocol } from '../src/host/workbench/protocol.js'

it('exchanges v2 command frames over authenticated local SSE and revokes the registration', async () => {
  const token = 'synthetic-communication-token'
  const participantId = 'coworker-dsh:d:dsh:Test_participant'
  const registrationId = '00000000000000000000000000000000'
  const routes: string[] = []
  const posted: unknown[] = []
  let stream: ServerResponse | undefined
  let registration: unknown
  const server = createServer((request, response) => {
    const run = async () => {
      const route = `${request.method} ${request.url}`
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401).end()
        return
      }
      routes.push(route)
      const read = async () => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(chunk as Buffer)
        return JSON.parse(Buffer.concat(chunks).toString()) as unknown
      }
      switch (route) {
        case 'POST /api/communicate/register':
          registration = await read()
          response.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              negotiated_protocol_version: 2,
              registration_id: registrationId,
              participant_id: participantId,
            }),
          )
          break
        case `GET /sse/${encodeURIComponent(participantId)}`:
          stream = response
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(': connected\n\n')
          break
        case 'POST /messages':
          posted.push(await read())
          response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
          break
        case `DELETE /api/communicate/register/${registrationId}`:
          response.writeHead(200).end()
          break
        default:
          response.writeHead(404).end()
      }
    }
    void run().catch(() => response.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing test listener')
  const protocol = new LocalWorkbenchProtocol(`http://127.0.0.1:${address.port}`, token)
  const commands = new WorkbenchCommands(protocol, '/example')
  const disconnected = vi.fn()
  try {
    await protocol.open((frame) => commands.receive(frame), disconnected, AbortSignal.timeout(1000))
    expect(registration).toMatchObject({
      kind: 'coworker-dsh',
      metadata: { protocol_versions: [2], actor_id: 'dsh:workbench' },
    })
    expect(protocol.active).toBe(true)
    stream?.write('data: {"type":"chat.reply","extra":')
    stream?.write('{"operation":"get_capabilities","request_id":"req-test"}}\r\n\r\n')
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({
      type: 'desktop.command.result',
      sender_id: participantId,
      protocol_version: 2,
      request_id: 'req-test',
      payload: {
        ok: true,
        capabilities: { local_agents: false, operations: expect.arrayContaining(['status']) },
      },
    })
    expect(JSON.stringify(posted[0])).not.toContain(token)
    await protocol.close()
    expect(disconnected).toHaveBeenCalledTimes(1)
    expect(protocol.active).toBe(false)
    expect(routes.at(-1)).toBe(`DELETE /api/communicate/register/${registrationId}`)
  } finally {
    await protocol.close()
    await commands.close()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
})
