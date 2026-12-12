import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeService, makeServer, msg } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INGEST_POLICY_URL = pathToFileURL(path.resolve(HERE, '../../extension/not-forgotten/ingest-policy.js')).href;

// ============================================================
// 1. 前端策略：尾楼延迟定稿（Commit-on-Advance）与防抖合并
// ============================================================

test('前端策略：尾楼 AI 回复保持草稿态不入库，直到用户发送下一条消息才定稿', async () => {
    const { selectCommittedMessages, mergeIngestOptions } = await import(INGEST_POLICY_URL);

    // 刚收到第 1 版 AI 回复：尾楼是 AI，不纳入已定稿前缀
    const chatV1 = [
        { name: '你', is_user: true, is_system: false, mes: '你好，我叫林舟', send_date: 't0' },
        { name: '助手', is_user: false, is_system: false, mes: '初版草稿：林舟住在火星', send_date: 't1', swipe_id: 0 },
    ];
    const r1 = selectCommittedMessages(chatV1, { full: false });
    assert.equal(r1.deferredTail, true);
    assert.equal(r1.chatLength, 1);
    assert.equal(r1.messages.length, 1);
    assert.equal(r1.messages[0].floorIndex, 0);

    // 连续 Regenerate 换成第 2 版 AI 回复：尾楼依然不入库
    const chatV2 = [
        chatV1[0],
        { name: '助手', is_user: false, is_system: false, mes: '重生成版：林舟住在南京', send_date: 't2', swipe_id: 0 },
    ];
    const r2 = selectCommittedMessages(chatV2, { full: false });
    assert.equal(r2.deferredTail, true);
    assert.equal(r2.chatLength, 1);
    assert.equal(r2.messages.length, 1);

    // 用户满意并发送下一条消息推进对话：上一轮最终保留的 AI 回复自动进入已定稿前缀
    const chatAdvanced = [
        ...chatV2,
        { name: '你', is_user: true, is_system: false, mes: '继续讲讲南京', send_date: 't3' },
    ];
    const r3 = selectCommittedMessages(chatAdvanced, { full: false });
    assert.equal(r3.deferredTail, false);
    assert.equal(r3.chatLength, 3);
    assert.equal(r3.messages.length, 3);
    assert.equal(r3.messages[1].content, '重生成版：林舟住在南京');
    assert.equal(r3.messages[2].floorIndex, 2);

    // 删光聊天时 full=true 产出空数组且 chatLength=0
    const rEmpty = selectCommittedMessages([], { full: true });
    assert.equal(rEmpty.fullSync, true);
    assert.equal(rEmpty.chatLength, 0);
    assert.deepEqual(rEmpty.messages, []);

    // 防抖合并：full: true 不会被后续 full: false 覆盖
    const m1 = mergeIngestOptions(null, { full: true, deleted: [{ floorIndex: 3 }] });
    const m2 = mergeIngestOptions(m1, { full: false });
    assert.equal(m2.full, true);
    assert.deepEqual(m2.deleted, [{ floorIndex: 3 }]);
});

// ============================================================
// 2. 后端：Regenerate 同楼层替换、尾楼删除、逐消息 revision 与竞态取消
// ============================================================

