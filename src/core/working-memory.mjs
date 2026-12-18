// Per-conversation working context. No model/network calls or long-term memory writes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeAddressing, participationDecisionFields } from './participation.mjs';
import { normalizeMessageFreshness, describeMessageFreshness } from './message-freshness.mjs';
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const copy = value => structuredClone(value);
const str = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const LISTS = ['topics', 'facts', 'questions', 'uncertainties'];
export class WorkingMemory {
  constructor(directory, { now = Date.now, maxMessages = 500, getFreshness = () => ({}), getReadThroughSeq = () => 0, getMemoryProgress = () => ({}) } = {}) {
    this.directory = directory; this.now = now; this.maxMessages = maxMessages;
    this.getFreshness = getFreshness; this.getReadThroughSeq = getReadThroughSeq;
    this.getMemoryProgress = getMemoryProgress;
    this.states = new Map(); this.receipts = new Map();
  }
  file(key) {
    if (!/^(group|private):[1-9]\d{0,15}$/.test(key)) fail('无效会话');
    return path.join(this.directory, crypto.createHash('sha256').update(key).digest('hex') + '.json');
  }
  get(key) {
    const file = this.file(key);
    if (!this.states.has(key)) {
      let state = { version: 1, revision: 0, messages: [], media: [], topics: [], facts: [], questions: [], uncertainties: [], consideredIds: [], deletedIds: [], evictedPending: 0,
        modelSeenIds: [], memoryReviews: [], evictedUnreviewed: 0, reviewTrackingStartedAt: this.now(), decision: null };
      if (fs.existsSync(file)) {
        try {
          const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (saved.version !== 1 || !Number.isSafeInteger(saved.revision) || !Array.isArray(saved.messages)
            || !Array.isArray(saved.media) || LISTS.some(k => !Array.isArray(saved[k]))) throw Error();
          state = { consideredIds: [], deletedIds: [], evictedPending: 0, modelSeenIds: [], memoryReviews: [], evictedUnreviewed: 0, reviewTrackingStartedAt: this.now(), ...saved };
          if (!Array.isArray(state.deletedIds) || !Array.isArray(state.modelSeenIds) || state.modelSeenIds.length > this.maxMessages
              || state.modelSeenIds.some(id => typeof id !== 'string') || new Set(state.modelSeenIds).size !== state.modelSeenIds.length
              || !Array.isArray(state.memoryReviews) || state.memoryReviews.length > this.maxMessages
              || state.memoryReviews.some(item => typeof item.id !== 'string' || !['no_memory','candidates_staged'].includes(item.outcome) || !Number.isSafeInteger(item.reviewedAt))
              || new Set(state.memoryReviews.map(item => item.id)).size !== state.memoryReviews.length
              || !Number.isSafeInteger(state.evictedUnreviewed) || state.evictedUnreviewed < 0 || !Number.isSafeInteger(state.reviewTrackingStartedAt)) throw Error();
        } catch { fail('实时工作记忆无法读取，保留原文件；请恢复备份', 503); }
      }
      this.states.set(key, state);
    }
    return this.states.get(key);
  }
  save(key, state) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = this.file(key), temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(state) + '\n', { mode: 0o600 }); fs.renameSync(temp, file);
    this.states.set(key, state);
  }
  record(key, message) {
    const state = copy(this.get(key));
    if (state.deletedIds.includes(message.id) || state.messages.some(m => m.id === message.id)) return;
    const addressing = normalizeAddressing(message.addressing);
    state.messages.push({ id: String(message.id), seq: message.seq ?? null, messageId: str(message.messageId, 100),
      sender: str(message.sender, 100), userId: str(message.userId, 30), isSelf: message.isSelf === true, origin: message.origin === 'debate' ? 'debate' : 'chat',
      debateTaskId: /^[a-f0-9]{32}$/.test(message.debateTaskId || '') ? message.debateTaskId : '',
      text: str(message.plain ?? message.text, 12000), textTruncated: String(message.plain ?? message.text ?? '').length > 12000,
      replyToMessageId: str(message.replyToMessageId, 100),
      ...(addressing ? { addressing } : {}),
      quoteTargetIsSelf: message.quoteTargetIsSelf === true, time: Number(message.receivedAt ?? message.time) || this.now(),
      receivedAt: Number(message.receivedAt ?? message.time) || this.now(),
      eventAt: Number.isSafeInteger(message.eventAt) && message.eventAt > 0 ? message.eventAt : null,
      media: (message.content || []).filter(c => c.sourceId).slice(0, 20).map(c => ({ sourceId: c.sourceId, type: c.type })) });
    const evicted = state.messages.slice(0, Math.max(0, state.messages.length - this.maxMessages));
    state.evictedPending += evicted
      .filter(m => !m.isSelf && !state.consideredIds.includes(m.id)).length;
    if (evicted.length) {
      const progress = this.reviewProgress(key, state);
      state.evictedUnreviewed += evicted.filter(message => !message.isSelf && !progress.byId.get(message.id)?.reviewed).length;
    }
    state.messages = state.messages.slice(-this.maxMessages);
    const retained = new Set(state.messages.map(m => m.id));
    state.consideredIds = state.consideredIds.filter(id => retained.has(id));
    state.modelSeenIds = state.modelSeenIds.filter(id => retained.has(id));
    state.memoryReviews = state.memoryReviews.filter(item => retained.has(item.id));
    const sources = new Set(state.messages.flatMap(m => m.media.map(x => x.sourceId)));
    state.media = state.media.filter(m => sources.has(m.sourceId));
    const receipt = this.receipts.get(key);
    for (const sourceId of receipt?.tiles?.keys() || []) if (!sources.has(sourceId)) receipt.tiles.delete(sourceId);
    state.updatedAt = this.now(); this.save(key, state);
  }
  media(key, sourceId, patch) {
    const state = copy(this.get(key));
    if (!state.messages.some(m => m.media.some(x => x.sourceId === sourceId))) fail('媒体不属于当前记忆');
    const old = state.media.find(m => m.sourceId === sourceId) || { sourceId };
    // Bounded by references in the retained raw messages. Do not evict completion
    // markers independently: doing so would repeatedly re-run old media jobs.
    state.media = [...state.media.filter(m => m.sourceId !== sourceId), { ...old, ...patch, sourceId, updatedAt: this.now() }];
    this.save(key, state);
  }
  prepareTiles(key, sourceId, layout, results) {
    const previous = this.get(key).media.find(item => item.sourceId === sourceId)?.tiles || [];
    const tiles = layout.map(tile => {
      const prior = previous.find(item => item.index === tile.index && item.x === tile.x && item.y === tile.y && item.width === tile.width && item.height === tile.height);
      const result = results.find(item => item.index === tile.index);
      if (prior?.summary || !result && prior) return prior;
      return { ...tile, status: result?.failed ? 'failed' : 'ready' };
    });
    this.media(key, sourceId, { status: 'partial', tiles, evidence: `原图共 ${tiles.length} 片，分片进度见 tiles。` });
  }
  offerTiles(key, sourceId, indices) {
    const record = this.get(key).media.find(item => item.sourceId === sourceId);
    if (!record?.tiles || !indices.length) return;
    if (indices.some(index => !record.tiles.some(tile => tile.index === index && tile.status !== 'failed'))) fail('分片证据已失效');
    this.media(key, sourceId, { tiles: record.tiles.map(tile => indices.includes(tile.index) ? { ...tile, offeredAt: this.now() } : tile) });
    const receipt = this.receipts.get(key) || { ids: new Set(), media: new Set() };
    receipt.media.add(sourceId);
    receipt.tiles ??= new Map();
    receipt.tiles.set(sourceId, new Set([...(receipt.tiles.get(sourceId) || []), ...indices]));
    this.receipts.set(key, receipt);
  }
  annotate(key, messages) {
    const options = { now: this.now(), policy: normalizeMessageFreshness(this.getFreshness()), readThroughSeq: this.getReadThroughSeq(key) };
    return messages.map(message => describeMessageFreshness(message, options));
  }
  reviewProgress(key, state = this.get(key)) {
    const messages = state.messages.filter(message => !message.isSelf), ids = messages.map(message => message.id);
    let candidates = {}, candidateStateAvailable = true;
    try { candidates = this.getMemoryProgress(key, ids); } catch { candidateStateAvailable = false; }
    const reviews = new Map(state.memoryReviews.map(item => [item.id, item]));
    const seen = new Set(state.modelSeenIds), considered = new Set(state.consideredIds), byId = new Map();
    const positions = new Map(state.messages.map((message, index) => [message.id, index]));
    for (const message of messages) {
      const entry = candidates[message.id] ?? { candidateCount: 0, verifiedCount: 0 }, review = reviews.get(message.id);
      const noMemory = candidateStateAvailable && review?.outcome === 'no_memory' && entry.candidateCount === 0;
      const reviewed = noMemory || candidateStateAvailable && review?.outcome === 'candidates_staged' && entry.candidateCount > 0;
      const verified = reviewed && entry.candidateCount > 0 && entry.candidateCount === entry.verifiedCount;
      byId.set(message.id, { ...entry, seen: seen.has(message.id), considered: considered.has(message.id), reviewed, noMemory, verified,
        status: verified ? 'verified' : noMemory ? 'no_memory' : reviewed ? 'candidates_staged' : 'unreviewed',
        retentionRemainingMessages: this.maxMessages - state.messages.length + positions.get(message.id) + 1 });
    }
    const values = [...byId.values()];
    return { byId, summary: { candidateStateAvailable, totalSources: messages.length, seenSources: values.filter(item => item.seen).length,
      consideredSources: values.filter(item => item.considered).length, reviewedSources: values.filter(item => item.reviewed).length,
      noMemorySources: values.filter(item => item.noMemory).length, candidateSources: values.filter(item => item.candidateCount > 0).length,
      verifiedSources: values.filter(item => item.verified).length, pendingReview: values.filter(item => !item.reviewed).length,
      atRisk: values.filter(item => !item.reviewed && item.retentionRemainingMessages <= Math.max(1, Math.ceil(this.maxMessages / 5))).length,
      evictedUnreviewed: state.evictedUnreviewed, trackingSince: state.reviewTrackingStartedAt } };
  }
  snapshot(key, { recent = 20, maxChars = 10000, query = '', messageId = '' } = {}) {
    if (typeof query !== 'string' || query.length > 256 || typeof messageId !== 'string' || messageId.length > 120) fail('检索条件过长或无效');
    const state = this.get(key), now = this.now();
    const progress = this.reviewProgress(key, state);
    const allMatching = this.annotate(key, state.messages).filter(m => (!messageId || m.id === messageId)
      && (!query || (m.sender + '\n' + m.text).toLowerCase().includes(query.toLowerCase())));
    const explicitRecall = !!(query || messageId);
    const matching = explicitRecall ? allMatching : allMatching.filter(message => message.contextEligible);
    const pending = matching.filter(m => !m.isSelf && !state.consideredIds.includes(m.id));
    const unreviewed = matching.filter(message => progress.byId.has(message.id) && !progress.byId.get(message.id).reviewed);
    const selectedIds = new Set(query || messageId ? matching.slice(-recent).map(m => m.id)
      : [...pending.slice(0, 12), ...unreviewed.slice(0, 6), ...matching.slice(-8)].map(m => m.id));
    const messages = matching.filter(m => selectedIds.has(m.id)).map(m => m.text.length > 1500
      ? { ...m, text: m.text.slice(0, 1200) + '\n…\n' + m.text.slice(-200), excerpt: true } : m);
    if (messageId && messages[0]) { messages[0] = copy(matching.find(m => m.id === messageId)); }
    for (const message of messages) if (progress.byId.has(message.id)) {
      const entry = progress.byId.get(message.id);
      if (entry.reviewed || entry.retentionRemainingMessages <= Math.max(1, Math.ceil(this.maxMessages / 5))) {
        message.memoryStatus = entry.status; message.retentionRemainingMessages = entry.retentionRemainingMessages;
      }
    }
    const mediaContexts = new Map(matching.flatMap(message => message.media.map(ref => [ref.sourceId, message])));
    const media = state.media.filter(item => mediaContexts.has(item.sourceId)).slice(-20).map(item => {
      const source = mediaContexts.get(item.sourceId);
      return { ...item, sourceMessageId: source.id, historical: source.historical, stale: source.stale,
        replyEligible: source.replyEligible, contextRole: source.contextRole };
    });
    const packet = { revision: state.revision, updatedAt: state.updatedAt || null,
      topics: state.topics.map(t => ({ ...t, status: t.status === 'active' && now - (t.lastEvidenceAt ?? t.updatedAt) > 3600000 ? 'dormant' : t.status })),
      facts: state.facts, questions: state.questions, uncertainties: state.uncertainties,
      decision: state.decision && { ...state.decision, historical: true, stale: matching.some(m => !m.isSelf && m.time > state.decision.updatedAt) }, media, messages,
      pendingCount: pending.length, evictedPending: state.evictedPending, totalMessages: state.messages.length, matchedMessages: matching.length,
      memoryProgress: progress.summary,
      memoryReviewQueue: { historical: true, replyEligible: false, contextRole: 'reference-only',
        sourceIds: state.messages.filter(message => progress.byId.has(message.id) && !progress.byId.get(message.id).reviewed).slice(0, 5).map(message => message.id),
        note: '待整理来源编号，仅供记忆维护；需要时显式回查，当前来信决定发言。' },
      historicalPendingCount: allMatching.filter(m => !m.contextEligible && !m.isSelf && !state.consideredIds.includes(m.id)).length,
      historyOmittedCount: explicitRecall ? 0 : allMatching.length - matching.length,
      truncated: matching.length > messages.length || messages.some(m => m.excerpt) };
    // Reserve the oldest pending source, then spend the remaining budget on context.
    const anchor = !query && !messageId ? pending[0]?.id ?? unreviewed[0]?.id : null;
    while (JSON.stringify(packet).length > maxChars && packet.messages.length > 1) {
      const removable = packet.messages.findIndex(m => m.id !== anchor && !pending.slice(0, 12).some(p => p.id === m.id));
      packet.messages.splice(removable >= 0 ? removable : packet.messages.length - 1, 1); packet.truncated = true;
    }
    while (JSON.stringify(packet).length > maxChars && packet.media.length) { packet.media.shift(); packet.truncated = true; }
    for (const k of ['facts', 'questions', 'uncertainties', 'topics']) {
      packet[k] = [...packet[k]];
      while (JSON.stringify(packet).length > maxChars && packet[k].length) { packet[k].shift(); packet.truncated = true; }
    }
    if (JSON.stringify(packet).length > maxChars) {
      packet.messages = packet.messages.map(m => ({ ...m, text: m.text.slice(0, maxChars - 2000), excerpt: true }));
      packet.truncated = true;
    }
    while (JSON.stringify(packet).length > maxChars && packet.messages[0]?.text.length) {
      packet.messages[0].text = packet.messages[0].text.slice(0, Math.floor(packet.messages[0].text.length / 2));
    }
    return copy(packet);
  }
  reset(key) { this.receipts.delete(key); }
  requireEvidence(key, ids) {
    const state = this.get(key), receipt = this.receipts.get(key);
    if (!Array.isArray(ids) || !ids.length || ids.length > 10 || ids.some(id => typeof id !== 'string' || state.deletedIds.includes(id) || !receipt?.ids.has(id))) fail('必须引用当前会话实际展示的来源编号');
    return [...new Set(ids)].map(id => {
      const raw = state.messages.find(m => m.id === id);
      if (raw) return raw;
      const summary = LISTS.flatMap(k => state[k]).find(item => item.sources.includes(id));
      return { id, isSelf: true, retainedSummary: !!summary, userId: '', eventAt: null };
    });
  }
  offeredMessages(key, messages) {
    const current = this.get(key);
    const offered = current.messages.filter(m => messages.some(n => n.id === m.id || (n.messageId && String(n.messageId) === m.messageId)
      || (n.seq != null && n.seq === m.seq && n.time === m.time)));
    this.offered(key, { messages: offered, media: [], topics: [], facts: [], questions: [], uncertainties: [] });
  }
  offered(key, packet, preparedSources = []) {
    const receipt = this.receipts.get(key) || { ids: new Set(), media: new Set() };
    for (const m of packet.messages) receipt.ids.add(m.id);
    receipt.batch = [...new Set([...(receipt.batch || []), ...packet.messages.map(m => m.id)])];
    // Previously validated summaries remain usable when their raw source has
    // aged out; this grants a reference to the summary, not the missing original.
    for (const k of LISTS) for (const item of packet[k]) for (const id of item.sources) receipt.ids.add(id);
    for (const m of packet.media) if (m.status === 'understood' || preparedSources.includes(m.sourceId)) receipt.media.add(m.sourceId);
    const current = this.get(key);
    const shownIds = packet.messages.filter(message => current.messages.some(raw => raw.id === message.id && !raw.isSelf) && !current.deletedIds.includes(message.id)).map(message => message.id);
    const modelSeenIds = [...new Set([...current.modelSeenIds, ...shownIds])];
    if (modelSeenIds.length !== current.modelSeenIds.length) this.save(key, { ...current, modelSeenIds });
    // Visual batches can include sources outside the bounded textual snapshot.
    // Acknowledge exactly the evidence attached by the bridge, still scoped to
    // prepared media belonging to this conversation.
    for (const sourceId of preparedSources) if (current.media.some(m => m.sourceId === sourceId && ['prepared', 'understood'].includes(m.status))) receipt.media.add(sourceId);
    const valid = new Set([...current.messages.map(m => m.id), ...LISTS.flatMap(k => current[k].flatMap(item => item.sources))]);
    receipt.ids = new Set([...receipt.ids].filter(id => valid.has(id) && !current.deletedIds.includes(id))); this.receipts.set(key, receipt);
    receipt.batch = receipt.batch.filter(id => current.messages.some(m => m.id === id) && !current.deletedIds.includes(id));
  }
  update(key, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['revision', ...LISTS, 'decision', 'media', 'discardMessageIds', 'memoryReview'].includes(k))) fail('实时记忆更新参数无效');
    const state = copy(this.get(key)), receipt = this.receipts.get(key);
    if (input.revision !== state.revision) fail('实时记忆版本已变化，请重新读取', 409);
    const evidence = value => {
      this.requireEvidence(key, value);
      return [...new Set(value)];
    };
    if (input.memoryReview !== undefined) {
      const review = input.memoryReview;
      if (!review || Object.keys(review).some(field => !['sources','outcome'].includes(field)) || !['no_memory','candidates_staged'].includes(review.outcome)) fail('整理回执需要sources与no_memory或candidates_staged');
      const sources = evidence(review.sources), progress = this.getMemoryProgress(key, sources);
      if (sources.some(id => !state.messages.some(message => message.id === id && !message.isSelf))) fail('整理回执须引用已展示的用户原文');
      if (sources.some(id => review.outcome === 'candidates_staged' ? !progress[id]?.candidateCount : progress[id]?.candidateCount > 0)) fail('整理结论与当前候选记录不一致', 409);
      state.memoryReviews = [...state.memoryReviews.filter(item => !sources.includes(item.id)), ...sources.map(id => {
        const old = state.memoryReviews.find(item => item.id === id && item.outcome === review.outcome);
        return { id, outcome: review.outcome, reviewedAt: old?.reviewedAt ?? this.now() };
      })];
    }
    for (const k of LISTS) if (input[k] !== undefined) {
      if (!Array.isArray(input[k]) || input[k].length > (k === 'topics' ? 5 : 10)) fail('实时记忆条目过多');
      const previous = state[k];
      state[k] = input[k].map(item => {
        if (!item || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 500 || !['active', 'dormant', 'resolved'].includes(item.status)) fail('条目需要text和有效status');
        if (!['reported', 'confirmed', 'inferred'].includes(item.certainty)) fail('必须区分转述、确认和推测');
        const sources = evidence(item.sources);
        if (k === 'facts' && item.certainty === 'confirmed' && this.requireEvidence(key, sources).every(m => m.isSelf)) fail('机器人自述不能独自确认用户事实');
        const old = previous.find(p => item.id ? p.id === item.id : p.text === item.text && JSON.stringify(p.sources) === JSON.stringify(sources));
        if (item.id && !old) fail('条目ID不存在，请省略ID创建');
        const changed = !old || old.text !== item.text || old.status !== item.status || old.certainty !== item.certainty || JSON.stringify(old.sources) !== JSON.stringify(sources);
        const evidenceTimes = this.requireEvidence(key, sources).map(m => m.eventAt ?? m.receivedAt ?? m.time).filter(Number.isFinite);
        return { id: old?.id || crypto.randomUUID(), text: item.text, status: item.status, certainty: item.certainty, sources,
          updatedAt: changed ? this.now() : old.updatedAt, modifiedAt: changed ? this.now() : (old.modifiedAt ?? old.updatedAt),
          lastEvidenceAt: !old || JSON.stringify(old.sources) !== JSON.stringify(sources) ? Math.max(old?.lastEvidenceAt ?? 0, ...evidenceTimes, 0) || this.now() : (old.lastEvidenceAt ?? old.updatedAt) };
      });
      if (new Set(state[k].map(item => item.id)).size !== state[k].length) fail('条目ID不能重复');
    }
    if (input.media !== undefined) {
      if (!Array.isArray(input.media) || input.media.length > 10) fail('媒体摘要过多');
      for (const item of input.media) {
        if (!item || !receipt?.media.has(item.sourceId)) fail('只能总结已提供证据的媒体');
        const target = state.media.find(m => m.sourceId === item.sourceId);
        if (target?.tiles) {
          if (item.tiles === undefined && item.summary === undefined || item.tiles !== undefined && (!Array.isArray(item.tiles) || !item.tiles.length || item.tiles.length > 5)) fail('分片摘要每批需要 1 至 5 片');
          for (const result of item.tiles || []) {
            const tile = target.tiles.find(part => part.index === result?.index);
            if (!tile || !receipt.tiles?.get(item.sourceId)?.has(tile.index) || typeof result.summary !== 'string' || !result.summary.trim() || result.summary.length > 400) fail('只能总结本会话已展示的分片');
            tile.summary = result.summary.trim();
            tile.status = 'understood';
          }
          if (item.summary !== undefined) {
            const complete = target.tiles.every(tile => tile.summary);
            const partial = target.tiles.some(tile => tile.summary) && target.tiles.every(tile => tile.summary || tile.status === 'failed');
            if ((!complete && !partial) || typeof item.summary !== 'string' || !item.summary.trim() || item.summary.length > 600) fail('合并摘要需要先整理全部已取得的分片');
            target.summary = item.summary.trim();
            target.status = complete ? 'understood' : 'partial';
          }
          target.updatedAt = this.now();
          continue;
        }
        if (typeof item.summary !== 'string' || !item.summary.trim() || item.summary.length > 600) fail('只能总结已提供证据的媒体');
        if (!target || !['prepared', 'understood'].includes(target.status)) fail('媒体证据已失效');
        target.summary = item.summary; target.status = 'understood'; target.updatedAt = this.now();
      }
    }
    if (input.decision !== undefined) {
      const d = input.decision;
      if (!d || !['observe', 'need_context', 'reply'].includes(d.action) || typeof d.note !== 'string' || d.note.length > 300) fail('参与决策必须为observe/need_context/reply和简短说明');
      const sources = evidence(d.sources);
      state.decision = { action: d.action, note: d.note, sources, ...participationDecisionFields(d), updatedAt: this.now() };
      state.consideredIds = [...new Set([...state.consideredIds, ...(receipt.batch || []), ...sources])].slice(-this.maxMessages);
    }
    if (input.discardMessageIds !== undefined) {
      const ids = new Set(evidence(input.discardMessageIds));
      if (state.deletedIds.length + ids.size > 10000) fail('删除记录容量已满，请由管理员维护存储', 409);
      if ([...ids].some(id => !state.messages.some(m => m.id === id && !m.isSelf))) fail('只能清除已展示的收到的消息');
      const media = new Set(state.messages.filter(m => ids.has(m.id)).flatMap(m => m.media.map(x => x.sourceId)));
      state.messages = state.messages.filter(m => !ids.has(m.id));
      state.media = state.media.filter(m => !media.has(m.sourceId));
      for (const k of LISTS) state[k] = state[k].filter(x => !x.sources.some(id => ids.has(id)));
      if (state.decision?.sources.some(id => ids.has(id))) state.decision = null;
      state.consideredIds = state.consideredIds.filter(id => !ids.has(id));
      state.modelSeenIds = state.modelSeenIds.filter(id => !ids.has(id));
      state.memoryReviews = state.memoryReviews.filter(item => !ids.has(item.id));
      state.deletedIds = [...new Set([...state.deletedIds, ...ids])];
    }
    state.revision++; state.updatedAt = this.now(); this.save(key, state);
    if (input.decision) receipt.batch = [];
    if (input.discardMessageIds) {
      for (const id of input.discardMessageIds) receipt.ids.delete(id);
      receipt.batch = (receipt.batch || []).filter(id => !state.deletedIds.includes(id));
      receipt.media = new Set([...receipt.media].filter(id => state.media.some(m => m.sourceId === id)));
      for (const sourceId of receipt.tiles?.keys() || []) if (!receipt.media.has(sourceId)) receipt.tiles.delete(sourceId);
    }
    return { revision: state.revision, decision: state.decision };
  }
}

export class ObservationQueue {
  constructor() { this.running = 0; this.pending = []; }
  run(task) {
    if (this.pending.length >= 32) return Promise.reject(Error('观察队列繁忙'));
    return new Promise((resolve, reject) => {
      this.pending.push({ task, resolve, reject }); this.drain();
    });
  }
  drain() {
    while (this.running < 2 && this.pending.length) {
      const item = this.pending.shift(); this.running++;
      Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => { this.running--; this.drain(); });
    }
  }
}

// A deterministic selection of existing, read-only media capabilities; never selects a text rewriter.
export function observationServices(source, services) {
  const ids = source.type === 'link' ? ['bilibili.storyboard', 'bilibili.frames', 'bilibili.transcript']
    : source.type === 'voice' ? ['media.transcript'] : ['media.storyboard', 'media.frames', 'media.transcript'];
  const found = ids.filter(id => services.some(s => s.id === id && s.effect === 'read' && s.permission === 'allow'));
  return found.some(id => id.endsWith('.storyboard')) ? found.filter(id => id.endsWith('.storyboard')) : found;
}
