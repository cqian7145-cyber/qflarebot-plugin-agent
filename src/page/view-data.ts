/**
 * 渲染：运行数据与配置表单
 *
 * **这是浏览器要执行的纯 JS**，放在 TS 模板字符串里导出。
 * 不要在这里写 TypeScript 类型注解 —— 构建时不会剥离，浏览器拿到会语法错误。
 * 片段由 `src/page/script.ts` 按顺序拼装，共享同一作用域（见那里的说明）。
 */
export const VIEW_DATA = `
/* ---------------------------------------------------------------- 渲染：表格 */

function renderTable(tbody, rows, columns, emptyText) {
  tbody.innerHTML = ''
  if (!rows.length) {
    const tr = document.createElement('tr')
    const td = document.createElement('td')
    td.colSpan = columns.length
    td.className = 'qb-muted'
    td.style.textAlign = 'center'
    td.style.padding = 'var(--qb-space-5)'
    td.textContent = emptyText
    tr.appendChild(td)
    tbody.appendChild(tr)
    return
  }
  for (const row of rows) {
    const tr = document.createElement('tr')
    for (const column of columns) {
      const td = document.createElement('td')
      if (column.num) td.className = 'num'
      const value = column.render ? column.render(row) : row[column.key]
      if (value instanceof Node) td.appendChild(value)
      else td.textContent = value ?? ''
      tr.appendChild(td)
    }
    tbody.appendChild(tr)
  }
}

function renderData() {
  const personas = (state.config.personas ?? []).map((p) => p.name).filter(Boolean)

  const convKeyword = ($('convSearch').value ?? '').trim().toLowerCase()
  const bindings = (state.bindings ?? []).filter(
    (row) => !convKeyword || row.conversation.toLowerCase().includes(convKeyword),
  )
  renderTable(
    $('convRows'),
    bindings,
    [
      { key: 'conversation' },
      {
        key: 'persona',
        render: (row) => {
          const select = document.createElement('select')
          select.className = 'qb-input'
          select.setAttribute('aria-label', row.conversation + ' 的人格')
          const none = document.createElement('option')
          none.value = ''
          none.textContent = '（不绑定）'
          select.appendChild(none)
          for (const name of personas) {
            const option = document.createElement('option')
            option.value = name
            option.textContent = name
            if (name === row.persona) option.selected = true
            select.appendChild(option)
          }
          select.addEventListener('change', () => {
            void bindPersona(row.conversation, select.value)
          })
          return select
        },
      },
      { key: 'updatedAtLocal' },
      {
        key: 'ops',
        render: (row) => {
          const btn = document.createElement('button')
          btn.className = 'qb-btn'
          btn.type = 'button'
          btn.textContent = '清除绑定'
          btn.addEventListener('click', () => void bindPersona(row.conversation, ''))
          return btn
        },
      },
    ],
    '还没有会话绑定人格。在群里发「/agent persona 名字」就会出现在这里',
  )

  $('scheduleCount').textContent = (state.schedules ?? []).length
    ? '（' + state.schedules.length + '）'
    : ''
  renderTable(
    $('scheduleRows'),
    state.schedules ?? [],
    [
      {
        key: 'name',
        render: (row) => {
          const wrap = document.createElement('div')
          const title = document.createElement('div')
          title.style.fontWeight = '600'
          title.textContent = row.name || row.prompt?.slice(0, 32) || row.id
          wrap.appendChild(title)
          if (row.name && row.prompt) {
            const sub = document.createElement('div')
            sub.className = 'qb-muted'
            sub.style.fontSize = 'var(--qb-text-xs)'
            sub.textContent = row.prompt.slice(0, 60)
            wrap.appendChild(sub)
          }
          return wrap
        },
      },
      {
        key: 'schedule',
        render: (row) => {
          const wrap = document.createElement('div')
          const main = document.createElement('div')
          main.textContent = row.cronExpr ? row.cronExpr : (row.dueAtLocal ?? '')
          wrap.appendChild(main)
          const sub = document.createElement('div')
          sub.className = 'qb-muted'
          sub.style.fontSize = 'var(--qb-text-xs)'
          sub.textContent = (row.timezone || state.config.timezone || '') + (row.dueAtLocal && row.cronExpr ? ' · 下次 ' + row.dueAtLocal : '')
          wrap.appendChild(sub)
          return wrap
        },
      },
      {
        key: 'delivery',
        render: (row) => {
          if (row.delivery?.enabled && row.delivery?.targetId) {
            return row.delivery.scene + ':' + row.delivery.targetId + ' (' + (row.delivery.format || 'markdown') + ')'
          }
          return row.conversation || '本会话'
        },
      },
      {
        key: 'status',
        render: (row) => {
          const wrap = document.createElement('div')
          const badge = document.createElement('span')
          const isActive = row.enabled !== false && row.status !== 'paused'
          badge.className = 'badge ' + (isActive ? 'badge--success' : '')
          badge.textContent = isActive ? '启用' : '暂停'
          wrap.appendChild(badge)
          if ((row.consecutiveFailures ?? 0) > 0) {
            const fail = document.createElement('span')
            fail.className = 'badge badge--danger'
            fail.style.marginLeft = '4px'
            fail.textContent = '失败 ' + row.consecutiveFailures
            wrap.appendChild(fail)
          }
          if (row.lastDeliveryAtLocal) {
            const sub = document.createElement('div')
            sub.className = 'qb-muted'
            sub.style.fontSize = 'var(--qb-text-xs)'
            sub.textContent = '上次投递 ' + row.lastDeliveryAtLocal
            wrap.appendChild(sub)
          }
          return wrap
        },
      },
      {
        key: 'ops',
        render: (row) => {
          const bar = document.createElement('div')
          bar.style.display = 'flex'
          bar.style.gap = '4px'
          bar.style.flexWrap = 'wrap'
          const mk = (label, onClick) => {
            const b = document.createElement('button')
            b.className = 'qb-btn'
            b.type = 'button'
            b.textContent = label
            b.addEventListener('click', () => void onClick())
            return b
          }
          const isActive = row.enabled !== false && row.status !== 'paused'
          bar.appendChild(mk('执行', () => triggerTask(row.id)))
          bar.appendChild(mk(isActive ? '暂停' : '恢复', () => toggleTask(row.id, !isActive)))
          bar.appendChild(mk('历史', () => openTaskRuns(row)))
          bar.appendChild(mk('取消', () => cancelTask(row)))
          return bar
        },
      },
    ],
    '没有定时任务，点击右上角「新建任务」创建结构化自动化任务',
  )

  renderTable(
    $('controlAuditRows'),
    state.controlAudits ?? [],
    [
      { key: 'createdAtLocal' },
      { key: 'entrypoint' },
      { key: 'operation' },
      { key: 'targetId', render: (row) => row.targetId || row.targetType || '-' },
      {
        key: 'status',
        render: (row) => {
          const badge = document.createElement('span')
          badge.className = 'badge ' + (row.status === 'success' ? 'badge--success' : 'badge--danger')
          badge.textContent = row.status
          return badge
        },
      },
    ],
    '暂无控制平面审计记录',
  )

  $('auditHint').textContent = state.config.enable_audit
    ? '最近 30 条'
    : '需要打开「记录工具调用」才会收集'
  renderTable(
    $('auditRows'),
    state.audits ?? [],
    [
      { key: 'createdAtLocal' },
      { key: 'toolName' },
      {
        key: 'status',
        render: (row) => {
          const badge = document.createElement('span')
          badge.className = 'badge ' + (row.status === 'success' ? 'badge--success' : 'badge--danger')
          badge.textContent = row.status
          return badge
        },
      },
      { key: 'durationMs', num: true, render: (row) => row.durationMs + ' ms' },
    ],
    state.config.enable_audit ? '还没有工具调用记录' : '审计未开启',
  )

  renderTable(
    $('stats'),
    state.stats ?? [],
    [
      { key: 'day' },
      { key: 'runs', num: true },
      { key: 'failed', num: true },
      { key: 'tool_calls', num: true },
      {
        key: 'input_tokens',
        num: true,
        render: (row) => {
          const input = row.input_tokens ?? 0
          const cached = row.cached_tokens ?? 0
          if (!cached || !input) return String(input)
          return input + ' (' + Math.round((cached / input) * 100) + '%)'
        },
      },
    ],
    '还没有统计数据',
  )

  const keys = state.config.overriddenKeys ?? []
  $('overrideState').textContent = keys.length
    ? '已改 ' + keys.length + ' 项：' + keys.join('、')
    : '本页还没有改过任何项'
  notifyResize()
}

async function triggerTask(id) {
  try {
    const res = await postJson('/api/tasks/' + encodeURIComponent(id) + '/trigger', {})
    const status = res.data?.status ?? 'done'
    notify('已触发执行：' + status, status === 'DELIVERED' || status === 'GENERATED' ? 'success' : 'warning')
    await load()
  } catch (e) {
    notify('执行失败：' + e.message, 'error')
  }
}

async function toggleTask(id, enable) {
  try {
    await postJson('/api/tasks/' + encodeURIComponent(id) + (enable ? '/resume' : '/pause'), {})
    notify(enable ? '任务已恢复' : '任务已暂停', 'success')
    await load()
  } catch (e) {
    notify('操作失败：' + e.message, 'error')
  }
}

async function cancelTask(row) {
  const ok = await confirmAction({
    title: '取消定时任务',
    text: '确定要取消任务「' + (row.name || row.id) + '」吗？取消后不再自动执行。',
    confirmText: '取消任务',
    danger: true,
  })
  if (!ok) return
  try {
    await request('/api/tasks/' + encodeURIComponent(row.id), { method: 'DELETE' })
    notify('任务已取消', 'success')
    await load()
  } catch (e) {
    notify('取消失败：' + e.message, 'error')
  }
}

async function openTaskRuns(row) {
  let runs = []
  try {
    const res = await get('/api/tasks/' + encodeURIComponent(row.id) + '/runs')
    runs = res.data ?? []
  } catch (e) {
    notify('读取历史失败：' + e.message, 'error')
    return
  }
  const mask = document.createElement('div')
  mask.className = 'modal-mask'
  mask.innerHTML =
    '<div class="modal" role="dialog" aria-modal="true" aria-label="任务运行历史" style="width: min(100%, 44rem)">' +
      '<h3>任务运行历史：' + esc(row.name || row.id) + '</h3>' +
      '<div id="taskRunsBody" style="max-height: 24rem; overflow: auto"></div>' +
      '<div class="modal-actions" style="margin-top: var(--qb-space-4)">' +
        '<button class="qb-btn" data-act="cancel" type="button">关闭</button>' +
      '</div>' +
    '</div>'
  document.body.appendChild(mask)
  const container = mask.querySelector('#taskRunsBody')
  if (!runs.length) {
    const p = document.createElement('p')
    p.className = 'qb-muted'
    p.textContent = '暂无运行记录'
    container.appendChild(p)
  } else {
    for (const run of runs) {
      const card = document.createElement('div')
      card.style.cssText = 'border: 1px solid var(--qb-border); border-radius: 8px; padding: 10px; margin-bottom: 8px'
      const top = document.createElement('div')
      top.style.cssText = 'display: flex; justify-content: space-between; align-items: center; gap: 8px'
      const badge = document.createElement('span')
      badge.className = 'badge ' + (run.status === 'DELIVERED' || run.status === 'GENERATED' ? 'badge--success' : 'badge--danger')
      badge.textContent = run.status
      top.appendChild(badge)
      if (run.status === 'DELIVERY_FAILED') {
        const btn = document.createElement('button')
        btn.className = 'qb-btn'
        btn.type = 'button'
        btn.textContent = '仅重投'
        btn.addEventListener('click', async () => {
          try {
            await postJson('/api/tasks/' + encodeURIComponent(row.id) + '/redeliver', { runId: run.id })
            notify('已重新投递保存内容', 'success')
            mask.remove()
            await load()
          } catch (e) {
            notify('重投失败：' + e.message, 'error')
          }
        })
        top.appendChild(btn)
      }
      card.appendChild(top)
      const info = document.createElement('p')
      info.className = 'qb-muted'
      info.style.cssText = 'font-size: var(--qb-text-xs); margin: 4px 0 0'
      info.textContent = 'run=' + run.id + (run.last_message_id ? ' · msgId=' + run.last_message_id : '') + (run.error_message ? ' · 错误：' + run.error_message : '')
      card.appendChild(info)
      container.appendChild(card)
    }
  }
  const release = trapFocus(mask)
  const close = () => { document.removeEventListener('keydown', onKey); release(); mask.remove(); notifyResize() }
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close() } }
  document.addEventListener('keydown', onKey)
  mask.addEventListener('click', (e) => {
    if (e.target === mask || e.target?.dataset?.act === 'cancel') close()
  })
}

async function openTaskModal() {
  const mask = document.createElement('div')
  mask.className = 'modal-mask'
  mask.innerHTML =
    '<div class="modal" role="dialog" aria-modal="true" aria-label="新建定时任务" style="width: min(100%, 38rem)">' +
      '<h3>新建结构化定时任务</h3>' +
      '<p>Prompt 只描述生成内容；后端会按设定目标和格式自动投递，无需在提示词里写发送工具。</p>' +
      '<div class="field"><label for="taskName">任务名称</label><input class="qb-input" id="taskName" placeholder="例如：小满·全球情报晚报" /></div>' +
      '<div class="field"><label for="taskCron">Cron 表达式（5 字段）</label><input class="qb-input mono-input" id="taskCron" value="0 18 * * *" /></div>' +
      '<div class="field"><label for="taskTz">时区</label><input class="qb-input mono-input" id="taskTz" value="' + esc(state.config.timezone || 'Asia/Shanghai') + '" /></div>' +
      '<div class="field"><label for="taskPrompt">内容生成提示词</label><textarea class="qb-textarea" id="taskPrompt" placeholder="搜索并生成今日全球情报晚报"></textarea></div>' +
      '<div class="field"><label for="taskScene">投递场景</label><select class="qb-input" id="taskScene"><option value="group">QQ 群 (group)</option><option value="c2c">QQ 私聊 (c2c)</option></select></div>' +
      '<div class="field"><label for="taskTarget">投递目标 OpenID</label><input class="qb-input mono-input" id="taskTarget" placeholder="group_openid 或 user_openid" /></div>' +
      '<div class="field"><label for="taskFormat">投递格式</label><select class="qb-input" id="taskFormat"><option value="markdown">Markdown</option><option value="text">纯文本</option></select></div>' +
      '<p class="qb-muted" style="font-size: var(--qb-text-xs)" id="taskErr" role="alert"></p>' +
      '<div class="modal-actions" style="margin-top: var(--qb-space-4)">' +
        '<button class="qb-btn" data-act="cancel" type="button">取消</button>' +
        '<button class="qb-btn qb-btn--primary" data-act="save" type="button">创建</button>' +
      '</div>' +
    '</div>'
  document.body.appendChild(mask)
  const release = trapFocus(mask)
  const close = () => { document.removeEventListener('keydown', onKey); release(); mask.remove(); notifyResize() }
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close() } }
  document.addEventListener('keydown', onKey)
  mask.addEventListener('click', async (e) => {
    const act = e.target?.dataset?.act
    if (act === 'cancel' || e.target === mask) return close()
    if (act !== 'save') return
    const prompt = mask.querySelector('#taskPrompt').value.trim()
    const targetId = mask.querySelector('#taskTarget').value.trim()
    if (!prompt || !targetId) {
      mask.querySelector('#taskErr').textContent = '请填写任务提示词和投递目标 OpenID'
      return
    }
    try {
      await postJson('/api/tasks', {
        name: mask.querySelector('#taskName').value.trim(),
        cron: mask.querySelector('#taskCron').value.trim(),
        timezone: mask.querySelector('#taskTz').value.trim() || 'Asia/Shanghai',
        prompt,
        delivery: {
          enabled: true,
          scene: mask.querySelector('#taskScene').value,
          targetId,
          format: mask.querySelector('#taskFormat').value,
          retryLimit: 3,
        },
      })
      close()
      notify('定时任务已创建', 'success')
      await load()
    } catch (err) {
      mask.querySelector('#taskErr').textContent = '创建失败：' + err.message
    }
  })
}

async function bindPersona(conversation, persona) {
  try {
    await postJson('/api/persona', { conversation, persona })
    notify(persona ? '已绑定 ' + persona : '已清除绑定', 'success')
    await load()
  } catch (e) {
    notify('保存失败：' + e.message, 'error')
  }
}

/* ---------------------------------------------------------------- 渲染：配置 */

function renderConfig(keepPrompt = false) {
  const c = state.config
  const p = state.prompt ?? {}

  if (!keepPrompt) $('promptBox').value = c.system_prompt ?? ''
  const badge = $('promptSourceBadge')
  if (badge) {
    badge.textContent = p.source === 'd1'
      ? 'D1 v' + (p.version ?? '?')
      : p.source === 'kv'
        ? 'KV 覆盖'
        : '插件配置'
  }
  $('promptState').textContent = p.source === 'd1'
    ? '当前生效版本：D1 v' + (p.version ?? '?') + (p.createdAtLocal ? ' · ' + p.createdAtLocal : '')
    : p.source === 'kv'
      ? '当前来自 KV 覆盖；保存后将统一写入 D1 版本库'
      : '来自插件配置'

  if (!localEdits.has('wake_prefix')) $('wakePrefix').value = c.wake_prefix ?? '/'
  if (!localEdits.has('friend_needs_wake_prefix')) setSwitch($('friendPrefix'), c.friend_needs_wake_prefix)

  for (const sw of document.querySelectorAll('[data-flag]')) {
    if (!localEdits.has(sw.dataset.flag)) setSwitch(sw, c[sw.dataset.flag])
  }

  if (!localEdits.has('max_model_steps')) $('maxSteps').value = c.max_model_steps ?? ''
  if (!localEdits.has('max_tool_calls')) $('maxToolCalls').value = c.max_tool_calls ?? ''
  if (!localEdits.has('history_limit')) $('historyLimit').value = c.history_limit ?? ''
  if (!localEdits.has('request_timeout_ms')) $('timeoutMs').value = c.request_timeout_ms ?? ''
  if (!localEdits.has('timezone')) $('timezone').value = c.timezone ?? ''
  if (!localEdits.has('context_compression')) $('contextCompression').value = c.context_compression ?? 'truncate'
  if (!localEdits.has('reply_mention')) $('replyMention').value = c.reply_mention ?? 'off'
  if (!localEdits.has('max_context_tokens')) $('maxContextTokens').value = c.max_context_tokens ?? ''
  if (!localEdits.has('rate_limit_per_minute')) $('rateLimit').value = c.rate_limit_per_minute ?? ''

  if (!localEdits.has('content_filter_keywords') && !($('filterKeywords').querySelector('input')?.value)) createListInput(
    $('filterKeywords'),
    splitKeywords(c.content_filter_keywords),
    (values) => void savePatch({ content_filter_keywords: values.join(',') }),
    '关键词回车',
  )

  // 最后统一打「已改」标记：它依赖上面所有控件的值都已渲染完
  renderOverrideBadges()
}

function splitKeywords(raw) {
  if (!raw) return []
  return String(raw)
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 给「被页面改过」的配置项加「已改」标记 + 单项恢复。
 *
 * ## 为什么要做
 *
 * 之前只有底部一个「全部恢复成配置值」。用户改了某一项想单独退回去，
 * 只能全部重置再重改一遍——而面板配置是权威默认值，改坏了很难找回原样。
 * AstrBot 的做法是「改过的字段标圆点，和默认不一样的可以恢复默认」。
 *
 * ## 实现方式：幂等注入，不改 HTML 结构
 *
 * 标记不写死在 HTML 里，而是渲染时按 overriddenKeys 动态插到对应
 * setting-row 的标题旁。好处：
 * - 字段增减只改这张映射表，不用同时改模板
 * - 反复渲染不会重复插入（先清理再插）
 *
 * ## 为什么用「字段 → 控件 id」而不是反过来
 *
 * 一个配置项可能对应多个控件（比如 friend_needs_wake_prefix 是开关），
 * 反过来查需要遍历 DOM；用映射表直接定位更快也更明确。
 */
const FIELD_CONTROL = {
  model: 'modelSelect',
  system_prompt: 'promptBox',
  wake_prefix: 'wakePrefix',
  friend_needs_wake_prefix: 'friendPrefix',
  max_model_steps: 'maxSteps',
  max_tool_calls: 'maxToolCalls',
  history_limit: 'historyLimit',
  request_timeout_ms: 'timeoutMs',
  timezone: 'timezone',
  context_compression: 'contextCompression',
  reply_mention: 'replyMention',
  max_context_tokens: 'maxContextTokens',
  rate_limit_per_minute: 'rateLimit',
  enable_tools: null,
  enable_vfs: null,
  enable_schedule: null,
  enable_skills: null,
  enable_memory: null,
  enable_mcp: null,
  enable_audit: null,
  show_typing: null,
  isolate_sessions: null,
  expose_sender_id: null,
  expose_datetime: null,
  content_filter_keywords: 'filterKeywords',
  personas: null,
  default_persona: 'defaultPersona',
}

/** 字段 → 人话名字。标在标记的 title 上，鼠标悬停能看到改的是哪一项 */
const FIELD_LABEL = {
  model: '模型',
  system_prompt: '系统提示词',
  wake_prefix: '唤醒前缀',
  friend_needs_wake_prefix: '单聊需要前缀',
  max_model_steps: '模型步数',
  max_tool_calls: '工具调用数',
  history_limit: '历史条数',
  request_timeout_ms: '模型超时',
  timezone: '时区',
  context_compression: '上下文压缩',
  reply_mention: '@ 说话人',
  max_context_tokens: '压缩阈值',
  rate_limit_per_minute: '每分钟上限',
  enable_tools: '工具调用',
  enable_vfs: '虚拟工作区',
  enable_schedule: '定时任务',
  enable_skills: '技能',
  enable_memory: '长期记忆',
  enable_mcp: 'MCP 服务网关',
  enable_audit: '记录工具调用',
  show_typing: '正在输入',
  isolate_sessions: '会话隔离',
  expose_sender_id: '说话人 ID',
  expose_datetime: '当前时间',
  content_filter_keywords: '内容安全关键词',
  personas: '人格列表',
  default_persona: '默认人格',
}

/**
 * 把一个控件定位到它所在的 setting-row（或等价的容器）。
 *
 * 找不到就返回 null —— 标记是**增强**，不该因为 DOM 结构变化就报错。
 */
function rowOf(control) {
  if (!control) return null
  // 开关按钮的直接父级是 .setting-control，再往上是 .setting-row
  return control.closest('.setting-row') ?? control.closest('.field') ?? control.closest('.qb-card') ?? null
}

/** 清掉上一次渲染插入的标记（幂等的前提） */
function clearOverrideBadges() {
  for (const el of document.querySelectorAll('.override-badge')) el.remove()
}

/**
 * 给一个字段的控件加「已改」标记 + 恢复按钮。
 *
 * 标记挂在标题（.setting-label）后面而不是控件旁边：控件区通常已经
 * 很挤（输入框 + 单位），再塞按钮会换行。
 */
function markOverridden(field, control) {
  const row = rowOf(control)
  if (!row) return

  const host = control.matches('.card-title') ? control : row.querySelector('.setting-label, label, .card-title') ?? row
  const badge = document.createElement('span')
  badge.className = 'override-badge'
  badge.style.cssText = [
    'display: inline-flex',
    'align-items: center',
    'gap: 4px',
    'margin-left: 6px',
    'padding: 0 6px',
    'height: 18px',
    'border-radius: 999px',
    'border: 1px solid var(--qb-warning)',
    'color: var(--qb-warning)',
    'font-size: 11px',
    'font-weight: 500',
    'vertical-align: middle',
  ].join(';')
  badge.title = '「' + (FIELD_LABEL[field] ?? field) + '」被本页改过，点 × 恢复成插件配置里的值'

  const text = document.createElement('span')
  text.textContent = '已改'
  badge.appendChild(text)

  const undo = document.createElement('button')
  undo.type = 'button'
  undo.textContent = '×'
  undo.setAttribute('aria-label', '恢复「' + (FIELD_LABEL[field] ?? field) + '」为插件配置里的值')
  // 点击热区要够大：规范要求触控目标不小于 44px，但这个 × 很小，
  // 用 padding 把热区撑开（视觉上仍是小 ×，不会撑大徽标）
  undo.style.cssText = [
    'border: 0',
    'background: transparent',
    'color: inherit',
    'cursor: pointer',
    'font-size: 13px',
    'line-height: 1',
    'padding: 0 2px',
    'margin: -8px -4px -8px 0',
    'min-width: 44px',
    'min-height: 44px',
  ].join(';')
  undo.addEventListener('click', async (event) => {
    event.preventDefault()
    event.stopPropagation()
    await resetField(field)
  })
  badge.appendChild(undo)

  host.appendChild(badge)
}

/**
 * 恢复单个字段。
 *
 * 走 POST /api/settings 的 reset: [字段] —— 后端早就支持，
 * 之前只是页面没用。patch: { 字段: null } 效果相同，用 reset 更直白。
 */
async function resetField(field) {
  if (pendingWrites) return
  const ok = await confirmAction({ title: '恢复配置值', text: '恢复「' + (FIELD_LABEL[field] ?? field) + '」并丢弃这一项的未保存修改？', confirmText: '恢复' })
  if (!ok || pendingWrites) return
  pendingWrites += 1
  updateSaveStatus()
  const release = lockResetFields([field])
  try {
    await queueSettings(() => postJson('/api/settings', { reset: [field] }))
    savedRevision += 1
    const refreshed = await load([field])
    notify(refreshed ? '已恢复「' + (FIELD_LABEL[field] ?? field) + '」' : '恢复已生效，但刷新失败；请重试刷新', refreshed ? 'success' : 'warning')
  } catch (e) {
    notify('恢复失败，修改已保留：' + e.message, 'error')
  } finally {
    release()
    pendingWrites -= 1
    updateSaveStatus()
  }
}

/**
 * 给所有被改过的项加标记。在 renderConfig 末尾调。
 *
 * 注意 personas / default_persona 这类也在 overriddenKeys 里，
 * 但它们没有单一控件，标记会挂在「人格」卡片的标题上。
 */
function renderOverrideBadges() {
  clearOverrideBadges()
  const keys = state.config.overriddenKeys ?? []
  if (!keys.length) return

  for (const field of keys) {
    const controlId = FIELD_CONTROL[field]
    if (controlId) {
      const control = $(controlId)
      if (control) markOverridden(field, control)
      continue
    }

    // 没有单一控件的（人格列表、默认人格）：挂到「人格」卡片的标题上。
    //
    // 用标题文本定位而不是「面板 + 第几个卡片」这种路径选择器：
    // 后者依赖 DOM 层级和顺序，改一下卡片布局就失效，
    // 而且选择器字符串会和结构测试里的面板统计互相干扰。
    if (field === 'personas' || field === 'default_persona') {
      const title = [...document.querySelectorAll('.card-title')].find((el) =>
        el.textContent.includes('人格'),
      )
      if (title) markOverridden(field, title)
      continue
    }
    const sw = document.querySelector('[data-flag="' + field + '"]')
    if (sw) markOverridden(field, sw)
  }
}

`