test('增量同楼层 Regenerate（换 sendDate）立即使旧版本记忆失效，不重复残留', async () => {
    const { service, cleanup } = await makeService({
        settings: { autoManage: true, shadowMode: 'off' },
    });
    try {
        // 第 0 楼用户消息 + 第 1 楼初版 AI 回复
        service.ingest({
            chatId: 'c-regen',
            messages: [
                msg(0, '我叫林舟，我喜欢喝美式咖啡。', { isUser: true, sendDate: '2026-01-01T00:00:00Z' }),
                msg(1, '艾琳住在杭州，随身带着一块怀表。', { isUser: false, sendDate: '2026-01-01T00:00:10Z' }),
            ],
            chatLength: 2,
        });
        await service.tasks.drain();
        const before = service.memories.list({ scope: 'chat:c-regen' }).items;
        assert.ok(before.some((m) => m.content.includes('杭州')));

        // 模拟增量 Regenerate：第 0 楼不变，第 1 楼换成全新 sendDate 与内容
        const r = service.ingest({
            chatId: 'c-regen',
            messages: [
                msg(0, '我叫林舟，我喜欢喝美式咖啡。', { isUser: true, sendDate: '2026-01-01T00:00:00Z' }),
                msg(1, '艾琳住在成都，随身带着一把银钥匙。', { isUser: false, sendDate: '2026-01-01T00:00:25Z' }),
            ],
            chatLength: 2,
            fullSync: false,
        });
        assert.equal(r.deleted, 1, '同楼层旧版消息应被标记删除');
        assert.ok(r.invalidated.memoryIds.length >= 1, '旧版记忆应立即失效');

        await service.tasks.drain();

        const active = service.memories.list({ scope: 'chat:c-regen' }).items;
        assert.ok(!active.some((m) => m.content.includes('杭州')), '旧版杭州记忆不得留在有效列表中');
        assert.ok(active.some((m) => m.content.includes('成都')), '新版成都记忆应生效');
        assert.ok(active.some((m) => m.content.includes('林舟')), '第 0 楼未变记忆不受影响');

        // 检索也不会召回旧版记忆或已删消息原文
        const recalled = service.retrieval.recall('杭州 怀表', { scope: 'chat:c-regen', chatId: 'c-regen', includeRaw: true });
        assert.ok(!recalled.items.some((h) => h.content.includes('杭州')), '旧版记忆与已删消息原文均不可被召回');
    } finally {
        await cleanup();
    }
});

test('逐消息 sourceRevisions 修复：历史楼层曾被编辑（branchHead>=2）不影响后续新楼层的失效', async () => {
    const { service, cleanup } = await makeService({
        settings: { autoManage: true, shadowMode: 'off' },
    });
    try {
        // 第 0 楼先经历一次编辑，把整个聊天的 branchHead 拉高到 2
        service.ingest({
            chatId: 'c-rev',
            messages: [msg(0, '开场白第一版', { isUser: true, sendDate: '2026-01-01T00:00:00Z' })],
        });
        service.ingest({
            chatId: 'c-rev',
            messages: [msg(0, '开场白修订版', { isUser: true, sendDate: '2026-01-01T00:00:00Z' })],
        });
        assert.equal(service.events.headRevision('c-rev', 'main'), 2);

        // 随后新增第 1 楼（自身 revision = 1）并抽取记忆
        service.ingest({
            chatId: 'c-rev',
            messages: [msg(1, '她名叫苏晴，来自苏州。', { isUser: false, sendDate: '2026-01-01T00:01:00Z' })],
        });
        await service.tasks.drain();
        assert.ok(service.memories.list({ scope: 'chat:c-rev' }).items.some((m) => m.content.includes('苏州')));

        // 现在编辑第 1 楼（自身 revision 从 1 -> 2）
        const edited = service.ingest({
            chatId: 'c-rev',
            messages: [msg(1, '她名叫苏晴，来自厦门。', { isUser: false, sendDate: '2026-01-01T00:01:00Z' })],
        });
        assert.equal(edited.edited, 1);
        assert.ok(edited.invalidated.memoryIds.length >= 1, '旧版因误存 branchHead=2 会漏掉失效，修复后必须立即失效');

        await service.tasks.drain();
        const active = service.memories.list({ scope: 'chat:c-rev' }).items;
        assert.ok(!active.some((m) => m.content.includes('苏州')));
        assert.ok(active.some((m) => m.content.includes('厦门')));
    } finally {
        await cleanup();
    }
});

