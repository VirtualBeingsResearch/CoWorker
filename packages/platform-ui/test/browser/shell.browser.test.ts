import { expect as watching } from 'playwright/test'
import { expect, it } from 'vitest'
import type { Page } from 'playwright'
import {
  byRow,
  describeBrowser,
  fits,
  handed,
  IN_A_MOMENT,
  LAPTOP,
  PHONE,
  DESK,
  read,
  settle,
} from './fixture.js'
import { hashOf, idOf, pageFor, picture } from './page.js'

describeBrowser(
  'platform UI shell',
  ({ host, open, space, docId, projectId, itemId, join, freshDoc, freshWork, run }) => {
    it('keeps its column, and its call, wherever the person goes (TC-UI-01)', async () => {
      const page = await open(host().owner, hashOf.doc(space(), docId()), {
        more: {
          call: '设计评审',
        },
      })
      await settle(page, 'doc')
      // A page of its own: three columns filling the page, and nothing of the desktop's about it.
      await watching(page.locator('.pw')).toHaveAttribute('data-pw-mode', 'web')
      await watching(page.locator('[data-cw-menu]')).toBeHidden()
      expect((await page.locator('.pw').boundingBox())?.height).toBe(DESK.height)

      const column = page.locator('[data-cw-column]')
      await column.evaluate((node) => node.setAttribute('data-pw-kept', 'yes'))
      const before = await column.boundingBox()
      const call = page.locator('[data-cw-call]')
      await watching(call).toContainText('设计评审')
      const callBefore = await call.boundingBox()
      // The inbox and the rest are at the foot of the column, on the page's last row.
      const tools = await page.locator('[data-cw-tools]').boundingBox()
      expect(tools ? tools.y + tools.height : 0).toBeCloseTo(DESK.height, 0)

      // 文档 → 看板 → 收件箱 → 账号设置 → 群聊 → 文档. The column is the same
      // element, where it was, and so is the call. A chat is a page of the
      // shell like every other thing in the Space, and is not handed away.
      const steps: [string, () => Promise<void>][] = [
        ['board', () => byRow(page, 'board', 'Core')],
        [
          'inbox',
          async () => {
            await page.locator('[data-pw-tool="inbox"]').click()
            await settle(page, 'inbox')
          },
        ],
        [
          'settings',
          async () => {
            await page.locator('[data-pw-tool="settings"]').click()
            await settle(page, 'settings')
            await page.locator('[data-pw-back]').click()
            await settle(page, 'overview')
          },
        ],
        ['room', () => byRow(page, 'room', '设计评审')],
        ['doc', () => byRow(page, 'doc', 'im-proto 网络规范')],
      ]
      for (const [kind, step] of steps) {
        await step()
        expect(await column.getAttribute('data-pw-kept'), kind).toBe('yes')
        expect(await column.boundingBox(), kind).toEqual(before)
        expect(await call.boundingBox(), kind).toEqual(callBefore)
      }
      expect((await handed(page)).room).toBeUndefined()
      await picture(page, '01-shell')

      // Hanging up takes the call down, and moves nothing.
      await page.locator('[data-cw-call-hang]').click()
      await watching(page.locator('[data-cw-call]')).toHaveCount(0)
      expect((await handed(page)).leftCall).toBe(true)
      expect(await column.boundingBox()).toEqual(before)
    }, 60_000)

    it('keeps the call’s own controls at the foot of the column, and the way to every other conversation beside the inbox (TC-UI-01)', async () => {
      const page = await open(host().owner, hashOf.overview(space()), {
        more: {
          call: '设计评审',
          controls: '1',
          conversations: '1',
        },
      })
      await settle(page, 'overview')
      // Nothing is being sent at first.
      const mic = page.locator('[data-pw-call-toggle="microphone"]')
      await watching(mic).toHaveAttribute('aria-pressed', 'false')
      await mic.click()
      await watching(mic).toHaveAttribute('aria-pressed', 'true')
      await watching(mic).toHaveClass(/is-on/)
      await page.locator('[data-pw-call-toggle="camera"]').click()
      expect((await handed(page)).toggled).toEqual(['microphone', 'camera'])
      // …and the microphone off again is the same question asked again.
      await mic.click()
      expect((await handed(page)).toggled).toEqual(['microphone', 'camera', 'microphone'])
      await watching(mic).toHaveAttribute('aria-pressed', 'false')
      // Everything the column holds stays inside it.
      expect(await fits(page)).toBe(true)
      await picture(page, '01-call')

      // Every other conversation is one row away, beside the inbox.
      await page.locator('[data-pw-conversations]').click()
      expect((await handed(page)).conversations).toBe(true)
    }, 60_000)

    it('finds something in any module of the Space from wherever the person is, and opens it (TC-UI-01)', async () => {
      // Something to find, in more than one module, that nothing else made before is called.
      const made = await freshDoc('星图巡检手册', '巡检的步骤。')
      await freshWork('星图巡检：校准透镜')
      const page = await open(host().owner, hashOf.doc(space(), docId()))
      await settle(page, 'doc')
      const palette = page.locator('[data-pw-search]')
      const found = palette.locator('[data-pw-search-hit]')
      // The keys open it from inside a document, and the question is what is being written the moment after.
      await page.keyboard.press('ControlOrMeta+K')
      await palette.waitFor()
      await watching(palette.locator('[data-pw-search-text]')).toBeFocused()
      await page.keyboard.type('星图')
      await watching(found).toHaveCount(2)
      // …across more than one module, each said by its own name, and the words looked for marked where they are.
      const modules = await found.evaluateAll((ones) =>
        ones.map((one) => one.getAttribute('data-pw-search-hit')),
      )
      expect([...modules].sort()).toEqual(['doc', 'work'])
      const titles = modules.map((module) =>
        module === 'doc' ? '星图巡检手册' : '星图巡检：校准透镜',
      )
      await watching(found).toContainText(titles)
      expect(await palette.locator('mark[data-cw-palette-word]').allTextContents()).toEqual([
        '星图',
        '星图',
      ])
      expect(await palette.locator('[data-cw-tone]').allTextContents()).toEqual(
        modules.map((module) => (module === 'doc' ? '协同文档' : '工作项')),
      )
      // The first is what Enter opens; a key down marks the next, until the document is the one marked…
      const document = modules.indexOf('doc')
      await watching(found.nth(0)).toHaveAttribute('aria-selected', 'true')
      for (let step = 0; step < document; step++) await page.keyboard.press('ArrowDown')
      await watching(found.nth(document)).toHaveAttribute('aria-selected', 'true')
      if (document > 0) await watching(found.nth(0)).toHaveAttribute('aria-selected', 'false')
      await picture(page, '01-search')
      // …and Enter opens it: the page of that document.
      await page.keyboard.press('Enter')
      await palette.waitFor({ state: 'detached' })
      await settle(page, 'doc')
      const opened = hashOf.doc(space(), idOf(made))
      expect(page.url()).toContain(opened)
      await watching(page.locator('[data-pw-page="doc"]')).toContainText('星图巡检手册')

      // Escape puts it away without going anywhere.
      await page.keyboard.press('ControlOrMeta+K')
      await palette.waitFor()
      await page.keyboard.press('Escape')
      await palette.waitFor({ state: 'detached' })
      expect(page.url()).toContain(opened)

      // The row opens it for whoever does not know the keys. A question nothing answers says so…
      await page.locator('[data-pw-tool="search"]').click()
      await palette.waitFor()
      await page.keyboard.type('没有这个词组')
      await watching(palette).toContainText('没有找到「没有这个词组」')
      expect(await found.count()).toBe(0)
      // …and the shade puts it away.
      await page.mouse.click(4, 4)
      await palette.waitFor({ state: 'detached' })
      expect(page.url()).toContain(opened)
    }, 60_000)

    it('is three columns on a desk and one on a phone (TC-UI-02)', async () => {
      const see: [string, (page: Page) => Promise<void>][] = [
        ['doc', async () => undefined],
        [
          'board',
          async (page) => {
            await byRow(page, 'board', 'Core')
            // The board's columns are side by side, and none is over another.
            const edges = await page.locator('[data-pw-column]').evaluateAll((nodes) =>
              nodes.map((node) => {
                const box = node.getBoundingClientRect()
                return [box.left, box.right] as const
              }),
            )
            expect(edges.length).toBeGreaterThan(3)
            for (let at = 1; at < edges.length; at++)
              expect(edges[at - 1]![1], 'a column over another').toBeLessThanOrEqual(
                edges[at]![0] + 0.5,
              )
          },
        ],
        [
          'work',
          async (page) => {
            await page.locator('[data-cw-work-card]', { hasText: '修复多跳' }).click()
            await settle(page, 'work')
          },
        ],
      ]
      for (const size of [DESK, LAPTOP, PHONE]) {
        const page = await open(host().owner, hashOf.doc(space(), docId()), { size })
        for (const [kind, look] of see) {
          await look(page)
          await settle(page, kind)
          // A wide reading surface opens the context panel; the board keeps every lane available.
          await watching(page.locator('[data-cw-drawer]')).toHaveCount(
            size !== PHONE && kind !== 'board' ? 1 : 0,
          )
          expect(await fits(page), `${kind} at ${size.width}`).toBe(true)
        }
        if (size === PHONE) {
          // One column. The resource column is drawn over the page when asked
          // for, and goes away when the person goes somewhere.
          await watching(page.locator('[data-cw-menu]')).toBeVisible()
          await watching(page.locator('[data-cw-column]')).toBeHidden()
          await page.locator('[data-pw-menu-toggle]').click()
          await watching(page.locator('[data-cw-column]')).toBeVisible()
          await page.locator('[data-pw-tool="inbox"]').click()
          await settle(page, 'inbox')
          await watching(page.locator('[data-cw-column]')).toBeHidden()
        } else {
          // The drawer opens beside the page, and shuts again.
          await page.locator('[data-pw-open-drawer]').click()
          await watching(page.locator('[data-cw-drawer]')).toBeVisible()
          await watching(page.locator('[data-cw-drawer-body]')).toBeVisible()
          await page.locator('[data-cw-drawer-close]').click()
          await watching(page.locator('[data-cw-drawer]')).toHaveCount(0)
        }
        await picture(page, `02-${size.width}`)
        await page.close()
      }
    }, 120_000)

    it('keeps every surface inside its column from a wide desk to a tablet (TC-UI-02)', async () => {
      const views = [
        ['overview', () => hashOf.overview(space())],
        ['doc', () => hashOf.doc(space(), docId())],
        ['work', () => hashOf.work(space(), itemId())],
        ['board', () => hashOf.board(space(), projectId())],
        ['inbox', () => hashOf.inbox()],
        ['settings', () => hashOf.settings()],
      ] as const
      for (const width of [2000, 1440, 1280]) {
        for (const [kind, hash] of views) {
          const page = await open(host().owner, hash(), {
            size: { width, height: 900 },
          })
          await settle(page, kind)
          expect(await fits(page), `${kind} at ${width}`).toBe(true)
          // The resource column and its tools never run past the column into the page.
          const column = await page.locator('[data-cw-column]').boundingBox()
          const tools = await page.locator('[data-cw-tools]').boundingBox()
          expect(
            tools ? tools.x + tools.width : 0,
            `column overflow at ${width}`,
          ).toBeLessThanOrEqual((column ? column.x + column.width : 0) + 0.5)
          await page.close()
        }
      }
    }, 180_000)

    it('gives the page the whole column and draws the drawer over it when three columns do not fit (TC-UI-02)', async () => {
      for (const width of [1024, 768]) {
        const page = await open(host().owner, hashOf.doc(space(), docId()), {
          size: { width, height: 900 },
        })
        try {
          await settle(page, 'doc')
          const main = page.locator('[data-cw-main]')
          const before = await main.boundingBox()
          await page.locator('[data-pw-open-drawer]').click()
          await watching(page.locator('[data-cw-drawer]')).toBeVisible()
          const drawer = await page.locator('[data-cw-drawer]').boundingBox()
          expect(drawer?.width, `drawer width at ${width}`).toBeLessThanOrEqual(380)
          // Drawn over the page, and not beside it: the reading column keeps its room.
          expect(await main.boundingBox(), `main moved at ${width}`).toEqual(before)
          expect(await fits(page), `overflow at ${width}`).toBe(true)
          await page.locator('[data-cw-drawer-close]').click()
          await watching(page.locator('[data-cw-drawer]')).toHaveCount(0)
        } finally {
          await page.close()
        }
      }
    }, 120_000)

    it('keeps every surface inside a phone, and the column inside itself (TC-UI-02)', async () => {
      const views = [
        ['overview', () => hashOf.overview(space())],
        ['doc', () => hashOf.doc(space(), docId())],
        ['board', () => hashOf.board(space(), projectId())],
        ['inbox', () => hashOf.inbox()],
        ['settings', () => hashOf.settings()],
      ] as const
      for (const width of [768, 390]) {
        for (const [kind, hash] of views) {
          const page = await open(host().owner, hash(), {
            size: { width, height: 844 },
          })
          try {
            await settle(page, kind)
            expect(await fits(page), `${kind} at ${width}`).toBe(true)
            if (width === 768) {
              const column = await page.locator('[data-cw-column]').boundingBox()
              const tools = await page.locator('[data-cw-tools]').boundingBox()
              expect(
                tools ? tools.x + tools.width : 0,
                `column overflow at ${width}`,
              ).toBeLessThanOrEqual((column ? column.x + column.width : 0) + 0.5)
            }
          } finally {
            await page.close()
          }
        }
      }
      // On a phone the column is drawn over the page, and its tools stay inside it.
      const page = await open(host().owner, hashOf.doc(space(), docId()), {
        size: PHONE,
      })
      try {
        await settle(page, 'doc')
        await watching(page.locator('[data-cw-menu]')).toBeVisible()
        await watching(page.locator('[data-cw-column]')).toBeHidden()
        await page.locator('[data-pw-menu-toggle]').click()
        await watching(page.locator('[data-cw-column]')).toBeVisible()
        const column = await page.locator('[data-cw-column]').boundingBox()
        const tools = await page.locator('[data-cw-tools]').boundingBox()
        expect(tools ? tools.x + tools.width : 0).toBeLessThanOrEqual(
          (column ? column.x + column.width : 0) + 0.5,
        )
        expect(await fits(page)).toBe(true)
      } finally {
        await page.close()
      }
    }, 180_000)

    it('adapts the collaboration area to a narrow desktop host without resizing the window', async () => {
      const page = await open(host().owner, hashOf.doc(space(), docId()), { locale: 'en' })
      try {
        await settle(page, 'doc')
        const menu = page.locator('[data-pw-menu-toggle]')
        const column = page.locator('[data-cw-column]')
        await watching(menu).toBeHidden()
        await watching(column).toBeVisible()
        await page.locator('[data-pw-open-drawer]').click()
        const drawer = page.locator('[data-cw-drawer]')
        await watching(drawer).toBeVisible()
        expect((await drawer.boundingBox())?.width).toBeLessThanOrEqual(360)
        await page.locator('[data-cw-drawer-close]').click()

        // DSH's own sidebar and other panels can leave a small slot inside a wide window.
        const shell = page.locator('.pw')
        await shell.evaluate((node) => {
          node.setAttribute('data-pw-mode', 'desktop')
          node.style.width = '680px'
        })
        expect(await page.evaluate(() => innerWidth)).toBe(DESK.width)
        await watching(menu).toBeVisible()
        await watching(column).toBeHidden()
        await menu.click()
        await watching(column).toBeVisible()
        await shell.evaluate((node) => {
          node.style.width = ''
        })
        await watching(column).toBeVisible()
        await watching(page.locator('[data-pw-menu-shade]')).toBeHidden()
      } finally {
        await page.close()
      }
    }, 60_000)

    it('says whose it is in the open, and shows a person and a partner the same way (TC-UI-11)', async () => {
      const domain = host().host.domain
      // On every page of the Space: kept by a host, and said to be — and never
      // said to be what it is not.
      const page = await open(host().owner, hashOf.overview(space()))
      for (const [kind, hash] of [
        ['overview', hashOf.overview(space())],
        ['doc', hashOf.doc(space(), docId())],
        ['board', hashOf.board(space(), projectId())],
        ['work', hashOf.work(space(), itemId())],
        ['drive', hashOf.drive(space())],
      ] as const) {
        await page.goto(await pageFor(host(), host().owner, hash))
        await settle(page, kind)
        await watching(page.locator('[data-cw-head] [data-cw-trust]')).toContainText(
          `Host: ${domain}`,
        )
        expect(await read(page)).not.toContain('E2EE')
      }

      // The partner is in the Space, and says something under a piece of work;
      // so does the person.
      await join(host().partner)
      const made = await freshWork('人和搭档一起看')
      await run(host().partner, made.uri, 'work.comment', { text: '这一步我来。' })
      await run(host().owner, made.uri, 'work.comment', { text: '好，我来核对。' })
      await page.goto(await pageFor(host(), host().owner, hashOf.work(space(), made.item_id)))
      await settle(page, 'work')
      await page.locator('[data-pw-open-discussion]').click()
      await watching(page.locator('[data-pw-comment]')).toHaveCount(2, IN_A_MOMENT)
      // The same shape for both — every element, its class, its line, its
      // corner, its shadow — ...
      const shape = (): Promise<string[]> =>
        page.evaluate(() =>
          [...document.querySelectorAll('[data-pw-comment]')].map((comment) =>
            [...comment.querySelectorAll('*')]
              .map((one) => {
                const style = getComputedStyle(one)
                return [
                  one.tagName,
                  one.className,
                  style.border,
                  style.outline,
                  style.boxShadow,
                  style.borderRadius,
                  style.fontWeight,
                  style.textDecoration,
                ].join('~')
              })
              .join('|'),
          ),
        )
      const [person, partner] = await shape()
      expect(person).toBe(partner)
      expect(
        (await page.locator('[data-pw-comment] [data-cw-comment-who]').allInnerTexts()).sort(),
      ).toEqual(['coworker', 'nick'])
      // ... and no mark anywhere in the page that would tell the two apart.
      const html = await page.content()
      expect(html).not.toMatch(/robot|android|🤖|\bAI\b|机器人/i)
      expect(html).not.toMatch(/data-pw-kind|data-pw-account-kind|pw-is-agent|pw-kind-agent/)
      await picture(page, '11-equal')
    }, 90_000)

    it('reads in both languages, and leaves no word as a key (TC-UI-12)', async () => {
      const pages: [string, string][] = [
        ['overview', hashOf.overview(space())],
        ['doc', hashOf.doc(space(), docId())],
        ['board', hashOf.board(space(), projectId())],
        ['work', hashOf.work(space(), itemId())],
        ['drive', hashOf.drive(space())],
        ['inbox', hashOf.inbox()],
        ['settings', hashOf.settings()],
      ]
      for (const locale of ['zh-CN', 'en'] as const) {
        const page = await open(host().owner, pages[0]![1], { locale })
        for (const [kind, hash] of pages) {
          await page.evaluate((to) => {
            location.hash = to
          }, hash)
          await settle(page, kind)
          const read = await page.evaluate(() => document.body.innerText)
          // No word left as a key, and no placeholder left unfilled.
          expect(read, `${locale} at ${kind}`).not.toMatch(/platform\.ui\.|\{\{/)
          // The language is the one asked for, on every page.
          expect(read.includes('统一收件箱'), `${locale} at ${kind}`).toBe(locale === 'zh-CN')
          expect(read.includes('Inbox'), `${locale} at ${kind}`).toBe(locale === 'en')
          expect(await fits(page), `${kind} in ${locale}`).toBe(true)
        }
        // Handles keep what they are, in both.
        expect(await read(page)).toContain(`${host().owner.handle}@${host().owner.home_domain}`)
        await picture(page, `12-${locale}`)
      }
    }, 120_000)
  },
)
