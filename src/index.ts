import { Pica } from './sdk'
import {
    log,
    mark,
    loadEnv,
    filterEpisodes,
    filterPictures,
    isValidComicId,
    selectChapterByInput
} from './utils'
import {
    BACK,
    browseComics,
    chooseFilter,
    pickEpisodes,
    chooseExcludes,
    loadExcludes,
    applyExcludes,
    CartControl
} from './ui'
import ora from 'ora'
import Input from '@inquirer/input'
import Password from '@inquirer/password'
import Select from '@inquirer/select'
import ProgressBar from 'progress'
import { Comic, Episode } from './types'
import pLimit from 'p-limit'
import pico from 'picocolors'
import Table from 'cli-table3'

loadEnv()

const keysTip = [
    `${pico.cyan('<space>')} 选中`,
    `${pico.cyan('<a>')} 全选`,
    `${pico.cyan('<i>')} 反选`,
    `${pico.cyan('<enter>')} 确认`
]
const checkboxHelpTip = ` (${keysTip.join(', ')})`

/** 排行榜接口一次返回全部，这里在客户端切页 */
const LEADERBOARD_PAGE_SIZE = 20

/** 队列里的一条：某本漫画的某个章节，以及它最终要落进的目录名 */
type CartPick = { ep: Episode; dir: string }
type CartItem = { comic: Comic; picks: CartPick[] }