test('直接删除最后一条消息（含删光全部消息）立即使记忆失效并取消排队中的抽取任务', async () => {
    const { service, cleanup } = await makeService({
        settings: { autoManage: true, shadowMode: 'off' },
    });
    try {
        // 先暂停任务队列，模拟“刚入队抽取还没跑完，用户就立刻删掉尾楼”的竞态
        service.tasks.stop();
        const r1 = service.ingest({
            chatId: 'c-del-race',
            messages: [
                msg(0, '林夏住在上海。', { isUser: true, sendDate: '2026-01-01T00:00:00Z' }),
                msg(1, '林夏获得了金色的徽章。', { isUser: false, sendDate: '2026-01-01T00:00:05Z' }),
            ],
            chatLength: 2,
        });
        const tailMsgId = r1.events[1].messageId;
        assert.ok(service.events.latestText(tailMsgId)?.includes('徽章'));

        // 在任务尚未执行前，用户删掉第 1 楼（尾部裁切 chatLength=1）
        const r2 = service.ingest({
            chatId: 'c-del-race',
            messages: [
                msg(0, '林夏住在上海。', { isUser: true, sendDate: '2026-01-01T00:00:00Z' }),
            ],
            chatLength: 1,
            fullSync: true,
        });
        assert.equal(r2.deleted, 1);
        assert.equal(service.events.latestText(tailMsgId), null, '已删除消息的 latestText 必须为 null');

        // 恢复任务队列执行：只应抽出第 0 楼的记忆，绝不能复活已删第 1 楼的记忆
        service.tasks.start();
        await service.tasks.drain();
        const active = service.memories.list({ scope: 'chat:c-del-race' }).items;
        assert.ok(active.some((m) => m.content.includes('上海')), '未删除的第 0 楼应正常保留抽取');
        assert.ok(!active.some((m) => m.content.includes('徽章')), '已删除尾楼不得被迟到任务复活');

        // 再把整个聊天删光（messages: [], chatLength: 0, fullSync: true）
        const r3 = service.ingest({
            chatId: 'c-del-race',
            messages: [],
            chatLength: 0,
            fullSync: true,
        });
        assert.equal(r3.deleted, 1);
        assert.equal(service.memories.list({ scope: 'chat:c-del-race' }).total, 0);
        assert.ok(service.memories.list({ scope: 'chat:c-del-race', onlyInvalidated: true }).total >= 1);
    } finally {
        await cleanup();
    }
});

// ============================================================
// 3. 多来源记忆存活 & 用户白名单豁免
// ============================================================

test('多来源记忆删一条来源仍存活、删完才失效；用户锁定/编辑/手动/锚点/导入/恢复一律豁免', async () => {
    const { service, cleanup } = await makeService({ settings: { autoManage: false } });
    try {
        const ing = service.ingest({
            chatId: 'c-protect',
            messages: [
                msg(0, '消息 A', { isUser: true, sendDate: 't0' }),
                msg(1, '消息 B', { isUser: false, sendDate: 't1' }),
            ],
            fullSync: true,
        });
        const [idA, idB] = ing.events.map((e) => e.messageId);

        // 多来源记忆：同时来自 idA 和 idB
        const multi = service.memories.create({
            scope: 'chat:c-protect',
            chatId: 'c-protect',
            content: '共同印证的事实',
            sourceMessageIds: [idA, idB],
            status: 'confirmed',
        }).record;

        // 白名单记忆：用户锁定 + 用户手动 + 锚点 + 导入
        const locked = service.memories.create({
            scope: 'chat:c-protect', chatId: 'c-protect', content: '用户固定的自动记忆',
            sourceMessageIds: [idB], userLocked: true, status: 'confirmed',
        }).record;
        const manual = service.memories.create({
            scope: 'chat:c-protect', chatId: 'c-protect', content: '用户手动创建',
            sourceMessageIds: [idB], derivation: { method: 'user', version: 'user-create' }, status: 'confirmed',
        }).record;
        const imported = service.memories.create({
            scope: 'chat:c-protect', chatId: 'c-protect', content: '从旧插件导入',
            sourceMessageIds: [idB], derivation: { method: 'import', sourcePlugin: 'horae' }, status: 'confirmed',
        }).record;
        const autoOnlyB = service.memories.create({
            scope: 'chat:c-protect', chatId: 'c-protect', content: '普通自动抽取（只来自 B）',
            sourceMessageIds: [idB], status: 'observed',
        }).record;

        // 删除消息 B
        service.ingest({
            chatId: 'c-protect',
            messages: [msg(0, '消息 A', { isUser: true, sendDate: 't0' })],
            chatLength: 1,
            fullSync: true,
        });

        assert.equal(service.memories.get(autoOnlyB.id).invalidated, true, '普通单来源自动记忆应失效');
        assert.equal(service.memories.get(multi.id).invalidated, false, '仍有存活来源 A 的多来源记忆应存活');
        assert.deepEqual(service.memories.get(multi.id).sourceMessageIds, [idA]);
        assert.equal(service.memories.get(locked.id).invalidated, false, 'userLocked 豁免');
        assert.equal(service.memories.get(manual.id).invalidated, false, 'derivation.method=user 豁免');
        assert.equal(service.memories.get(imported.id).invalidated, false, '外部导入豁免');

        // 手动恢复 autoOnlyB → 打上 userRestored 标记后，再删 A / 全量同步都不会误收
        const restored = service.memories.restore(autoOnlyB.id);
        assert.equal(restored.userRestored, true);
        assert.equal(restored.invalidated, false);

        // 再删消息 A：多来源记忆来源清空才失效，但已手动恢复的记忆继续豁免
        service.ingest({
            chatId: 'c-protect',
            messages: [],
            chatLength: 0,
            fullSync: true,
        });
        assert.equal(service.memories.get(multi.id).invalidated, true, '最后一条来源删除后多来源记忆失效');
        assert.equal(service.memories.get(autoOnlyB.id).invalidated, false, '用户手动恢复的记忆受白名单保护');
    } finally {
        await cleanup();
    }
});

