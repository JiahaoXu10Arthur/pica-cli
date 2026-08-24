import Checkbox from '@inquirer/checkbox'
import Select from '@inquirer/select'
import path from 'node:path'
import fs from 'node:fs'
import pico from 'picocolors'
import { log } from './utils'
import { Comic, Episode } from './types'

/**
 * 分页多选框的按键提示。
 *
 * 和上游那句「<enter> 确认」不同，这里必须说清回车是「进入下一步」——
 * 一页什么都不勾也可以直接回车去翻页，否则用户在中间页会以为自己被困住了。
 * 另外 <a> 只对当前页生效，文案要写明。
 */
const pagedTip = ` (${[
    `${pico.cyan('<space>')} 选中`,
    `${pico.cyan('<a>')} 本页全选`,
    `${pico.cyan('<i>')} 反选`,
    `${pico.cyan('<enter>')} 下一步：翻页 / 确认 / 返回`
].join(', ')})`

/**
 * inquirer 把 instructions 拼在 message 那一行，并且**按下第一个键后就隐藏**。
 * 提示一消失该行变短，原本折行的话整个列表会往上跳一行，很晃眼。
 *
 * 所以关掉内置的（instructions: false），改成固定占一行放进 message ——
 * 位置固定、永不消失，行数也就恒定了。
 */
function withTip(message: string, tip: string) {
    return `${message}\n${tip}`
}

/** 「返回主菜单」哨兵值 */
export const BACK = 'ZBACK' as const
export type Back = typeof BACK

export type PageResult = { docs: Comic[]; pages: number }
export type PageFetcher = (page: number) => Promise<PageResult>

/**
 * 下载队列的对外接口。
 *
 * 漫画列表本身不关心队列怎么存，只需要知道「现在有多少」「怎么下」「怎么清空」。
 */
export type CartControl = {
    /** 队列摘要，例如 "3 部 / 27 章"；空队列返回 null */
    summary: () => string | null
    download: () => Promise<void>
    clear: () => void
}

/**
 * 分页浏览漫画列表。
 *
 * 单选进入某一本挑章节，挑完加进队列并回到**原来那一页**继续逛；
 * 攒够了再从菜单里一次性下载。翻页项和列表在同一个单选菜单里 ——
 * 单选响应回车，不需要 <space> 打勾。
 */
export async function browseComics(
    fetchPage: PageFetcher,
    message: string,
    onEnter: (comic: Comic) => Promise<void>,
    cart?: CartControl
): Promise<void> {
    let page = 1

    // 缓存当前页：从漫画里出来后光标要停回刚进过的那本，而 Select 的 default
    // 是按引用严格相等匹配的，重新请求会拿到全新对象、引用对不上。
    // 顺带省掉一次多余的接口调用。
    let cachedPage = 0
    let cached: PageResult = { docs: [], pages: 1 }
    let cursor: Comic | undefined

    for (;;) {
        if (cachedPage !== page) {
            cached = await fetchPage(page)
            cachedPage = page
            cursor = undefined // 换页了，光标回到页首
        }
        const res = cached
        const totalPages = Math.max(1, res.pages || 1)

        // 排除分类是客户端过滤，整页被滤空是正常的 —— 自动往后翻，
        // 别往回翻（两页都空会来回弹）
        if (res.docs.length === 0) {
            if (page < totalPages) {
                log.log(
                    `第 ${page}/${totalPages} 页没有符合条件的漫画，继续往后找`
                )
                page++
                continue
            }
            log.log('没有符合条件的漫画')
            return
        }

        const summary = cart ? cart.summary() : null

        const choices: { name: string; value: Comic | string }[] = res.docs.map(
            (c) => ({ name: c.title.trim(), value: c })
        )

        if (page < totalPages) {
            choices.push({ name: '下一页 >>', value: 'next' })
        }
        if (page > 1) {
            choices.push({ name: '<< 上一页', value: 'prev' })
        }
        if (summary) {
            choices.push({
                name: pico.green(`▶ 开始下载队列 (${summary})`),
                value: 'checkout'
            })
            choices.push({ name: `清空队列 (${summary})`, value: 'clear' })
        }
        choices.push({ name: '返回主菜单', value: 'back' })

        const picked = await Select({
            message: `${message} [第${page}/${totalPages}页]${
                summary ? ` — 队列: ${pico.green(summary)}` : ''
            }`,
            pageSize: 30,
            loop: true,
            choices,
            default: cursor
        })

        if (picked === 'next') {
            page++
            continue
        }
        if (picked === 'prev') {
            page--
            continue
        }
        if (picked === 'checkout') {
            await cart!.download()
            continue
        }
        if (picked === 'clear') {
            cart!.clear()
            log.info('队列已清空')
            continue
        }
        if (picked === 'back') {
            // 队列里还有东西就别默默丢掉
            if (summary) {
                const act = await Select({
                    message: `队列里还有 ${summary} 没下载`,
                    choices: [
                        { name: '先下载，再返回主菜单', value: 'download' },
                        { name: '丢弃队列，返回主菜单', value: 'drop' },
                        { name: '留在这个列表', value: 'stay' }
                    ]
                })
                if (act === 'stay') continue
                if (act === 'download') {
                    await cart!.download()
                    return
                }
                cart!.clear()
            }
            return
        }

        // 记住光标，出来后停回这一本
        cursor = picked as Comic
        await onEnter(cursor)
        // 这一本处理完，回到当前页继续浏览
    }
}

