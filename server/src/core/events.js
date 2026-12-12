/**
 * 事件日志（append-only）。
 *
 * 需求 4.2 / 4.6：原始消息使用 append-only 事件记录，是唯一事实源；
 * 编辑、删除、重生成、切换 swipe、分支复制会立即使受影响派生结果失效。
 * 本模块只追加事件，不做更新；派生记录的失效通过 invalidated 标记完成，
 * 用户“彻底删除”时由 MemoryService 走隐私清理例外（deletion epoch）。
 */

import { uuid } from '../util/ids.js';

/**
 * 白名单：用户显式创建、编辑、固定、手动恢复或外部导入的记忆，
 * 在自动消息删除/重生成/历史对账时一律豁免，避免误伤用户想保留的内容。
 * （注：手动新增的锚点自带 userLocked/userEdited/derivation.method='user'；
 * 规则从聊天消息自动抽出的 anchor 在原消息被用户删除时应允许随之失效。）
 */
export function isUserProtectedMemory(rec) {
    if (!rec) return false;
    return Boolean(
        rec.userLocked
        || rec.userEdited
        || rec.userRestored
        || rec.derivation?.method === 'user'
        || rec.derivation?.sourcePlugin,
    );
}

export class EventLog {
    /** @param {{ data: any, identities: any, logger?: object }} opts */
    constructor({ data, identities, logger }) {
        this.data = data;
        this.identities = identities;
        this.logger = logger ?? null;
    }