// ============================================================
// 4. 老用户首次升级存量自动对账 + 自动快照 + 幂等
// ============================================================

test('首次升级全量同步自动对账：自动建快照、软下线旧孤儿记忆、保留用户保护条目且仅执行一次', async () => {
    const { service, cleanup } = await makeService({ settings: { autoManage: false } });
    try {
        // 模拟老版本已存在的聊天与历史记忆（尚未记录 reconciledV1）
        const init = service.ingest({
            chatId: 'c-legacy',
            messages: [
                msg(0, '真实存在的消息', { isUser: true, sendDate: 't0' }),
            ],
            fullSync: false,
        });
        const aliveId = init.events[0].messageId;

        // 塞入老版本遗留的孤儿自动记忆（来源 messageId 早已不在聊天中）
        const orphan = service.memories.create({
            scope: 'chat:c-legacy',
            chatId: 'c-legacy',
            content: '旧版重生成留下的孤儿废记忆',
            sourceMessageIds: ['ghost-msg-1'],
            status: 'observed',
        }).record;

        // 塞入老版本用户锁定的孤儿记忆（应当被白名单保护）
        const lockedOrphan = service.memories.create({
            scope: 'chat:c-legacy',
            chatId: 'c-legacy',
            content: '用户特意锁定的记忆',
            sourceMessageIds: ['ghost-msg-2'],
            userLocked: true,
            status: 'confirmed',
        }).record;

        // 塞入正常存活记忆
        const normal = service.memories.create({
            scope: 'chat:c-legacy',
            chatId: 'c-legacy',
            content: '正常存活的记忆',
            sourceMessageIds: [aliveId],
            status: 'confirmed',
        }).record;

        // 模拟升级后用户打开该聊天触发首次 fullSync
        const r1 = service.ingest({
            chatId: 'c-legacy',
            messages: [msg(0, '真实存在的消息', { isUser: true, sendDate: 't0' })],
            chatLength: 1,
            fullSync: true,
        });

        assert.equal(r1.reconciled?.invalidatedCount, 1);
        assert.ok(r1.reconciled?.snapshotId, '存在待整理记录时应自动留一份整理前快照');
        assert.equal(service.memories.get(orphan.id).invalidated, true);
        assert.equal(service.memories.get(lockedOrphan.id).invalidated, false);
        assert.equal(service.memories.get(normal.id).invalidated, false);

        // 快照确实落库且标签清晰
        const snaps = service.snapshots.list({ scope: 'chat:c-legacy' });
        assert.ok(snaps.some((s) => s.id === r1.reconciled.snapshotId && s.label === '升级自动整理前'));

        // 再次 fullSync 不再重复执行对账
        const r2 = service.ingest({
            chatId: 'c-legacy',
            messages: [msg(0, '真实存在的消息', { isUser: true, sendDate: 't0' })],
            chatLength: 1,
            fullSync: true,
        });
        assert.equal(r2.reconciled, undefined);
    } finally {
        await cleanup();
    }
});

