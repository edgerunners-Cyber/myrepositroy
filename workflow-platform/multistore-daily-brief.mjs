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

function shiftDate(dateString, days) {
  return new Date(
    Date.parse(`${dateString}T00:00:00.000Z`) + days * 86_400_000,
  ).toISOString().slice(0, 10);
}

function trendLabel(current, previous) {
  const currentNumber = Number(current);
  const previousNumber = Number(previous);
  if (previousNumber === 0) {
    return currentNumber > 0 ? '从零起步' : '暂无成交';
  }
  const change = (currentNumber - previousNumber) / previousNumber;
  if (change <= -0.2) return '明显下滑';
  if (change >= 0.2) return '明显增长';
  return '基本稳定';
}

function statusLabel(status) {
  return {
    AWAITING_COLLECTION: '待揽收',
    AWAITING_SHIPMENT: '待发货',
    IN_TRANSIT: '运输中',
    DELIVERED: '已送达',
    COMPLETED: '已完成',
    CANCELLED: '已取消',
  }[status] ?? status;
}

function storeAnalysis(store, businessDate) {
  const start = shiftDate(businessDate, -6);
  const currentDaily = (store.daily ?? []).filter((row) => (
    row.businessDate >= start && row.businessDate <= businessDate
  ));
  const currentOrders = Number(store.current.paidOrders ?? 0);
  const previousOrders = Number(store.previous.paidOrders ?? 0);
  const currentGmv = Number(store.current.paidTotalMinor ?? 0);
  const previousGmv = Number(store.previous.paidTotalMinor ?? 0);
  const orderChange = formatChange(currentOrders, previousOrders);
  const gmvChange = formatChange(currentGmv, previousGmv);
  const lines = [
    `- 成交趋势：近 7 天支付 GMV ${formatMoney(currentGmv, store.currency)}，环比 ${gmvChange}，判定为${trendLabel(currentGmv, previousGmv)}；支付订单 ${formatNumber(currentOrders)} 单，环比 ${orderChange}。`,
  ];
  const activeDays = new Map(currentDaily.map((row) => [
    row.businessDate,
    row,
  ]));
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = shiftDate(start, index);
    return activeDays.get(date) ?? {
      businessDate: date,
      createdOrders: 0,
      paidOrders: 0,
      paidTotalMinor: 0,
    };
  });
  const zeroPaidDays = days.filter((row) => row.paidOrders === 0);
  if (currentGmv === 0) {
    lines.push('- 峰值与连续性：近 7 天没有支付成交，需先确认是真实无单还是采集缺口。');
  } else {
    const peak = [...days].sort((left, right) => (
      right.paidTotalMinor - left.paidTotalMinor
      || left.businessDate.localeCompare(right.businessDate)
    ))[0];
    const share = peak.paidTotalMinor / currentGmv;
    lines.push(
      `- 峰值与连续性：峰值日 ${peak.businessDate} 支付 ${formatMoney(peak.paidTotalMinor, store.currency)}，占近 7 天 ${(share * 100).toFixed(1)}%；近 7 天有 ${zeroPaidDays.length} 天零支付。${share >= 0.8 || zeroPaidDays.length >= 5 ? '成交稀疏且集中于少数成交日，单日波动会放大周度变化。' : '成交分布相对分散。'}`,
    );
  }
  if ((store.statusCounts ?? []).length > 0) {
    const statusText = store.statusCounts
      .slice(0, 4)
      .map((row) => `${statusLabel(row.status)} ${row.orders}`)
      .join('、');
    lines.push(`- 订单状态：近 7 天 ${statusText}。`);
  } else {
    lines.push('- 订单状态：近 7 天没有新建订单。');
  }
  const completedOrders = Number(store.current.completedOrders ?? 0);
  if (currentOrders > 0 && completedOrders === 0) {
    lines.push(
      '- 完成度：本窗口完成商业订单为 0，近期订单仍受履约/完成时滞影响；不能把“未完成”写成“已取消”。',
    );
  } else if (currentOrders > 0) {
    lines.push(
      `- 完成度：完成商业订单 ${formatNumber(completedOrders)} 单，占支付订单 ${(completedOrders / currentOrders * 100).toFixed(1)}%。`,
    );
  }
  const activeProducts = Number(store.activeProducts ?? 0);
  const totalProducts = Number(store.totalProducts ?? 0);
  if (totalProducts > 0) {
    const ratio = activeProducts / totalProducts;
    lines.push(
      `- 商品供给：活跃商品 ${formatNumber(activeProducts)}/${formatNumber(totalProducts)}（${(ratio * 100).toFixed(1)}%）。历史非活跃商品不应当作当前可售供给。`,
    );
  }
  if (
    previousGmv > 0
    && currentGmv <= previousGmv * 0.8
    && previousOrders > 0
    && currentOrders <= previousOrders * 0.8
  ) {
    lines.push(
      '- 建议：优先核对流量、价格、活动和广告变更，再决定是否调整商品；当前数据只能确认成交下滑，不能单独归因到某一项动作。',
    );
  } else if (currentGmv >= previousGmv * 1.2 && previousGmv > 0) {
    lines.push(
      '- 建议：先确认增长是否由单日大单驱动，再决定是否扩大投入；零星订单不足以证明稳定增长。',
    );
  } else {
    lines.push(
      '- 建议：保持当前商品与价格策略，继续观察下一周期；样本或变化幅度不足时不急于动作。',
    );
  }
  return lines;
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
  aiAnalysis = null,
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
  if (available.length < stores.length) {
    lines.push(
      `- 本期数据覆盖 ${available.length}/${stores.length}，全局趋势只代表已接入店铺，不能当作全公司结论。`,
    );
  }
  if (aiAnalysis) {
    lines.push('## AI 经营分析', '');
    if (aiAnalysis.available === true) {
      lines.push(
        `- 综合判断：${aiAnalysis.executiveSummary}`,
      );
      for (const finding of aiAnalysis.crossStoreFindings ?? []) {
        lines.push(`- 跨店发现：${finding}`);
      }
      for (const action of aiAnalysis.priorityActions ?? []) {
        const shop = action.shopCode ? `（${action.shopCode}）` : '';
        lines.push(`- 优先行动${shop}：${action.action}；依据：${action.reason}。`);
      }
      for (const risk of aiAnalysis.risks ?? []) {
        lines.push(`- 风险提示：${risk}`);
      }
      if (aiAnalysis.followUp?.notes) {
        lines.push(
          `- 后续复盘：建议 ${aiAnalysis.followUp.reviewInDays} 天后复盘；${aiAnalysis.followUp.notes}`,
        );
      }
    } else {
      lines.push(
        `- 本期 AI 分析暂不可用（${aiAnalysis.errorCode ?? 'AI_ANALYSIS_UNAVAILABLE'}）；确定性指标、采集结果和日报文件不受影响。`,
      );
    }
    lines.push('');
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
        ...storeAnalysis(store, businessDate),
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