    /**
     * 摄取一批消息（增量或全量）。
     * @param {{
     *   chatId: string,
     *   branchId?: string,
     *   messages: Array<object>,
     *   fullSync?: boolean,
     *   chatLength?: number,
     *   deleted?: Array<object>,
     * }} input
     */
    ingest(input) {
        const chatId = input.chatId;
        const branchId = input.branchId ?? 'main';
        const messages = input.messages ?? [];
        const chatLength = Number.isInteger(input.chatLength) && input.chatLength >= 0 ? input.chatLength : null;
        const result = {
            accepted: 0,
            unchanged: 0,
            edited: 0,
            created: 0,
            deleted: 0,
            events: [],
            deletedMessageIds: [],
            editedMessageIds: [],
            invalidated: { memoryIds: [], summaryIds: [], messageIds: [] },
        };

        this.data.txn(() => {
            const seenMessageIds = new Set();
            const newFloors = [];
            const reusedFloors = new Set();

            for (const msg of messages) {
                const identity = this.identities.resolve(chatId, branchId, msg);
                seenMessageIds.add(identity.messageId);
                if (identity.isNew) {
                    if (Number.isInteger(msg.floorIndex)) newFloors.push(msg.floorIndex);
                    const event = this.#appendEvent({
                        chatId,
                        branchId,
                        messageId: identity.messageId,
                        variantId: msg.swipeId ?? null,
                        revision: identity.revision,
                        contentHash: identity.contentHash,
                        role: msg.isUser ? 'user' : (msg.isSystem ? 'system' : 'assistant'),
                        speakerName: msg.name ?? '',
                        isUser: Boolean(msg.isUser),
                        isSystem: Boolean(msg.isSystem),
                        text: msg.content ?? '',
                        sendDate: msg.sendDate ?? null,
                        floorIndex: msg.floorIndex ?? null,
                        kind: 'append',
                    });
                    result.created += 1;
                    result.accepted += 1;
                    result.events.push(event);
                } else if (identity.edited) {
                    if (Number.isInteger(msg.floorIndex)) reusedFloors.add(msg.floorIndex);
                    const event = this.#appendEvent({
                        chatId,
                        branchId,
                        messageId: identity.messageId,
                        variantId: msg.swipeId ?? null,
                        revision: identity.revision,
                        contentHash: identity.contentHash,
                        role: msg.isUser ? 'user' : (msg.isSystem ? 'system' : 'assistant'),
                        speakerName: msg.name ?? '',
                        isUser: Boolean(msg.isUser),
                        isSystem: Boolean(msg.isSystem),
                        text: msg.content ?? '',
                        sendDate: msg.sendDate ?? null,
                        floorIndex: msg.floorIndex ?? null,
                        kind: 'edit',
                    });
                    result.edited += 1;
                    result.accepted += 1;
                    result.events.push(event);
                    result.editedMessageIds.push(identity.messageId);
                    const invalidated = this.#invalidateDerived(identity.messageId, identity.revision, {
                        force: false,
                        reason: `来源消息已变更（revision ${identity.revision}）`,
                    });
                    this.#collectInvalidated(result, identity.messageId, invalidated);
                } else {
                    if (Number.isInteger(msg.floorIndex)) reusedFloors.add(msg.floorIndex);
                    result.unchanged += 1;
                }
            }

            // 显式删除（由扩展在 MESSAGE_DELETED 事件中提供）
            for (const del of input.deleted ?? []) {
                const identity = del.messageId
                    ? this.identities.get(del.messageId)
                    : this.#findByFloor(chatId, branchId, del.floorIndex, del.name);
                if (!identity) continue;
                this.#markDeleted(identity, {
                    floorIndex: del.floorIndex ?? identity.floorIndex ?? null,
                    name: del.name ?? identity.name ?? '',
                    reason: '来源消息已删除',
                    result,
                });
            }

            // 尾部裁切：前端提供当前有效楼层长度时，超出该长度的旧楼层直接标记删除
            if (chatLength !== null) {
                for (const identity of this.identities.byChat(chatId, branchId)) {
                    if (seenMessageIds.has(identity.messageId)) continue;
                    if (!Number.isInteger(identity.floorIndex) || identity.floorIndex < chatLength) continue;
                    if (this.#isDeleted(identity.messageId)) continue;
                    this.#markDeleted(identity, {
                        floorIndex: identity.floorIndex,
                        reason: '来源消息已删除',
                        result,
                    });
                }
            }

            // 增量同步下识别「同楼层原地重生成（Regenerate 换了 send_date）」：
            // 仅当该楼层紧邻前一楼未发生位移（或位于第 0 楼）时触发，避免前文插删引发误判。
            if (!input.fullSync && newFloors.length) {
                const activeByFloor = new Map();
                for (const identity of this.identities.byChat(chatId, branchId)) {
                    if (seenMessageIds.has(identity.messageId)) continue;
                    if (!Number.isInteger(identity.floorIndex)) continue;
                    if (this.#isDeleted(identity.messageId)) continue;
                    const arr = activeByFloor.get(identity.floorIndex) ?? [];
                    arr.push(identity);
                    activeByFloor.set(identity.floorIndex, arr);
                }
                for (const floor of newFloors) {
                    const anchored = floor === 0 || reusedFloors.has(floor - 1);
                    if (!anchored) continue;
                    for (const stale of activeByFloor.get(floor) ?? []) {
                        this.#markDeleted(stale, {
                            floorIndex: floor,
                            reason: '来源消息已重新生成',
                            result,
                        });
                    }
                }
            }

            // 全量同步时检测“消失的消息”（删除与历史重生成的最终兜底路径）
            if (input.fullSync) {
                for (const identity of this.identities.byChat(chatId, branchId)) {
                    if (seenMessageIds.has(identity.messageId)) continue;
                    if (this.#isDeleted(identity.messageId)) continue;
                    this.#markDeleted(identity, {
                        floorIndex: identity.floorIndex ?? null,
                        reason: '来源消息已删除',
                        result,
                    });
                }
            }
        });

        if (result.accepted || result.deleted) {
            this.logger?.info?.('events.ingested', {
                chatId,
                branchId,
                created: result.created,
                edited: result.edited,
                deleted: result.deleted,
                invalidatedMemories: result.invalidated.memoryIds.length,
            });
        }
        return result;
    }

    /** 切换 swipe：未选中的变体不得注入当前故事，选中的变体使旧派生失效。 */
    recordSwipeSelection({ chatId, branchId, messageId, variantId }) {
        const identity = this.identities.get(messageId);
        if (!identity) throw new Error(`未知消息：${messageId}`);
        const nextRevision = (identity.revision ?? 1) + 1;
        const event = this.#appendEvent({
            chatId,
            branchId,
            messageId,
            variantId,
            revision: nextRevision,
            contentHash: identity.contentHash,
            role: 'assistant',
            speakerName: '',
            isUser: false,
            isSystem: false,
            text: '',
            sendDate: null,
            floorIndex: identity.floorIndex ?? null,
            kind: 'swipe_select',
        });
        const invalidated = this.#invalidateDerived(messageId, nextRevision, {
            force: false,
            reason: `来源消息已切换变体（revision ${nextRevision}）`,
        });
        const updated = this.data.update('message_identity', identity.id, {
            revision: nextRevision,
            variantId,
            updatedAt: new Date().toISOString(),
        });
        if (updated?.naturalKey) this.identities.byNaturalKey.set(updated.naturalKey, updated);
        return { event, invalidated };
    }

    /** 分支复制：记录分支起源，供审计与隔离校验。 */
    recordBranchFork({ chatId, fromBranchId, toBranchId, atMessageId }) {
        return this.#appendEvent({
            chatId,
            branchId: toBranchId,
            messageId: atMessageId ?? null,
            variantId: null,
            revision: 1,
            contentHash: '',
            role: 'system',
            speakerName: '',
            isUser: false,
            isSystem: true,
            text: '',
            sendDate: null,
            floorIndex: null,
            kind: 'branch_fork',
            extra: { fromBranchId },
        });
    }

    /**
     * 首次升级存量对账：找出「来源消息已不在当前聊天中」或「早于最新 edit/swipe 的旧版自动记忆」，
     * 豁免用户固定/编辑/手动/导入/锚点/已恢复条目；dryRun=true 只返回候选 id 不写库。
     */
    reconcileDerived({ chatId, branchId = 'main', scope, dryRun = false }) {
        const reason = '原消息已不在当前聊天中（历史重生成/删除自动收起）';
        const staleIds = [];
        const records = this.data.query('memory_records', (r) => (
            r.scope === scope
            && !r.invalidated
            && !isUserProtectedMemory(r)
        ));

        for (const rec of records) {
            const sources = [...new Set([...(rec.sourceMessageIds ?? []), ...(rec.observedFrom ?? [])])].filter(Boolean);
            if (!sources.length) continue;

            // 1) 所有来源消息均已不存在或已删除
            const aliveSources = sources.filter((id) => {
                const identity = this.identities.get(id);
                return identity && !this.#isDeleted(id);
            });
            if (!aliveSources.length) {
                staleIds.push(rec.id);
                continue;
            }

            // 2) 编辑/Swipe 历史废记忆：
            //    - 带逐消息 sourceRevisions 时，若所有存活来源的最新 revision 都已超过记录时的 revision，判定过期；
            //    - 旧版无 sourceRevisions 时，若单来源消息发生过 edit/swipe_select 且晚于该记忆创建时间，判定过期。
            if (rec.sourceRevisions && typeof rec.sourceRevisions === 'object') {
                const allStale = aliveSources.every((msgId) => {
                    const recordedRev = rec.sourceRevisions[msgId];
                    const identity = this.identities.get(msgId);
                    return Number.isFinite(recordedRev) && identity && (identity.revision ?? 1) > recordedRev;
                });
                if (allStale) {
                    staleIds.push(rec.id);
                    continue;
                }
            } else if (aliveSources.length === 1) {
                const msgId = aliveSources[0];
                const identity = this.identities.get(msgId);
                if (identity && (identity.revision ?? 1) > 1) {
                    const mutEvents = this.eventsForMessage(msgId)
                        .filter((e) => e.kind === 'edit' || e.kind === 'swipe_select');
                    const latestMut = mutEvents[mutEvents.length - 1];
                    if (latestMut?.createdAt && rec.createdAt && rec.createdAt < latestMut.createdAt) {
                        staleIds.push(rec.id);
                    }
                }
            }
        }

        if (dryRun || !staleIds.length) {
            return { staleIds, invalidatedCount: dryRun ? 0 : staleIds.length };
        }

        const now = new Date().toISOString();
        this.data.txn(() => {
            for (const id of staleIds) {
                this.data.update('memory_records', id, {
                    invalidated: true,
                    invalidatedReason: reason,
                    invalidatedAt: now,
                });
            }
        });
        return { staleIds, invalidatedCount: staleIds.length };
    }

    #markDeleted(identity, { floorIndex = null, name = '', reason = '来源消息已删除', result }) {
        if (!identity || this.#isDeleted(identity.messageId)) return false;
        const updated = this.identities.markDeleted(identity.messageId);
        const nextRevision = updated?.revision ?? ((identity.revision ?? 1) + 1);
        this.#appendEvent({
            chatId: identity.chatId,
            branchId: identity.branchId,
            messageId: identity.messageId,
            variantId: null,
            revision: nextRevision,
            contentHash: identity.contentHash,
            role: 'unknown',
            speakerName: name || identity.name || '',
            isUser: false,
            isSystem: false,
            text: '',
            sendDate: null,
            floorIndex: floorIndex ?? identity.floorIndex ?? null,
            kind: 'delete',
        });
        // 已删消息的历史原文事件立即摘出内存倒排索引
        for (const ev of this.eventsForMessage(identity.messageId)) {
            this.data.deindexRecord('message_events', ev);
        }
        const invalidated = this.#invalidateDerived(identity.messageId, nextRevision, {
            force: true,
            reason,
        });
        if (result) {
            result.deleted += 1;
            result.deletedMessageIds.push(identity.messageId);
            this.#collectInvalidated(result, identity.messageId, invalidated);
        }
        return true;
    }

    #collectInvalidated(result, messageId, invalidated) {
        if (!invalidated) return;
        result.invalidated.memoryIds.push(...invalidated.memoryIds);
        result.invalidated.summaryIds.push(...invalidated.summaryIds);
        result.invalidated.messageIds.push(messageId);
    }

    #appendEvent(data) {
        const record = {
            id: uuid(),
            eventId: null,
            createdAt: new Date().toISOString(),
            extra: null,
            ...data,
        };
        record.eventId = record.id;
        this.data.insert('message_events', record);
        return record;
    }

    #findByFloor(chatId, branchId, floorIndex, name) {
        const matches = this.data.query('message_identity', (r) => (
            r.chatId === chatId
            && r.branchId === branchId
            && r.floorIndex === floorIndex
            && !r.deleted
            && (!name || r.naturalKey.includes(`|${name}|`))
        ));
        return matches[0] ?? null;
    }

    #isDeleted(messageId) {
        const identity = this.identities.get(messageId);
        if (identity?.deleted) return true;
        const latest = this.latestEventFor(messageId);
        return latest?.kind === 'delete';
    }

    /**
     * 使派生结果失效：
     *   - 白名单保护：用户创建/编辑/固定/手动恢复/导入/锚点记录豁免自动失效；
     *   - force=true（删除）：若记忆还有其他未删除来源，只移除被删来源；来源清空才标为失效；
     *   - force=false（编辑/切 swipe）：按单条消息自身 revision 判定（不再错用全局 branchHead）。
     */
    #invalidateDerived(messageId, newRevision, { force = false, reason = null } = {}) {
        const memoryIds = [];
        const summaryIds = [];
        const now = new Date().toISOString();
        const finalReason = reason ?? `来源消息已变更（revision ${newRevision}）`;
        this.data.txn(() => {
            for (const rec of this.data.all('memory_records')) {
                const srcList = Array.isArray(rec.sourceMessageIds) ? rec.sourceMessageIds : [];
                const obsList = Array.isArray(rec.observedFrom) ? rec.observedFrom : [];
                if (!srcList.includes(messageId) && !obsList.includes(messageId)) continue;
                if (rec.invalidated) continue;
                if (isUserProtectedMemory(rec)) continue;

                if (!force) {
                    const trackedRev = rec.sourceRevisions?.[messageId] ?? rec.sourceRevision ?? 0;
                    if (trackedRev >= newRevision) continue;
                } else {
                    // 删除场景：若同条记忆被多条消息共同印证，且仍有存活来源，只摘除被删来源
                    const remaining = [...new Set([...srcList, ...obsList])]
                        .filter((id) => id !== messageId && !this.#isDeleted(id));
                    if (remaining.length) {
                        const nextSrc = srcList.filter((id) => id !== messageId);
                        const nextObs = obsList.filter((id) => id !== messageId);
                        this.data.update('memory_records', rec.id, {
                            sourceMessageIds: nextSrc.length ? nextSrc : [remaining[0]],
                            observedFrom: nextObs.length ? nextObs : remaining,
                            updatedAt: now,
                        });
                        continue;
                    }
                }

                this.data.update('memory_records', rec.id, {
                    invalidated: true,
                    invalidatedReason: finalReason,
                    invalidatedAt: now,
                });
                if (rec.kind === 'summary_chapter' || rec.kind === 'summary_rolling') summaryIds.push(rec.id);
                else memoryIds.push(rec.id);
            }
        });
        return { memoryIds, summaryIds };
    }

    eventsForMessage(messageId) {
        return this.data.query('message_events', (e) => e.messageId === messageId)
            .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    }

    latestEventFor(messageId) {
        const events = this.eventsForMessage(messageId);
        return events[events.length - 1] ?? null;
    }

    headRevision(chatId, branchId) {
        const identities = this.identities.byChat(chatId, branchId);
        let max = 0;
        for (const identity of identities) max = Math.max(max, identity.revision ?? 0);
        return max;
    }

    /** 最近一条 append/edit 事件中携带的正文；若消息已删除则返回 null（杜绝迟到任务复活）。 */
    latestText(messageId) {
        const all = this.eventsForMessage(messageId);
        if (!all.length) return null;
        if (all[all.length - 1].kind === 'delete') return null;
        const textEvents = all.filter((e) => e.kind === 'append' || e.kind === 'edit');
        return textEvents.length ? textEvents[textEvents.length - 1].text : null;
    }
}
