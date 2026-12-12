/**
 * 前端消息摄取策略（纯函数，便于直接单测）。
 *
 * 核心原则：尾楼延迟定稿（Commit-on-Advance）
 *   - 聊天的最后一条若是 AI 回复（非用户、非系统），视为「待确认草稿」：
 *     用户可能马上点击 Regenerate、Swipe 翻卡或直接删除它；
 *     因此在用户发送下一条消息推进对话前，不把这条尾楼送去抽取记忆。
 *   - 只要用户发送下一条消息（尾楼变为用户消息），上一轮最终保留的 AI 回复
 *     自动落入已定稿前缀（0 .. chat.length - 2），随本轮消息一起入库并抽取记忆。
 */

/**
 * 将 SillyTavern chat 切片映射为服务端 /api/ingest 需要的消息格式。
 * @param {Array<object>} slice
 * @param {number} [baseIndex=0]
 */
export function mapMessages(slice, baseIndex = 0) {
    return (slice ?? []).map((m, i) => ({
        floorIndex: baseIndex + i,
        name: m?.name ?? '',
        isUser: Boolean(m?.is_user),
        isSystem: Boolean(m?.is_system),
        content: String(m?.mes ?? ''),
        sendDate: m?.send_date ?? null,
        swipeId: m?.swipe_id ?? null,
    }));
}

/**
 * 判断一条 ST 消息是否属于“待确认草稿态 AI 回复”。
 * @param {object|undefined} msg
 */
export function isUncommittedAssistantTail(msg) {
    if (!msg) return false;
    return !msg.is_user && !msg.is_system;
}

/**
 * 计算本次应同步到后端的已定稿消息窗口。
 *
 * @param {Array<object>} chat SillyTavern 当前 chat 数组
 * @param {{ full?: boolean, includeTail?: boolean, windowSize?: number }} [opts]
 * @returns {{
 *   messages: Array<object>,
 *   chatLength: number,
 *   fullSync: boolean,
 *   deferredTail: boolean,
 * }}
 */
export function selectCommittedMessages(chat, { full = false, includeTail = false, windowSize = 12 } = {}) {
    const list = Array.isArray(chat) ? chat : [];
    const last = list.length > 0 ? list[list.length - 1] : null;
    const deferTail = !includeTail && isUncommittedAssistantTail(last);
    const committedLen = deferTail ? list.length - 1 : list.length;
    const committed = list.slice(0, committedLen);
    const baseIndex = full ? 0 : Math.max(0, committed.length - windowSize);
    const slice = full ? committed : committed.slice(baseIndex);
    return {
        messages: mapMessages(slice, baseIndex),
        chatLength: committedLen,
        fullSync: Boolean(full),
        deferredTail: deferTail,
    };
}

/**
 * 合并防抖窗口内的多次 scheduleIngest 请求，确保 full: true 与显式 deleted 不会被后续增量请求覆盖。
 * @param {object|null} pending
 * @param {object} next
 */
export function mergeIngestOptions(pending, next = {}) {
    const prev = pending ?? {};
    const prevDeleted = Array.isArray(prev.deleted) ? prev.deleted : [];
    const nextDeleted = Array.isArray(next.deleted) ? next.deleted : [];
    const mergedDeleted = prevDeleted.length || nextDeleted.length
        ? [...prevDeleted, ...nextDeleted]
        : null;
    return {
        full: Boolean(prev.full || next.full),
        includeTail: Boolean(prev.includeTail || next.includeTail),
        silent: prev.silent === false || next.silent === false ? false : true,
        deleted: mergedDeleted,
    };
}