export type EpisodePickResult =
    | { action: 'confirm'; episodes: Episode[] }
    | { action: 'back' }

/**
 * 分页挑选章节。
 *
 * 章节列表已经整份在内存里，这里只做客户端切页。多选框每次只渲染一页，
 * 避免超出终端高度后要靠滚动 —— 滚轮滚的是回滚缓冲，一按方向键 inquirer
 * 就地重绘，视图会弹回去。翻页/确认放在独立的单选菜单里。
 *
 * `preselected` 用于重新进入同一本漫画时回显上次的勾选，可以在此基础上增删。
 * 确认时返回 `confirm`（空数组表示把这本从队列里去掉），放弃时返回 `back`。
 */
export async function pickEpisodes(
    episodes: Episode[],
    label: (ep: Episode) => string,
    isDownloaded: (ep: Episode) => boolean,
    message: string,
    preselected: Episode[] = [],
    pageSize = 20
): Promise<EpisodePickResult> {
    const totalPages = Math.max(1, Math.ceil(episodes.length / pageSize))
    let page = 1
    const picked: Episode[] = [...preselected]

    for (;;) {
        const slice = episodes.slice((page - 1) * pageSize, page * pageSize)

        const selected = await Checkbox({
            message: withTip(
                `${message} [第${page}/${totalPages}页 已选${picked.length}]`,
                pagedTip
            ),
            pageSize: pageSize + 2,
            loop: true,
            instructions: false,
            // 已下载的章节照样列出来并打勾标记，但**依然可选** ——
            // 从列表里抹掉就看不出下没下过；用 disabled 标灰又会导致想重下也选不了，
            // 而且方向键会跳过它们
            choices: slice.map((ep) => {
                const done = isDownloaded(ep)
                return {
                    name: done
                        ? `${pico.green('✓')} ${pico.dim(label(ep))}`
                        : `  ${label(ep)}`,
                    value: ep,
                    checked: picked.some((p) => p.id === ep.id)
                }
            })
        })

        // 本页勾选结果覆盖本页范围内的累计，这样取消勾选才会生效
        for (const ep of slice) {
            const i = picked.findIndex((p) => p.id === ep.id)
            if (i >= 0) picked.splice(i, 1)
        }
        for (const ep of selected) {
            if (!picked.some((p) => p.id === ep.id)) picked.push(ep)
        }

        // 把「最可能想做的事」排在第一位 —— 光标默认停在首项。
        // 选了章节就是去确认，没选就是翻页或走人；不能反过来把人困在这儿。
        const hasPicks = picked.length > 0
        const navChoices = []

        if (hasPicks) {
            navChoices.push({
                name: `${pico.green('✔')} 加入队列 (已选${picked.length})，回列表继续挑别的`,
                value: 'done'
            })
        }
        if (page < totalPages) {
            navChoices.push({ name: '下一页 >>', value: 'next' })
        }
        if (page > 1) {
            navChoices.push({ name: '<< 上一页', value: 'prev' })
        }
        if (!hasPicks && preselected.length > 0) {
            // 本来在队列里，这次全取消了 —— 得给个确认移除的出口
            navChoices.push({ name: '从队列中移除这本', value: 'done' })
        }
        navChoices.push({
            name: hasPicks ? '放弃这次选择，回漫画列表' : '回漫画列表',
            value: 'back'
        })

        const nav = await Select({
            message: `第${page}/${totalPages}页 — 下一步？`,
            choices: navChoices
        })

        if (nav === 'next') {
            page++
            continue
        }
        if (nav === 'prev') {
            page--
            continue
        }
        if (nav === 'back') return { action: 'back' }
        // 按原顺序返回，不受跨页勾选顺序影响
        return {
            action: 'confirm',
            episodes: episodes.filter((ep) =>
                picked.some((p) => p.id === ep.id)
            )
        }
    }
}

// ---------------------------------------------------------------------------
// 全局排除分类
//
// 和搜索筛选是两回事：搜索筛选是「这次搜索发给接口的参数」，
// 排除是「我永远不想看到这类内容」的长期偏好，对所有列表一律生效。
// 因此单独存一个文件，不跟搜索参数混在一起。
// ---------------------------------------------------------------------------

const EXCLUDE_FILE = '.pica-exclude.json'
const excludePath = () => path.resolve(process.cwd(), EXCLUDE_FILE)