async function main() {
    const {
        PICA_ACCOUNT,
        PICA_PASSWORD,
        PICA_DL_CONTENT,
        PICA_DL_CHAPTER,
        PICA_DL_FAV_PAGE,
        PICA_DL_CONCURRENCY,
        PICA_DL_LB_TT,
        PICA_PRINT_FAVS,
        PICA_IN_GITHUB
    } = process.env
    const PICA_DL_SEARCH_KEYWORDS = process.env.PICA_DL_SEARCH_KEYWORDS?.trim()

    /** 无人值守模式：跳过所有交互式选择，行为与上游一致 */
    const unattended = Boolean(PICA_IN_GITHUB)

    const account =
        PICA_ACCOUNT ||
        (await Input({
            message: '请输入账户名称',
            transformer: (val) => val.trim()
        }))
    const password =
        PICA_PASSWORD ||
        (await Password({
            message: '请输入账户密码',
            mask: true
        }))

    const spinner = ora('正在登录哔咔').start()
    const pica = new Pica()
    await pica.login(account, password)
    spinner.stop()

    if (PICA_PRINT_FAVS) {
        const res = await pica.favoritesAll()
        const table = new Table({ head: ['cid', 'title'] })
        res.comics.forEach((item) => table.push([item._id, item.title]))
        console.log('收藏夹全部漫画信息：')
        console.log(table.toString())
    }

    const getCategories = async () => {
        const res = (await pica.categories()) as {
            categories?: { title: string }[]
        }
        return (res?.categories || []).map((c) => c.title).filter(Boolean)
    }

    // ---- 下载队列 ----
    const cart: CartItem[] = []
    const cartChapters = () =>
        cart.reduce((sum, item) => sum + item.picks.length, 0)
    const cartSummary = () =>
        cart.length ? `${cart.length} 部 / ${cartChapters()} 章` : null

    /**
     * 取一本漫画的章节信息。
     *
     * 同一本漫画里可能有多个章节标题完全相同（ID 不同）。直接拿标题当目录名
     * 会让它们写进同一个文件夹、图片互相覆盖，所以重名的额外带上 order 区分。
     */
    const inspectComic = async (comic: Comic) => {
        const title = comic.title.trim()
        const cid = comic._id

        spinner.start('正在获取章节信息')

        // 上游是 .catch(() => [])，把「请求失败」和「真的没有章节」混成同一种结果，
        // 出问题时完全无从判断。这里区分开，并且失败会重试 —— SDK 自带的
        // retryMap 只对图片下载生效，章节请求失败一次就放弃了。
        let allEpisodes: Episode[] | null = null
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                allEpisodes = await pica.episodesAll(cid)
                break
            } catch (error) {
                if (error === 400) {
                    spinner.stop()
                    log.error(`「${title}」无法访问，可能已被哔咔禁止`)
                    return null
                }
                const reason = (error as Error)?.message ?? String(error)
                if (attempt === 3) {
                    spinner.stop()
                    log.error(
                        `获取「${title}」章节失败（已重试 3 次）: ${reason}`
                    )
                    return null
                }
                spinner.start(
                    `获取「${title}」章节失败，正在重试 ${attempt}/3 (${reason})`
                )
                await new Promise((r) => setTimeout(r, 800 * attempt))
            }
        }
        if (!allEpisodes) {
            spinner.stop()
            return null
        }

        const seenTitles = new Set<string>()
        const dupTitles = new Set<string>()
        for (const ep of allEpisodes) {
            const t = ep.title.trim()
            if (seenTitles.has(t)) dupTitles.add(t)
            seenTitles.add(t)
        }
        const episodeDir = (ep: Episode) => {
            const t = ep.title.trim()
            return dupTitles.has(t) ? `${t} #${ep.order}` : t
        }

        // 未下载的章节。PICA_DL_CHAPTER 的序号沿用上游语义：基于这份过滤后的列表
        const remaining = filterEpisodes(allEpisodes, cid)
        const remainingIds = new Set(remaining.map((ep) => ep.id))
        spinner.stop()

        return {
            title,
            cid,
            allEpisodes,
            remaining,
            episodeDir,
            isDownloaded: (ep: Episode) => !remainingIds.has(ep.id)
        }
    }

    /** 真正下载：一本漫画里指定的那些章节 */
    const downloadPicks = async (comic: Comic, picks: CartPick[]) => {
        const title = comic.title.trim()
        const cid = comic._id

        for (const { ep, dir } of picks) {
            spinner.start(`正在获取章节 ${pico.cyan(dir)} 的图片列表`)
            let pictures = await pica.picturesAll(cid, ep)
            // picturesAll 把 epTitle 设成了原始标题，这里换成去重后的目录名
            pictures.forEach((pic) => (pic.epTitle = dir))
            pictures = filterPictures(pictures, title, dir)
            spinner.stop()

            const bar = new ProgressBar(
                `${pico.cyan('➡️')} ${title} ${dir} [:bar] :current/:total`,
                {
                    incomplete: ' ',
                    width: 20,
                    total: pictures.length
                }
            )

            const concurrency = Number(PICA_DL_CONCURRENCY || 5)
            const limit = pLimit(concurrency)
            const tasks = pictures.map((pic) => {
                return limit(async () => {
                    await pica.download(pic.url, {
                        title: title,
                        epTitle: pic.epTitle,
                        picName: pic.name
                    })
                    return bar.tick()
                })
            })

            await Promise.all(tasks)
            mark(cid, ep.id)
        }

        log.success(`${title} 下载完成`)
    }

    /** 进入一本漫画挑章节，加进队列 —— 不立即下载，回列表还能继续挑别的 */
    const enterComic = async (comic: Comic) => {
        const info = await inspectComic(comic)
        if (!info) return // 失败原因已经打过日志了

        if (info.allEpisodes.length === 0) {
            log.log(`${info.title} 这本确实没有任何章节`)
            return
        }

        log.info(
            `${info.title} 共 ${pico.cyan(info.allEpisodes.length)} 章，` +
                `其中 ${pico.cyan(info.remaining.length)} 章未下载`
        )

        const index = cart.findIndex((item) => item.comic._id === info.cid)
        const existing = index >= 0 ? cart[index] : undefined

        let chosen: Episode[]
        if (PICA_DL_CHAPTER) {
            chosen = selectChapterByInput(PICA_DL_CHAPTER, info.remaining)
        } else {
            // 已在队列里的话回显上次的勾选，可以在此基础上增删
            const result = await pickEpisodes(
                info.allEpisodes,
                info.episodeDir,
                info.isDownloaded,
                `请选择「${info.title}」要下载的章节`,
                existing ? existing.picks.map((p) => p.ep) : []
            )
            if (result.action === 'back') return
            chosen = result.episodes
        }

        if (chosen.length === 0) {
            if (index >= 0) {
                cart.splice(index, 1)
                log.info(`已把「${info.title}」移出队列`)
            }
            return
        }

        const picks = chosen.map((ep) => ({ ep, dir: info.episodeDir(ep) }))
        if (index >= 0) {
            cart[index] = { comic, picks }
        } else {
            cart.push({ comic, picks })
        }
        log.success(
            `已加入队列：${info.title} ${picks.length} 章 — 当前队列 ${cartSummary()}`
        )
    }

    const cartControl: CartControl = {
        summary: cartSummary,
        download: async () => {
            if (cart.length === 0) return
            log.info(`开始下载队列：${cartSummary()}`)
            const items = cart.splice(0, cart.length)
            for (const item of items) {
                await downloadPicks(item.comic, item.picks)
            }
            log.success('队列下载完成')
        },
        clear: () => {
            cart.length = 0
        }
    }

    /** 无人值守：直接下这本漫画的全部未下载章节 */
    const downloadAllRemaining = async (comic: Comic) => {
        const info = await inspectComic(comic)
        if (!info) return
        const chosen = PICA_DL_CHAPTER
            ? selectChapterByInput(PICA_DL_CHAPTER, info.remaining)
            : info.remaining
        if (chosen.length === 0) {
            log.log(`${info.title} 没有未下载的章节`)
            return
        }
        await downloadPicks(
            comic,
            chosen.map((ep) => ({ ep, dir: info.episodeDir(ep) }))
        )
    }

    mainLoop: for (;;) {
        const excluded = loadExcludes()

        const answer =
            PICA_DL_CONTENT ||
            (await Select({
                message: '想下载哪些漫画？',
                choices: [
                    { name: '去搜索', value: 'search' },
                    { name: '收藏夹', value: 'favorites' },
                    { name: '排行榜', value: 'leaderboard' },
                    {
                        name: excluded.length
                            ? `设置 (已排除 ${excluded.length} 个分类)`
                            : '设置',
                        value: 'settings'
                    },
                    { name: '退出', value: 'exit' }
                ]
            }))

        if (answer === 'exit') break

        if (answer === 'settings') {
            await chooseExcludes(getCategories, checkboxHelpTip)
            continue mainLoop
        }

        // ---- 无人值守：保持上游的批量行为 ----
        if (unattended) {
            const comics: Comic[] = []

            if (answer === 'leaderboard') {
                comics.push(...(await pica.leaderboard(PICA_DL_LB_TT || 'H24')))
            }
            if (answer === 'favorites') {
                const res = await pica.favoritesAll(PICA_DL_FAV_PAGE)
                comics.push(...res.comics)
            }
            if (answer === 'search') {
                if (!PICA_DL_SEARCH_KEYWORDS) {
                    log.warn('没有输入搜索关键字')
                    return
                }
                for (const key of PICA_DL_SEARCH_KEYWORDS.split('#')) {
                    if (isValidComicId(key)) {
                        try {
                            const info = await pica.comicInfo(key)
                            info.title = info.title.trim()
                            comics.push(info)
                        } catch (error) {
                            log.error(`无效漫画ID ${key}`)
                        }
                    } else {
                        comics.push(...(await pica.searchAll(key)))
                    }
                }
            }

            // 全局排除对无人值守同样生效
            const queue = applyExcludes(comics, excluded)

            if (queue.length === 0) {
                log.log('没有找到相应的漫画')
                return
            }
            log.info(`${pico.cyan(queue.length)} 部漫画等待下载`)
            for (const comic of queue) {
                await downloadAllRemaining(comic)
            }
            break
        }

        // ---- 交互模式 ----
        if (answer === 'leaderboard') {
            const tt =
                PICA_DL_LB_TT ||
                (await Select({
                    message: '排行榜时间范围',
                    choices: [
                        { name: '日榜 (24小时)', value: 'H24' },
                        { name: '周榜 (7天)', value: 'D7' },
                        { name: '月榜 (30天)', value: 'D30' },
                        { name: '返回主菜单', value: 'back' }
                    ]
                }))
            if (tt === 'back') continue mainLoop

            spinner.start('正在获取排行榜')
            const res = await pica.leaderboard(tt)
            spinner.stop()

            // 排行榜是整份返回的，先排除再切页，页码才准
            const board = applyExcludes(res, excluded)

            await browseComics(
                async (page) => ({
                    docs: board.slice(
                        (page - 1) * LEADERBOARD_PAGE_SIZE,
                        page * LEADERBOARD_PAGE_SIZE
                    ),
                    pages: Math.max(
                        1,
                        Math.ceil(board.length / LEADERBOARD_PAGE_SIZE)
                    )
                }),
                '排行榜',
                enterComic,
                cartControl
            )

            if (PICA_DL_CONTENT) break
            continue mainLoop
        }

        if (answer === 'favorites') {
            // 按需分页拉取，不再一次性把整个收藏夹翻完
            await browseComics(
                async (page) => {
                    const res = await pica.favorites(page)
                    return {
                        docs: applyExcludes(res.docs, excluded),
                        pages: res.pages
                    }
                },
                '收藏夹',
                enterComic,
                cartControl
            )

            if (PICA_DL_CONTENT) break
            continue mainLoop
        }

        if (answer === 'search') {
            const inputStr = await Input({
                message: '请输入关键字或者漫画ID (多个用 # 隔开)',
                transformer: (val) => val.trim()
            })

            if (!inputStr) {
                log.warn('没有输入搜索关键字')
                if (PICA_DL_CONTENT) break
                continue mainLoop
            }

            const inputKeys = inputStr.split('#')

            // 漫画ID：直接进入这本漫画
            const bookIds = inputKeys.filter((k: string) => isValidComicId(k))
            for (const id of bookIds) {
                try {
                    const info = await pica.comicInfo(id)
                    info.title = info.title.trim()
                    await enterComic(info)
                } catch (error) {
                    log.error(`无效漫画ID ${id}`)
                }
            }

            // 关键字：先选筛选条件，再分页浏览结果
            const keywords = inputKeys.filter((k: string) => !isValidComicId(k))
            if (keywords.length > 0) {
                const filter = await chooseFilter(
                    getCategories,
                    checkboxHelpTip
                )
                if (filter === BACK) continue mainLoop

                for (const keyword of keywords) {
                    await browseComics(
                        async (page) => {
                            const res = await pica.search(
                                keyword,
                                page,
                                filter.sort,
                                filter.cats
                            )
                            return {
                                docs: applyExcludes(res.docs, excluded),
                                pages: res.pages
                            }
                        },
                        `「${keyword}」的搜索结果`,
                        enterComic,
                        cartControl
                    )
                }
            }

            // 通过漫画ID进来的可能还挂在队列里，别丢
            if (cart.length > 0) {
                await cartControl.download()
            }

            if (PICA_DL_CONTENT) break
            continue mainLoop
        }
    }
}

process.on('uncaughtException', (err) => {
    console.log()
    log.error(`${err.message}`)
    process.exit(0)
})

process.on('SIGINT', () => {
    console.log()
    process.exit(0)
})

main()