// ============================================================
// 5. “最近删除”回收站：即时摘出索引、30 天自动清理、HTTP API 清空全部
// ============================================================

test('失效记忆立即从倒排索引摘出，rebuildIndex 不回填；到期自动清理与清空全部 API 生效', async () => {
    const s = await makeServer({ settings: { autoManage: false, invalidatedRetentionDays: 30 } });
    try {
        const { service } = s;
        // 写入一条待失效记忆和一条长期有效记忆
        const mKeep = service.memories.create({
            scope: 'chat:c-bin', chatId: 'c-bin', content: '永远保留的青铜钥匙', status: 'confirmed',
        }).record;
        const mOld = service.memories.create({
            scope: 'chat:c-bin', chatId: 'c-bin', content: '三十五天前失效的废弃线索', status: 'observed',
        }).record;
        const mRecent = service.memories.create({
            scope: 'chat:c-bin', chatId: 'c-bin', content: '昨天刚失效的临时草稿', status: 'observed',
        }).record;
        const mOtherChat = service.memories.create({
            scope: 'chat:c-other', chatId: 'c-other', content: '另一个聊天的失效记忆', status: 'observed',
        }).record;

        const beforeDocs = service.data.indexStats().documents;
        const now = new Date('2026-06-01T00:00:00.000Z');
        const oldIso = new Date(now.getTime() - 35 * 86_400_000).toISOString();
        const recentIso = new Date(now.getTime() - 2 * 86_400_000).toISOString();

        service.data.update('memory_records', mOld.id, { invalidated: true, invalidatedAt: oldIso, invalidatedReason: '来源消息已删除' });
        service.data.update('memory_records', mRecent.id, { invalidated: true, invalidatedAt: recentIso, invalidatedReason: '来源消息已重新生成' });
        service.data.update('memory_records', mOtherChat.id, { invalidated: true, invalidatedAt: recentIso, invalidatedReason: '来源消息已删除' });

        // 失效后立刻从内存倒排索引摘除
        assert.equal(service.data.indexStats().documents, beforeDocs - 3, '3 条失效记忆应立即从倒排索引摘除');
        const rebuilt = service.rebuildIndex();
        assert.equal(rebuilt.documents, beforeDocs - 3, 'rebuildIndex 后失效记忆也不得回到索引中');

        // 30 天到期自动清理：只物理删除 mOld，保留 mRecent、mKeep 和 mOtherChat
        const autoRes = service.purgeExpiredInvalidated(now);
        assert.equal(autoRes.purgedMemories, 1);
        assert.equal(service.memories.get(mOld.id), null);
        assert.ok(service.memories.get(mRecent.id));
        assert.ok(service.memories.get(mKeep.id));

        // API 验证：默认列表不返回已失效；onlyInvalidated=1 只返回回收站
        const activeApi = await s.request('GET', '/api/memories?scope=chat%3Ac-bin');
        assert.equal(activeApi.status, 200);
        assert.equal(activeApi.payload.total, 1);
        assert.equal(activeApi.payload.items[0].id, mKeep.id);

        const binApi = await s.request('GET', '/api/memories?scope=chat%3Ac-bin&onlyInvalidated=1');
        assert.equal(binApi.status, 200);
        assert.equal(binApi.payload.total, 1);
        assert.equal(binApi.payload.items[0].id, mRecent.id);

        // API 一键清空当前聊天回收站：清空 mRecent，不伤 mKeep 和 c-other 的回收站
        const purgeApi = await s.request('POST', '/api/memories/purge-invalidated', {
            body: { scope: 'chat:c-bin' },
        });
        assert.equal(purgeApi.status, 200);
        assert.equal(purgeApi.payload.ok, true);
        assert.equal(purgeApi.payload.purgedMemories, 1);
        assert.equal(service.memories.get(mRecent.id), null);
        assert.ok(service.memories.get(mKeep.id), '有效记忆必须完好无损');
        assert.ok(service.memories.get(mOtherChat.id), '其他聊天的回收站不得被跨作用域误清');
    } finally {
        await s.cleanup();
    }
});
