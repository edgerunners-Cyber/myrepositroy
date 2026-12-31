const state = {
  csrfToken: null,
  member: null,
  inviteToken: null,
  authMode: 'password',
  tools: [],
  selectedTool: null,
  overview: null,
  approvals: [],
  tasks: [],
  reports: [],
  features: [],
  featureStats: null,
  featureFilter: 'all',
  adsOverview: null,
  planFeature: null,
  revisionOfRequestId: null,
  currentView: 'overview',
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function showToast(message, kind = 'info') {
  const node = $('#toast');
  node.textContent = message;
  node.className = `toast${kind === 'error' ? ' error' : ''}`;
  node.hidden = false;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { node.hidden = true; }, 4200);
}

function text(value, fallback = '—') {
  return value === null || value === undefined || value === '' ? fallback : String(value);
}

function el(tag, properties = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(properties)) {
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('data-')) node.setAttribute(key, value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Singapore',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function statusClass(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z_]/g, '');
}

async function api(path, options = {}) {
  const method = String(options.method ?? 'GET').toUpperCase();
  const headers = new Headers(options.headers ?? {});
  if (options.body && !(options.body instanceof FormData) && typeof options.body !== 'string') {
    headers.set('Content-Type', 'application/json');
    options.body = JSON.stringify(options.body);
  }
  if (method !== 'GET' && method !== 'HEAD' && state.csrfToken) {
    headers.set('X-CSRF-Token', state.csrfToken);
  }
  const response = await fetch(path, {
    ...options,
    method,
    headers,
    credentials: 'same-origin',
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok || payload?.ok === false) {
    if (response.status === 401 && path !== '/api/session/login') {
      enterLogin();
    }
    const error = new Error(payload?.message || payload?.code || `HTTP ${response.status}`);
    error.code = payload?.code;
    error.status = response.status;
    throw error;
  }
  return payload;
}

function switchView(name) {
  state.currentView = name;
  $$('.nav-item').forEach((button) => {
    button.classList.toggle('active', button.dataset.view === name);
  });
  $$('.view').forEach((view) => {
    view.classList.toggle('active', view.id === `view-${name}`);
  });
  if (name === 'overview') loadOverview();
  if (name === 'features') loadFeatures();
  if (name === 'approvals') loadApprovals();
  if (name === 'tasks') loadTasks();
  if (name === 'reports') loadReports();
  if (name === 'admin') loadAdmin();
}

function enterLogin() {
  state.csrfToken = null;
  state.member = null;
  $('#app-view').hidden = true;
  $('#invite-view').hidden = true;
  $('#login-view').hidden = false;
}

function enterInvite(token) {
  state.csrfToken = null;
  state.member = null;
  state.inviteToken = token;
  $('#login-view').hidden = true;
  $('#app-view').hidden = true;
  $('#invite-view').hidden = false;
}

function enterApp(member, csrfToken, authMode = 'password') {
  state.member = member;
  state.csrfToken = csrfToken;
  state.authMode = authMode;
  $('#login-view').hidden = true;
  $('#invite-view').hidden = true;
  $('#app-view').hidden = false;
  $('#member-name').textContent = text(member.displayName);
  $('#member-role').textContent = member.role === 'owner' ? '系统维护员' : '成员';
  const localTest = authMode === 'local_test';
  $('#environment-label').textContent = localTest
    ? '本机测试模式 · 免登录 · 仅 127.0.0.1'
    : '统一任务入口';
  $('#logout-button').hidden = localTest;
  $('#create-invite-button').hidden = localTest;
  $('#admin-nav').hidden = member.role !== 'owner';
  loadTools();
  switchView('overview');
}

function metric(label, value, note) {
  return el('article', { className: 'metric-card' }, [
    el('span', { className: 'metric-label', text: label }),
    el('div', { className: 'metric-value', text: text(value, '0') }),
    el('div', { className: 'metric-note', text: note }),
  ]);
}

function renderOverview() {
  const data = state.overview ?? {};
  const counts = data.counts ?? {};
  $('#metric-grid').replaceChildren(
    metric('已授权店铺', counts.authorizedStores, '核心运行档案 ready'),
    metric('待审批', counts.awaitingApprovals, '任意活跃成员一人批准'),
    metric('执行中', counts.runningTasks, '现有 Worker 租约执行'),
    metric('最近日报', data.latestReport?.businessDate ?? '—', data.latestReport?.formats?.join(' / ') ?? '等待生成'),
  );
  const stores = data.stores ?? [];
  $('#store-summary').textContent = `${stores.length} 家店铺`;
  $('#store-body').replaceChildren(...stores.map((store) => el('tr', {}, [
    el('td', { text: text(store.region) }),
    el('td', { text: text(store.shopName) }),
    el('td', {}, el('code', { text: text(store.shopCode) })),
    el('td', { className: `state ${statusClass(store.credentialStatus)}`, text: text(store.credentialStatus) }),
    el('td', { className: `state ${statusClass(store.runtimeProfileStatus)}`, text: text(store.runtimeProfileStatus) }),
    el('td', { text: store.hasCollectedData ? '已采集' : '待采集' }),
  ])));
  const approvals = data.recentApprovals ?? [];
  $('#overview-approvals').replaceChildren(
    ...(approvals.length
      ? approvals.slice(0, 4).map((item) => el('div', { className: 'compact-item' }, [
        el('div', {}, [
          el('strong', { text: `${text(item.workflowCode)} / ${text(item.nodeCode)}` }),
          el('span', { text: `${text(item.shopCode)} · ${formatTime(item.createdAt)}` }),
        ]),
        el('span', { className: 'pill warn', text: '待审批' }),
      ]))
      : [el('p', { className: 'empty', text: '当前没有待审批项。' })]),
  );
  renderReportHighlight(data.latestReport);
}

function reportButtons(report) {
  const actions = [];
  if (report.docxUrl) actions.push(el('a', { className: 'button primary small', href: report.docxUrl, text: '打开 Word' }));
  if (report.pdfUrl) actions.push(el('a', { className: 'button ghost small', href: report.pdfUrl, text: '打开 PDF' }));
  return el('div', { className: 'file-actions' }, actions);
}

function renderReportHighlight(report) {
  const target = $('#overview-report');
  if (!report) {
    target.replaceChildren(el('p', { className: 'empty', text: '暂无日报文件。' }));
    return;
  }
  target.replaceChildren(
    el('div', { className: 'report-date', text: report.businessDate }),
    reportButtons(report),
  );
}

async function loadOverview() {
  try {
    const payload = await api('/api/overview');
    state.overview = payload.overview;
    state.reports = payload.overview.recentReports ?? [];
    state.approvals = payload.overview.recentApprovals ?? [];
    renderOverview();
    const count = state.overview.counts?.awaitingApprovals ?? 0;
    const badge = $('#approval-badge');
    badge.textContent = String(count);
    badge.hidden = count === 0;
  } catch (error) {
    showToast(`总览加载失败：${error.message}`, 'error');
  }
}

function renderApprovals() {
  const body = $('#approval-body');
  body.replaceChildren(...state.approvals.map((item) => {
    const approve = el('button', {
      className: 'button primary small',
      type: 'button',
      text: item.domain === 'ads' ? '审批并投放' : '同意并排队',
      'data-approval-action': 'approve',
      'data-approval-domain': item.domain ?? 'workflow',
      'data-request-id': item.requestId,
    });
    const revise = el('button', {
      className: 'button ghost small',
      type: 'button',
      text: item.domain === 'ads' ? '调整后投放' : '要求修改',
      'data-approval-action': 'revise',
      'data-approval-domain': item.domain ?? 'workflow',
      'data-request-id': item.requestId,
    });
    const reject = el('button', {
      className: 'button danger small',
      type: 'button',
      text: '拒绝',
      'data-approval-action': 'reject',
      'data-approval-domain': item.domain ?? 'workflow',
      'data-request-id': item.requestId,
    });
    return el('tr', {}, [
      el('td', { text: item.domain === 'ads' ? '广告计划' : '工作流' }),
      el('td', { text: text(item.actionLabel ?? item.workflowCode) }),
      el('td', { text: `${text(item.nodeCode)} · ${text(item.shopCode)}` }),
      el('td', { className: item.riskKind === 'irreversible' ? 'state failed' : '', text: text(item.riskKind) }),
      el('td', { text: text(item.requestedByName) }),
      el('td', { text: formatTime(item.createdAt) }),
      el('td', {}, el('div', { className: 'file-actions' }, [approve, revise, reject])),
    ]);
  }));
  $('#approval-empty').hidden = state.approvals.length > 0;
}

async function loadApprovals() {
  try {
    const payload = await api('/api/approvals');
    state.approvals = payload.approvals ?? [];
    renderApprovals();
  } catch (error) {
    showToast(`审批加载失败：${error.message}`, 'error');
  }
}

function renderTasks() {
  const body = $('#task-body');
  body.replaceChildren(...state.tasks.map((item) => {
    const resultCell = item.errorCode === 'WORKFLOW_CHANGES_REQUESTED'
      ? el('button', {
        className: 'button primary small',
        type: 'button',
        text: '按意见修订',
        'data-revise-request': item.requestId,
      })
      : el('span', { text: text(item.errorCode ?? item.state, '—') });
    return el('tr', {}, [
      el('td', { text: item.domain === 'ads' ? '广告' : text(item.workflowCode) }),
      el('td', { text: text(item.actionLabel ?? item.nodeCode) }),
      el('td', { text: text(item.shopCode) }),
      el('td', { className: `state ${statusClass(item.state)}`, text: text(item.state) }),
      el('td', { text: text(item.requestedByName) }),
      el('td', { text: formatTime(item.updatedAt) }),
      el('td', {}, resultCell),
    ]);
  }));
  $('#task-empty').hidden = state.tasks.length > 0;
}

async function loadTasks() {
  try {
    const payload = await api('/api/tasks');
    state.tasks = payload.tasks ?? [];
    renderTasks();
  } catch (error) {
    showToast(`任务加载失败：${error.message}`, 'error');
  }
}

function renderReports() {
  const target = $('#report-list');
  if (!state.reports.length) {
    target.replaceChildren(el('article', { className: 'panel' }, el('p', { className: 'empty', text: '暂无日报文件。' })));
    return;
  }
  target.replaceChildren(...state.reports.map((report) => el('article', { className: 'report-card' }, [
    el('h3', { text: `经营日报 ${report.businessDate}` }),
    el('p', { text: `Word ${formatBytes(report.docxBytes)} · PDF ${formatBytes(report.pdfBytes)}` }),
    reportButtons(report),
  ])));
}

async function loadReports() {
  try {
    const payload = await api('/api/reports');
    state.reports = payload.reports ?? [];
    renderReports();
  } catch (error) {
    showToast(`日报加载失败：${error.message}`, 'error');
  }
}

function renderToolFields(tool) {
  const target = $('#tool-fields');
  target.replaceChildren(...(tool?.fields ?? []).map((field) => {
    const input = el('input', {
      id: `tool-field-${field.name}`,
      name: field.name,
      type: field.type ?? 'text',
      required: field.required === true,
      value: field.defaultValue ?? '',
    });
    if (Number.isFinite(field.minimum)) input.min = String(field.minimum);
    if (Number.isFinite(field.maximum)) input.max = String(field.maximum);
    return el('label', {}, [
      el('span', { text: field.label }),
      input,
    ]);
  }));
}

function renderToolGuide(tool) {
  const target = $('#tool-guide');
  if (!tool) {
    target.replaceChildren(el('p', { text: '暂无可用工具。' }));
    return;
  }
  const children = [
    el('h4', { text: tool.name }),
    el('p', { text: tool.description }),
  ];
  if (tool.code === 'tap_link_export') {
    children.push(
      el('ul', {}, [
        el('li', {}, ['必需：', el('code', { text: 'Shop Code' }), ' 或 ', el('code', { text: 'shop_code' })]),
        el('li', {}, ['必需：', el('code', { text: 'Product ID' }), ' 或 ', el('code', { text: 'product_id' })]),
        el('li', {}, ['可选：', el('code', { text: 'Campaign ID' }), ' 或 ', el('code', { text: 'campaign_id' })]),
      ]),
      el('p', { text: '规则继续由原 TAP 工作流生成精确计划，工作台只负责上传、校验、归属和排队。' }),
    );
  } else if (tool.code === 'auto_listing') {
    children.push(
      el('p', { text: '规则包使用 ZIP，包含原上架 Excel 与文案清单 JSON。当前第一阶段只做安全校验。' }),
      el('p', { text: '原规则、图片处理和上架字段不会被工作台改写；规则执行链接入前会明确阻断。' }),
    );
  } else {
    children.push(el('p', { text: `支持文件：${(tool.accepts ?? []).join('、') || '—'}` }));
  }
  target.replaceChildren(...children);
}

const ADS_PLAN_FEATURE_CODES = new Set([
  'ads.new_campaign',
  'ads.adjust_campaign',
  'ads.stop_campaign',
]);

function renderAdsOverview() {
  const ads = state.adsOverview ?? {};
  const counts = ads.counts ?? {};
  const ai = ads.latestAiAnalysis ?? null;
  const aiDecision = ai?.status === 'failed'
    ? `失败 ${ai.errorCode ?? ''}`.trim()
    : text(ai?.decision, '暂无');
  const aiNote = ai?.summary
    ? ai.summary.slice(0, 70)
    : '启用自动监控后由模型分析';
  $('#ads-overview-grid').replaceChildren(
    metric('广告计划', counts.totalPlans ?? 0, '精确计划与审批分离'),
    metric('待审批草稿', counts.draftPlans ?? 0, '进入统一审批页'),
    metric('已批准', counts.approvedPlans ?? 0, '不等于已执行'),
    metric('已核验', counts.verifiedPlans ?? 0, ads.latestMonitor?.businessDate ? `最近监控 ${ads.latestMonitor.businessDate}` : '等待监控数据'),
    metric('AI 最近决策', aiDecision, aiNote),
  );
}

function featureTag(label, tone = '') {
  return el('span', { className: `feature-tag ${tone}`, text: label });
}

function featureAccessLabel(feature) {
  if (feature.status === 'planned') return '开发中';
  if (feature.status === 'validation_only') return '仅校验';
  if (feature.irreversible || feature.riskLevel === 'irreversible') return '不可逆受控写';
  if (feature.requiresApproval) return '审批后受控执行';
  if (feature.access === 'write') return '流程内写入';
  if (feature.access === 'local') return '本地内部处理';
  return '只读';
}

function renderFeatureFilters() {
  const stats = state.featureStats?.byDomain ?? {};
  const entries = [['all', { label: '全部', total: state.features.length }], ...Object.entries(stats)];
  $('#feature-filters').replaceChildren(...entries.filter(([, value]) => value.total > 0).map(([key, value]) => el('button', {
    className: `filter-button${state.featureFilter === key ? ' active' : ''}`,
    type: 'button',
    text: `${value.label} ${value.total}`,
    'data-feature-filter': key,
  })));
}

function openFeature(feature) {
  if (feature.code === 'ai.operations.assistant') {
    void runAiAssistant();
    return;
  }
  if (feature.entryMode === 'upload' && feature.uploadEnabled) {
    switchView('upload');
    if (state.tools.some((tool) => tool.code === feature.code)) {
      setUploadGuide(feature.code);
    }
    return;
  }
  if (feature.entryMode === 'report') {
    switchView('reports');
    return;
  }
  if (feature.entryMode === 'approval') {
    switchView('approvals');
    return;
  }
  if (ADS_PLAN_FEATURE_CODES.has(feature.code)) {
    openPlanBuilder(feature);
  }
}

function featureAction(feature) {
  if (feature.status === 'planned') return null;
  if (feature.code === 'ai.operations.assistant') return 'AI 分析';
  if (feature.entryMode === 'upload' && feature.uploadEnabled) return '去上传';
  if (feature.entryMode === 'report') return '查看日报';
  if (feature.entryMode === 'approval') return '查看审批';
  if (ADS_PLAN_FEATURE_CODES.has(feature.code)) return '创建计划';
  return null;
}

async function runAiAssistant() {
  const instruction = window.prompt('请输入需要 AI 分析或规划的运营问题（最多 2000 字）');
  if (!instruction || !instruction.trim()) return;
  showToast('AI 正在分析，请稍候…');
  try {
    const payload = await api('/api/ai/instructions', {
      method: 'POST',
      body: { instruction: instruction.trim() },
    });
    const analysis = payload.analysis;
    const lines = [
      analysis.summary,
      ...(analysis.keyFindings?.length ? ['', '发现：', ...analysis.keyFindings.map((item) => `- ${item}`)] : []),
      ...(analysis.recommendedActions?.length ? ['', '建议动作（均需审批）：', ...analysis.recommendedActions.map((item) => `- ${item.actionType}: ${item.rationale}`)] : []),
      ...(analysis.risks?.length ? ['', '风险：', ...analysis.risks.map((item) => `- ${item}`)] : []),
    ];
    window.alert(lines.join('\n'));
    showToast('AI 分析已完成，建议动作仍需审批。');
  } catch (error) {
    showToast(`AI 分析失败：${error.message}`, 'error');
  }
}

function renderFeatures() {
  const features = state.features.filter((feature) =>
    state.featureFilter === 'all' || feature.domain === state.featureFilter);
  const summary = state.featureStats?.total
    ? `共 ${state.featureStats.total} 项 · 可用 ${state.featureStats.byStatus?.enabled?.total ?? state.featureStats.byStatus?.enabled ?? 0}`
    : `${state.features.length} 项`;
  $('#feature-summary').textContent = summary;
  renderFeatureFilters();
  const grid = $('#feature-grid');
  if (!features.length) {
    grid.replaceChildren(el('p', { className: 'empty', text: '该目录下暂无功能。' }));
    return;
  }
  grid.replaceChildren(...features.map((feature) => {
    const actionLabel = featureAction(feature);
    const statusTone = feature.status === 'enabled' ? 'good' : 'warn';
    const riskTone = feature.irreversible || feature.riskLevel === 'irreversible'
      ? 'danger'
      : feature.requiresApproval
        ? 'warn'
        : '';
    const paramNames = (feature.parameters ?? []).map((parameter) => parameter.label);
    return el('article', {
      className: `feature-card${feature.status === 'planned' ? ' disabled' : ''}`,
    }, [
      el('div', { className: 'feature-card-top' }, [
        el('h4', { text: feature.name }),
        el('span', { className: `pill ${statusTone}`, text: feature.status === 'enabled' ? '可用' : feature.status === 'validation_only' ? '校验中' : '规划中' }),
      ]),
      el('div', { className: 'feature-meta' }, [
        featureTag(feature.category),
        featureTag(featureAccessLabel(feature), riskTone),
        ...(feature.source === 'workflow_catalog' ? [featureTag('规则节点')] : []),
        ...(feature.source === 'tool_registry' ? [featureTag('工具工厂')] : []),
      ]),
      el('p', { text: feature.description }),
      paramNames.length
        ? el('div', { className: 'feature-params', text: `参数：${paramNames.slice(0, 5).join('、')}${paramNames.length > 5 ? '…' : ''}` })
        : null,
      actionLabel
        ? el('div', { className: 'feature-actions' }, el('button', {
          className: 'button primary small',
          type: 'button',
          text: actionLabel,
          'data-feature-code': feature.code,
        }))
        : null,
    ]);
  }));
}

function renderPlanBuilderFields(feature) {
  $('#plan-builder-title').textContent = feature.name;
  $('#plan-builder-fields').replaceChildren(...(feature.parameters ?? []).map((parameter) => {
    if (parameter.type === 'select') {
      const select = el('select', {
        id: `plan-field-${parameter.name}`,
        name: parameter.name,
        required: parameter.required === true,
      });
      select.replaceChildren(...(parameter.options ?? []).map(([value, label]) =>
        el('option', { value, text: label })));
      return el('label', {}, [
        el('span', { text: `${parameter.label}${parameter.required ? ' *' : ''}` }),
        select,
      ]);
    }
    const inputType = ['number', 'integer'].includes(parameter.type)
      ? 'number'
      : parameter.type === 'date'
        ? 'date'
        : 'text';
    const input = el('input', {
      id: `plan-field-${parameter.name}`,
      name: parameter.name,
      type: inputType,
      required: parameter.required === true,
      value: parameter.defaultValue ?? '',
    });
    if (inputType === 'number') {
      input.step = parameter.type === 'integer' ? '1' : 'any';
      if (Number.isFinite(parameter.minimum)) input.min = String(parameter.minimum);
      if (Number.isFinite(parameter.maximum)) input.max = String(parameter.maximum);
    }
    return el('label', {}, [
      el('span', { text: `${parameter.label}${parameter.required ? ' *' : ''}` }),
      input,
    ]);
  }));
}

function openPlanBuilder(feature) {
  state.planFeature = feature;
  const panel = $('#plan-builder-panel');
  panel.hidden = false;
  $('#plan-builder-result').hidden = true;
  renderPlanBuilderFields(feature);
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closePlanBuilder() {
  state.planFeature = null;
  $('#plan-builder-panel').hidden = true;
  $('#plan-builder-result').hidden = true;
}

async function submitPlanBuilder(event) {
  event.preventDefault();
  const feature = state.planFeature;
  if (!feature) return;
  const values = {};
  for (const parameter of feature.parameters ?? []) {
    const input = $(`#plan-field-${parameter.name}`);
    const raw = input?.value?.trim() ?? '';
    if (!raw) continue;
    values[parameter.name] = ['number', 'integer'].includes(parameter.type)
      ? Number(raw)
      : raw;
  }
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const payload = await api('/api/ads/plans', {
      method: 'POST',
      body: {
        featureCode: feature.code,
        values,
      },
    });
    const target = $('#plan-builder-result');
    target.hidden = false;
    target.className = 'result-box success';
    target.replaceChildren(
      el('h4', { text: '精确计划已生成，等待审批' }),
      el('p', { text: `计划 ID：${payload.result.planId}` }),
      el('p', { text: `操作：${payload.result.actionLabel}；现金上限 ${payload.result.currency} ${(payload.result.cashCapMinor / 100).toFixed(2)}` }),
      el('p', { text: '计划已进入统一待审批。批准后仍不会自动执行，广告外部写入为 0。' }),
    );
    showToast('广告计划已生成并进入待审批。');
    await loadFeatures();
    await loadOverview();
  } catch (error) {
    const target = $('#plan-builder-result');
    target.hidden = false;
    target.className = 'result-box error';
    target.replaceChildren(
      el('h4', { text: '计划未生成' }),
      el('p', { text: error.message }),
    );
    showToast(`计划生成失败：${error.message}`, 'error');
  } finally {
    submit.disabled = false;
  }
}

async function loadFeatures() {
  try {
    const [featurePayload, adsPayload] = await Promise.all([
      api('/api/features'),
      api('/api/ads/overview'),
    ]);
    state.features = featurePayload.features ?? [];
    state.featureStats = featurePayload.stats ?? null;
    state.adsOverview = adsPayload.overview ?? null;
    renderAdsOverview();
    renderFeatures();
  } catch (error) {
    showToast(`功能目录加载失败：${error.message}`, 'error');
  }
}

function setUploadGuide(workflowCode = null) {
  const tool = state.tools.find((item) => item.code === workflowCode)
    ?? state.tools[0]
    ?? null;
  state.selectedTool = tool;
  if (!tool) return;
  $('#workflow-code').value = tool.code;
  const statusLabel = tool.status === 'enabled'
    ? ''
    : tool.status === 'validation_only'
      ? '（校验接入中）'
      : '（开发中）';
  const currentOption = [...$('#workflow-code').options]
    .find((option) => option.value === tool.code);
  if (currentOption) currentOption.textContent = `${tool.name}${statusLabel}`;
  renderToolFields(tool);
  renderToolGuide(tool);
  $('#file-label').textContent = `${tool.name}（${(tool.accepts ?? []).join(' / ')}）`;
  $('#upload-file').accept = (tool.accepts ?? []).join(',');
  $('#upload-file').value = '';
}

async function loadTools() {
  try {
    const payload = await api('/api/tools');
    state.tools = payload.tools ?? [];
    const select = $('#workflow-code');
    select.replaceChildren(...state.tools.map((tool) => el('option', {
      value: tool.code,
      text: tool.name,
    })));
    setUploadGuide(state.tools[0]?.code ?? null);
  } catch (error) {
    showToast(`工具目录加载失败：${error.message}`, 'error');
  }
}

function renderUploadResult(result, failed = false) {
  const target = $('#upload-result');
  target.hidden = false;
  target.className = `result-box ${failed ? 'error' : 'success'}`;
  const heading = failed ? '上传未接受' : '上传已解析';
  const counts = result?.summary?.counts ?? {};
  const children = [
    el('h4', { text: heading }),
    el('p', {
      text: `批次 ${text(result?.batchId)} · 状态 ${text(result?.status)}${result?.errorCode ? ` · ${result.errorCode}` : ''}`,
    }),
  ];
  if (result?.message) children.push(el('p', { text: result.message }));
  if (counts.total !== undefined) {
    children.push(el('p', {
      text: `共 ${counts.total} 行：可执行 ${counts.accepted ?? 0}，已排队 ${counts.queued ?? 0}，待审批 ${counts.awaitingApproval ?? 0}，阻断 ${counts.blocked ?? 0}，失败 ${counts.failed ?? 0}`,
    }));
  }
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  if (rows.length) {
    children.push(el('div', { className: 'table-wrap' }, el('table', {}, [
      el('thead', {}, el('tr', {}, [
        el('th', { text: '行' }),
        el('th', { text: 'Shop Code' }),
        el('th', { text: 'Product ID' }),
        el('th', { text: '状态' }),
        el('th', { text: '错误码' }),
        el('th', { text: 'Request ID' }),
      ])),
      el('tbody', {}, rows.map((row) => el('tr', {}, [
        el('td', { text: text(row.rowNumber) }),
        el('td', {}, el('code', { text: text(row.shopCode) })),
        el('td', {}, el('code', { text: text(row.productId) })),
        el('td', { className: `state ${statusClass(row.status)}`, text: text(row.status) }),
        el('td', { text: text(row.errorCode) }),
        el('td', {}, el('code', { text: text(row.requestId) })),
      ]))),
    ])));
  }
  target.replaceChildren(
    ...children,
  );
}

async function submitUpload(event) {
  event.preventDefault();
  const button = $('#upload-submit');
  const file = $('#upload-file').files[0];
  if (!file) {
    showToast('请选择上传文件。', 'error');
    return;
  }
  const form = new FormData();
  const tool = state.selectedTool;
  const workflowCode = tool?.code ?? $('#workflow-code').value;
  form.append('workflowCode', workflowCode);
  form.append('execute', $('#execute-now').checked ? 'true' : 'false');
  if (state.revisionOfRequestId) {
    form.append('predecessorRequestId', state.revisionOfRequestId);
  }
  for (const field of tool?.fields ?? []) {
    const input = $(`#tool-field-${field.name}`);
    if (input && String(input.value).trim() !== '') {
      form.append(field.name, String(input.value).trim());
    }
  }
  form.append('file', file, file.name);
  button.disabled = true;
  button.textContent = '解析中…';
  try {
    const payload = await api('/api/uploads', { method: 'POST', body: form });
    const blocked = payload.result?.ok === false;
    renderUploadResult(payload.result, blocked);
    if (!blocked && state.revisionOfRequestId) {
      state.revisionOfRequestId = null;
      $('#revision-banner').hidden = true;
    }
    showToast(
      blocked ? '上传已记录，但存在阻断项。' : '表格已解析并记录上传批次。',
      blocked ? 'error' : 'info',
    );
    loadOverview();
  } catch (error) {
    renderUploadResult({ code: error.code ?? 'UPLOAD_FAILED', message: error.message }, true);
    showToast(`上传失败：${error.message}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = '上传并解析';
  }
}

function startRevision(requestId) {
  state.revisionOfRequestId = requestId;
  $('#revision-text').textContent = `正在修订被退回的任务：${requestId}。新提交会关联原审批意见并重新进入审批。`;
  $('#revision-banner').hidden = false;
  switchView('upload');
  showToast('已进入修订模式，请上传修改后的表格。');
}

function clearRevision() {
  state.revisionOfRequestId = null;
  $('#revision-banner').hidden = true;
}

async function refreshAfterApproval() {
  await loadApprovals();
  await loadOverview();
  if (state.currentView === 'features') await loadFeatures();
}

async function approveWorkflowRequest(requestId, button) {
  if (!window.confirm(`确认批准工作流任务 ${requestId} 并进入执行队列？`)) return;
  button.disabled = true;
  try {
    await api(`/api/approvals/${encodeURIComponent(requestId)}/approve`, {
      method: 'POST',
      body: {},
    });
    showToast('已同意，任务进入执行队列。');
    await refreshAfterApproval();
  } catch (error) {
    showToast(`审批失败：${error.message}`, 'error');
    button.disabled = false;
  }
}

function optionalObjectJson(promptText) {
  const raw = window.prompt(promptText, '{}');
  if (raw === null) return null;
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('必须是 JSON 对象');
    }
    return parsed;
  } catch (error) {
    showToast(`结构化要求无效：${error.message}`, 'error');
    return null;
  }
}

async function requestWorkflowChanges(requestId, button) {
  const comment = window.prompt('请填写修改要求（必填）');
  if (!comment || !comment.trim()) return;
  const requestedChanges = optionalObjectJson(
    '可选：结构化修改要求 JSON，例如 {"rate": 1200}。留空则只保存文字要求。',
  );
  if (requestedChanges === null) return;
  button.disabled = true;
  try {
    await api(`/api/approvals/${encodeURIComponent(requestId)}/request-changes`, {
      method: 'POST',
      body: { comment: comment.trim(), requestedChanges },
    });
    showToast('已退回修改，原计划已阻断，修改要求已记录。');
    await refreshAfterApproval();
  } catch (error) {
    showToast(`退回修改失败：${error.message}`, 'error');
    button.disabled = false;
  }
}

async function rejectWorkflowRequest(requestId, button) {
  const comment = window.prompt('请填写拒绝原因（必填）');
  if (!comment || !comment.trim()) return;
  button.disabled = true;
  try {
    await api(`/api/approvals/${encodeURIComponent(requestId)}/reject`, {
      method: 'POST',
      body: { comment: comment.trim(), requestedChanges: {} },
    });
    showToast('已拒绝，原任务终止。');
    await refreshAfterApproval();
  } catch (error) {
    showToast(`拒绝失败：${error.message}`, 'error');
    button.disabled = false;
  }
}

function parseOptionalNumberPrompt(label) {
  const raw = window.prompt(`${label}（留空不改）`, '');
  if (raw === null) return { cancelled: true };
  if (!raw.trim()) return { value: undefined };
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    showToast(`${label} 必须是数字。`, 'error');
    return { cancelled: true };
  }
  return { value };
}

function collectAdsAutomationInstructions() {
  const note = window.prompt('审批备注 / 后续操作细节（可留空）', '');
  if (note === null) return null;
  const monitorEnabled = window.confirm('投放后启用自动监控和日报？取消则只投放不自动监控。');
  const hourRaw = window.prompt('每日监控小时（新加坡时间 0-23，默认 7）', '7');
  if (hourRaw === null) return null;
  const monitorHourSgt = hourRaw.trim() === '' ? 7 : Number(hourRaw);
  if (!Number.isInteger(monitorHourSgt) || monitorHourSgt < 0 || monitorHourSgt > 23) {
    showToast('监控小时必须是 0-23 的整数。', 'error');
    return null;
  }
  const daysRaw = window.prompt('复盘周期天数（1-90，默认 7）', '7');
  if (daysRaw === null) return null;
  const reviewDays = daysRaw.trim() === '' ? 7 : Number(daysRaw);
  if (!Number.isInteger(reviewDays) || reviewDays < 1 || reviewDays > 90) {
    showToast('复盘天数必须是 1-90 的整数。', 'error');
    return null;
  }
  const stopOnCashCap = window.confirm('达到现金上限或风控阈值时，自动生成止损建议计划？');
  const stopOnZeroDelivery = window.confirm('投放后持续无交付时，自动生成止损建议计划？');
  return {
    approvalNote: note.trim(),
    instructions: {
      monitorEnabled,
      monitorHourSgt,
      reviewDays,
      stopOnCashCap,
      stopOnZeroDelivery,
      notes: note.trim(),
    },
  };
}

async function deployAdsPlan(planId, changes, automation, button) {
  button.disabled = true;
  try {
    const payload = await api(
      `/api/ads/plans/${encodeURIComponent(planId)}/approve-and-deploy`,
      {
        method: 'POST',
        body: {
          changes,
          approvalNote: automation.approvalNote,
          instructions: automation.instructions,
          expiresInHours: 24,
        },
      },
    );
    const result = payload.result;
    const executionState = result.execution?.state ?? 'unknown';
    const monitorState = result.monitor?.state ?? 'unknown';
    if (executionState === 'verified' && monitorState === 'succeeded') {
      showToast('审批通过并已投放，自动监控已启动。');
    } else if (executionState === 'verified') {
      showToast(`已投放并核验；自动监控状态：${monitorState}。`, monitorState === 'failed' ? 'error' : 'info');
    } else if (executionState === 'unknown') {
      showToast('广告执行结果未知，系统不会自动重试，请等待官方回读确认。', 'error');
    } else {
      showToast(`审批已记录，执行状态：${executionState}${result.execution?.failureCode ? ` (${result.execution.failureCode})` : ''}`, 'error');
    }
    await refreshAfterApproval();
  } catch (error) {
    showToast(`审批投放失败：${error.message}`, 'error');
    button.disabled = false;
  }
}

async function approveAdsPlan(planId, button) {
  if (!window.confirm(`确认审批并立即投放广告计划 ${planId}？该操作会按精确计划执行一次外部广告写入，结果未知时不会重试。`)) return;
  const automation = collectAdsAutomationInstructions();
  if (!automation) return;
  await deployAdsPlan(planId, {}, automation, button);
}

async function reviseAdsPlan(planId, button) {
  const comment = window.prompt('请填写审批修改要求（必填）');
  if (!comment || !comment.trim()) return;
  const budget = parseOptionalNumberPrompt('新日预算 USD');
  if (budget.cancelled) return;
  const roas = parseOptionalNumberPrompt('新目标 ROAS');
  if (roas.cancelled) return;
  const cashCap = parseOptionalNumberPrompt('新现金上限 USD分（整数）');
  if (cashCap.cancelled) return;
  const plannedDays = parseOptionalNumberPrompt('新计划天数（整数）');
  if (plannedDays.cancelled) return;
  const changes = {};
  const parameters = {};
  if (budget.value !== undefined) parameters.budget = budget.value;
  if (roas.value !== undefined) parameters.roas_bid = roas.value;
  if (Object.keys(parameters).length) changes.parameters = parameters;
  if (cashCap.value !== undefined) changes.cash_cap_minor = Math.trunc(cashCap.value);
  if (plannedDays.value !== undefined) changes.planned_days = Math.trunc(plannedDays.value);
  if (!Object.keys(changes).length) {
    showToast('至少填写一个预算、ROAS、现金上限或计划天数调整。', 'error');
    return;
  }
  if (!window.confirm('确认按调整后的新精确计划立即审批并投放？原计划会自动阻断并保留审计。')) return;
  const automation = collectAdsAutomationInstructions();
  if (!automation) return;
  await deployAdsPlan(
    planId,
    changes,
    { ...automation, approvalNote: `${comment.trim()}${automation.approvalNote ? `；${automation.approvalNote}` : ''}` },
    button,
  );
}

async function rejectAdsPlan(planId, button) {
  const comment = window.prompt('请填写拒绝广告计划的原因（必填）');
  if (!comment || !comment.trim()) return;
  button.disabled = true;
  try {
    await api(`/api/ads/plans/${encodeURIComponent(planId)}/reject`, {
      method: 'POST',
      body: { comment: comment.trim() },
    });
    showToast('广告计划已拒绝，未执行任何外部写入。');
    await refreshAfterApproval();
  } catch (error) {
    showToast(`广告计划拒绝失败：${error.message}`, 'error');
    button.disabled = false;
  }
}

function handleApprovalAction(action, domain, requestId, button) {
  if (domain === 'ads') {
    if (action === 'approve') return approveAdsPlan(requestId, button);
    if (action === 'revise') return reviseAdsPlan(requestId, button);
    if (action === 'reject') return rejectAdsPlan(requestId, button);
    return undefined;
  }
  if (action === 'approve') return approveWorkflowRequest(requestId, button);
  if (action === 'revise') return requestWorkflowChanges(requestId, button);
  if (action === 'reject') return rejectWorkflowRequest(requestId, button);
  return undefined;
}

function detailRows(target, entries) {
  target.replaceChildren(...entries.flatMap(([label, value]) => [
    el('dt', { text: label }),
    el('dd', { text: text(value) }),
  ]));
}

function maintenanceCard(label, value) {
  return el('div', { className: 'maintenance-card' }, [
    el('strong', { text: label }),
    el('span', { text: text(value) }),
  ]);
}

async function loadAdmin() {
  if (state.member?.role !== 'owner') return;
  try {
    const [adminPayload, memberPayload] = await Promise.all([
      api('/api/admin/maintenance'),
      api('/api/admin/members'),
    ]);
    const snapshot = adminPayload.snapshot ?? {};
    const git = snapshot.git ?? {};
    const latestCommit = git.commits?.[0] ?? {};
    const latestCollection = snapshot.collections?.[0] ?? null;
    const latestMaintenance = snapshot.maintenance?.[0] ?? null;
    const latestParquet = snapshot.parquet?.[0] ?? null;
    const statusPill = $('#release-health');
    const needsAttention =
      snapshot.controlPlane?.available === false
      || snapshot.backup?.ok === false;
    statusPill.textContent = needsAttention ? '需关注' : '运行正常';
    statusPill.className = `pill ${needsAttention ? 'error' : 'success'}`;
    detailRows($('#release-details'), [
      ['Git 提交', git.head],
      ['分支', git.branch],
      ['提交时间', formatTime(latestCommit.authoredAt)],
      ['提交说明', latestCommit.subject],
      ['数据库迁移', snapshot.migrations?.count],
      ['升级执行', snapshot.actions?.updateTrigger],
    ]);
    const cards = [
      ['控制面', snapshot.controlPlane?.available === false ? '不可用' : '已读取'],
      ['最近采集', latestCollection ? `${latestCollection.command} · ${latestCollection.status}` : '—'],
      ['最近维护', latestMaintenance ? `${latestMaintenance.status} · ${formatTime(latestMaintenance.completedAt)}` : '—'],
      ['备份', snapshot.backup?.status],
      ['最新 Parquet', latestParquet ? `${latestParquet.exportId} · ${latestParquet.tableCount} 表` : '—'],
      ['日报文件', snapshot.reports?.[0]?.businessDate ?? '—'],
      ['采集失败标记', latestCollection?.hasError ? '有异常' : '无'],
      ['维护失败标记', latestMaintenance?.hasError ? '有异常' : '无'],
    ];
    $('#maintenance-grid').replaceChildren(...cards.map(([label, value]) => maintenanceCard(label, value)));
    const members = memberPayload.members ?? [];
    $('#member-body').replaceChildren(...members.map((member) => el('tr', {}, [
      el('td', { text: text(member.displayName) }),
      el('td', {}, el('code', { text: text(member.loginName) })),
      el('td', { text: member.role === 'owner' ? '系统维护员' : '成员' }),
      el('td', { className: `state ${member.active ? 'authorized' : 'failed'}`, text: member.active ? '启用' : '停用' }),
      el('td', { text: member.lockedUntil ? `锁定至 ${formatTime(member.lockedUntil)}` : '正常' }),
    ])));
  } catch (error) {
    showToast(`维护状态加载失败：${error.message}`, 'error');
  }
}

async function createInvite() {
  const loginName = window.prompt('新成员登录名（字母、数字、点、横线）');
  if (!loginName) return;
  const displayName = window.prompt('新成员显示姓名');
  if (!displayName) return;
  try {
    const payload = await api('/api/admin/invites', {
      method: 'POST',
      body: { loginName, displayName, role: 'member' },
    });
    const box = $('#invite-result');
    box.hidden = false;
    box.replaceChildren(
      el('strong', { text: '一次性邀请已生成' }),
      el('div', { text: `邀请地址：${payload.inviteUrl}` }),
      el('div', { text: `有效期至：${formatTime(payload.expiresAt)}` }),
      el('div', { text: '该链接只显示一次，成员打开后自行设置密码。' }),
    );
    await loadAdmin();
  } catch (error) {
    showToast(`邀请生成失败：${error.message}`, 'error');
  }
}

async function onLogin(event) {
  event.preventDefault();
  const errorNode = $('#login-error');
  errorNode.hidden = true;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const payload = await api('/api/session/login', {
      method: 'POST',
      body: {
        loginName: $('#login-name').value.trim(),
        password: $('#login-password').value,
      },
    });
    $('#login-password').value = '';
    enterApp(payload.member, payload.csrfToken);
  } catch (error) {
    errorNode.textContent = error.message;
    errorNode.hidden = false;
  } finally {
    button.disabled = false;
  }
}

async function logout() {
  try { await api('/api/session/logout', { method: 'POST', body: {} }); } catch {}
  enterLogin();
}

async function onInviteAccept(event) {
  event.preventDefault();
  const errorNode = $('#invite-error');
  errorNode.hidden = true;
  const password = $('#invite-password').value;
  const confirmation = $('#invite-password-confirm').value;
  if (password !== confirmation) {
    errorNode.textContent = '两次输入的密码不一致。';
    errorNode.hidden = false;
    return;
  }
  if (!state.inviteToken) {
    errorNode.textContent = '邀请链接无效。';
    errorNode.hidden = false;
    return;
  }
  const button = $('#invite-submit');
  button.disabled = true;
  try {
    await api(`/api/invites/${encodeURIComponent(state.inviteToken)}/accept`, {
      method: 'POST',
      body: { password },
    });
    history.replaceState(null, '', '/');
    $('#invite-password').value = '';
    $('#invite-password-confirm').value = '';
    state.inviteToken = null;
    enterLogin();
    showToast('账号已激活，请使用新密码登录。');
  } catch (error) {
    errorNode.textContent = error.message;
    errorNode.hidden = false;
  } finally {
    button.disabled = false;
  }
}

async function boot() {
  $('#login-form').addEventListener('submit', onLogin);
  $('#invite-form').addEventListener('submit', onInviteAccept);
  $('#logout-button').addEventListener('click', logout);
  $('#refresh-button').addEventListener('click', loadOverview);
  $('#upload-form').addEventListener('submit', submitUpload);
  $('#plan-builder-form').addEventListener('submit', submitPlanBuilder);
  $('#plan-builder-close').addEventListener('click', closePlanBuilder);
  $('#workflow-code').addEventListener('change', (event) => setUploadGuide(event.target.value));
  $('#create-invite-button').addEventListener('click', createInvite);
  $$('.nav-item').forEach((button) => button.addEventListener('click', () => switchView(button.dataset.view)));
  $$('[data-jump]').forEach((button) => button.addEventListener('click', () => switchView(button.dataset.jump)));
  $$('[data-refresh]').forEach((button) => button.addEventListener('click', () => switchView(button.dataset.refresh)));
  $('#feature-filters').addEventListener('click', (event) => {
    const button = event.target.closest('[data-feature-filter]');
    if (!button) return;
    state.featureFilter = button.dataset.featureFilter;
    renderFeatures();
  });
  $('#feature-grid').addEventListener('click', (event) => {
    const button = event.target.closest('[data-feature-code]');
    if (!button) return;
    const feature = state.features.find((item) => item.code === button.dataset.featureCode);
    if (feature) openFeature(feature);
  });
  $('#task-body').addEventListener('click', (event) => {
    const button = event.target.closest('[data-revise-request]');
    if (button) startRevision(button.dataset.reviseRequest);
  });
  $('#clear-revision').addEventListener('click', clearRevision);
  $('#approval-body').addEventListener('click', (event) => {
    const button = event.target.closest('[data-approval-action]');
    if (!button) return;
    handleApprovalAction(
      button.dataset.approvalAction,
      button.dataset.approvalDomain,
      button.dataset.requestId,
      button,
    );
  });
  const inviteToken = new URLSearchParams(window.location.search).get('token');
  if (window.location.pathname === '/invite' && inviteToken) {
    enterInvite(inviteToken);
    return;
  }
  try {
    const session = await api('/api/session');
    if (session.authenticated) {
      enterApp(session.member, session.csrfToken, session.mode ?? 'password');
    }
    else enterLogin();
  } catch {
    enterLogin();
  }
}

document.addEventListener('DOMContentLoaded', boot);
