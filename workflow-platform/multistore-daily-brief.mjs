function formatMoney(minor, currency) {
  if (!Number.isFinite(Number(minor))) return '—';
  return `${currency} ${(Number(minor) / 100).toLocaleString('en-SG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatNumber(value) {
  return Number(value).toLocaleString('en-SG');
}

function formatChange(current, previous) {
  const currentNumber = Number(current);
  const previousNumber = Number(previous);
  if (!Number.isFinite(currentNumber) || !Number.isFinite(previousNumber)) {
    return '—';
  }
  if (previousNumber === 0) {
    return currentNumber === 0 ? '0.0%' : '新增';
  }
  const value = ((currentNumber - previousNumber) / previousNumber) * 100;
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
}

function tableCell(value) {
  return String(value ?? '—').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ');
}

function storeRow(store) {
  if (store.dataStatus === 'pending_collection') {
    return `| ${tableCell(store.shopName)} | \`${store.shopCode}\` | 待接入采集 | — | — | — | — | 不应写成零销售 |`;
  }
  return [
    `| ${tableCell(store.shopName)}`,
    `\`${store.shopCode}\``,
    store.coverageStatus,
    formatNumber(store.current.paidOrders),
    formatMoney(store.current.paidTotalMinor, store.currency),
    formatChange(
      store.current.paidTotalMinor,
      store.previous.paidTotalMinor,
    ),
    `${formatNumber(store.activeProducts)}/${formatNumber(store.totalProducts)}`,
    tableCell(store.freshnessLabel),
  ].join(' | ') + ' |';
}

export function renderMultiStoreDailyBrief({
  businessDate,
  generatedAt,
  stores,
}) {
  const available = stores.filter(
    (store) => store.dataStatus === 'available',
  );
  const pending = stores.filter(
    (store) => store.dataStatus === 'pending_collection',
  );
  const regions = [...new Set(stores.map((store) => store.region))].sort();
  const paidOrders = available.reduce(
    (sum, store) => sum + Number(store.current.paidOrders ?? 0),
    0,
  );
  const activeProducts = available.reduce(
    (sum, store) => sum + Number(store.activeProducts ?? 0),
    0,
  );
  const lines = [
    `# TikTok Shop 多店经营日报｜${businessDate}`,
    '',
    `> 生成时间：${generatedAt}｜授权店铺：${stores.length} 家｜有经营数据：${available.length} 家｜待接入采集：${pending.length} 家`,
    '',
    '## 今日结论',
    '',
    `- 当前只有 ${available.length} 家店具备可用于日报的经营数据；${pending.length} 家已授权店铺尚未完成订单/财务/退款/商品采集。`,
    `- 已接入店铺合计：近 7 天支付订单 ${formatNumber(paidOrders)} 单，活跃商品 ${formatNumber(activeProducts)} 个。不同地区币种不直接相加。`,
  ];
  if (pending.length > 0) {
    lines.push(
      `- 待接入店铺必须显示“未采集”，不能写成零销售。完成采集后再纳入趋势判断。`,
    );
  }
  lines.push(
    '- 广告与 WMS 不按全部店铺可用口径混入分店 GMV；未绑定广告账户或缺店内库存映射时保持缺失。',
    '',
    '## 需要处理',
    '',
  );
  const actions = [];
  if (pending.length > 0) {
    actions.push(
      `为 ${pending.length} 家已授权店铺启用订单、商品、财务与退款采集。`,
    );
  }
  for (const store of available) {
    for (const alert of store.alerts ?? []) {
      actions.push(`${store.shopName}（${store.shopCode}）：${alert}`);
    }
  }
  if (actions.length === 0) {
    lines.push('- 暂无新增处理项。');
  } else {
    actions.forEach((action, index) => lines.push(`${index + 1}. ${action}`));
  }
  lines.push(
    '',
    '## 店铺总览',
    '',
  );
  for (const region of regions) {
    const regionStores = stores.filter((store) => store.region === region);
    lines.push(
      `### ${region}｜${regionStores.length} 店`,
      '',
      '| 店铺 | Shop Code | 状态 | 近7天支付单 | 近7天支付GMV | 较前7天 | 活跃/全部商品 | 数据时间 |',
      '|---|---|---:|---:|---:|---:|---:|---|',
      ...regionStores.map(storeRow),
      '',
    );
  }
  lines.push(
    '## 有数据店铺详情',
    '',
  );
  if (available.length === 0) {
    lines.push('本期没有完成经营数据采集的店铺。');
  } else {
    for (const store of available) {
      lines.push(
        `### ${store.shopName}｜${store.region}｜\`${store.shopCode}\``,
        '',
        `- 近 7 天：新建 ${formatNumber(store.current.createdOrders)} 单、支付 ${formatNumber(store.current.paidOrders)} 单、支付 GMV ${formatMoney(store.current.paidTotalMinor, store.currency)}、完成商业订单 ${formatNumber(store.current.completedOrders)} 单。`,
        `- 前 7 天：新建 ${formatNumber(store.previous.createdOrders)} 单、支付 ${formatNumber(store.previous.paidOrders)} 单、支付 GMV ${formatMoney(store.previous.paidTotalMinor, store.currency)}、完成商业订单 ${formatNumber(store.previous.completedOrders)} 单。`,
        `- 支付 GMV 变化：${formatChange(store.current.paidTotalMinor, store.previous.paidTotalMinor)}；支付订单变化：${formatChange(store.current.paidOrders, store.previous.paidOrders)}。`,
        `- 商品：活跃 ${formatNumber(store.activeProducts)}，全部最新快照 ${formatNumber(store.totalProducts)}；订单最新业务时间：${store.latestOrderAt ?? '—'}。`,
        `- 财务流水：${formatNumber(store.financeRows)} 条；已完成退款记录：${formatNumber(store.refundRows)} 条。`,
        ...(store.alerts?.length
          ? [`- 关键提示：${store.alerts.join('；')}。`]
          : ['- 关键提示：未发现新的数据门禁异常。']),
        '',
      );
    }
  }
  lines.push(
    '## 口径',
    '',
    '- 近 7 天为报告日前 6 天至报告日；前 7 天为再向前 7 天。',
    '- 支付 GMV 使用 `mart.order_latest.payment_total_amount_minor`，按店铺本地币种显示。',
    '- 平台结算贡献不是利润；采购成本、人工、仓储、实际广告现金消耗和银行到账仍为空。',
  );
  return `${lines.join('\n')}\n`;
}