export function loadExcludes(): string[] {
    try {
        const raw = JSON.parse(fs.readFileSync(excludePath(), 'utf8'))
        return Array.isArray(raw.excludes) ? raw.excludes : []
    } catch {
        // 兼容早期版本：排除项曾经和搜索参数存在同一个文件里
        try {
            const old = JSON.parse(fs.readFileSync(filterPath(), 'utf8'))
            return Array.isArray(old.excludes) ? old.excludes : []
        } catch {
            return []
        }
    }
}

export function saveExcludes(excludes: string[]) {
    try {
        fs.writeFileSync(
            excludePath(),
            JSON.stringify({ excludes }, null, 2),
            'utf8'
        )
    } catch {
        // 存不下就算了
    }
}

/** 按排除表过滤漫画列表。接口不支持排除，只能拿到结果后自己滤 */
export function applyExcludes(docs: Comic[], excludes: string[]): Comic[] {
    if (excludes.length === 0) return docs
    return docs.filter(
        (c) => !(c.categories || []).some((t) => excludes.includes(t))
    )
}

/** 全局设置：选择永远不想看到的分类 */
export async function chooseExcludes(
    getCategories: () => Promise<string[]>,
    helpTip: string
): Promise<void> {
    const current = loadExcludes()
    const list = await getCategories()
    if (list.length === 0) {
        log.warn('未获取到分类列表')
        return
    }

    const chosen = await Checkbox({
        message: withTip(
            '排除分类 — 勾中的不会出现在任何列表里 (搜索/收藏夹/排行榜)',
            helpTip
        ),
        pageSize: 30,
        loop: true,
        instructions: false,
        choices: list.map((t) => ({
            name: t,
            value: t,
            checked: current.includes(t)
        }))
    })

    saveExcludes(chosen)
    log.info(
        chosen.length
            ? `已排除 ${pico.yellow(String(chosen.length))} 个分类: ${chosen.join('/')}`
            : '已清空排除列表'
    )
}

/**
 * 单次搜索的参数 —— 这些是直接发给接口的，只影响本次搜索。
 * 全局的「不想看到哪些分类」是另一回事，见上面的 loadExcludes。
 */
export type SearchFilter = {
    sort: string
    /** 只看这些分类（走接口的 categories 参数）；空 = 全部 */
    cats: string[]
}

const FILTER_FILE = '.pica-filter.json'
const filterPath = () => path.resolve(process.cwd(), FILTER_FILE)

export function loadFilter(): SearchFilter {
    try {
        const raw = JSON.parse(fs.readFileSync(filterPath(), 'utf8'))
        return {
            sort: raw.sort || 'ld',
            cats: Array.isArray(raw.cats) ? raw.cats : []
        }
    } catch {
        return { sort: 'ld', cats: [] }
    }
}

export function saveFilter(filter: SearchFilter) {
    try {
        fs.writeFileSync(filterPath(), JSON.stringify(filter, null, 2), 'utf8')
    } catch {
        // 存不下就算了，不影响本次搜索
    }
}

const SORTS = [
    { name: '最多爱心', value: 'ld' },
    { name: '最多绅士指名', value: 'vd' },
    { name: '新到旧', value: 'dd' },
    { name: '旧到新', value: 'da' }
]

/** 搜索筛选菜单。设置存到 .pica-filter.json，下次自动沿用。 */
export async function chooseFilter(
    getCategories: () => Promise<string[]>,
    helpTip: string
): Promise<SearchFilter | Back> {
    const filter = loadFilter()

    for (;;) {
        const sortName = (
            SORTS.find((s) => s.value === filter.sort) || SORTS[0]
        ).name
        const catName = filter.cats.length ? filter.cats.join('/') : '全部'

        const act = await Select({
            message: `搜索筛选 — 排序: ${sortName} | 只看分类: ${catName}`,
            choices: [
                { name: '开始搜索', value: 'go' },
                { name: '更改排序', value: 'sort' },
                { name: '更改分类', value: 'cats' },
                { name: '返回主菜单', value: 'back' }
            ]
        })

        if (act === 'back') return BACK
        if (act === 'go') {
            saveFilter(filter)
            return filter
        }
        if (act === 'sort') {
            filter.sort = await Select({ message: '排序方式', choices: SORTS })
            saveFilter(filter)
        }
        if (act === 'cats') {
            const list = await getCategories()
            if (list.length === 0) {
                log.warn('未获取到分类列表')
                continue
            }
            filter.cats = await Checkbox({
                message: withTip('只看这些分类 (一个都不选 = 全部)', helpTip),
                pageSize: 30,
                loop: true,
                instructions: false,
                choices: list.map((t) => ({
                    name: t,
                    value: t,
                    checked: filter.cats.includes(t)
                }))
            })
            saveFilter(filter)
        }
    }
}
