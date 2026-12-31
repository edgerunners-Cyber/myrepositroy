const TOOLS = Object.freeze([
  Object.freeze({
    code: 'tap_link_export',
    name: 'TAP 佣金链接生成',
    category: '店铺增长',
    status: 'enabled',
    uploadEnabled: true,
    executionEnabled: true,
    adapter: 'tap-upload',
    description: '上传 CSV、XLSX、XLSM 或 JSON，按原 TAP 规则生成标准请求并进入现有队列。',
    accepts: Object.freeze(['.csv', '.xlsx', '.xlsm', '.json']),
    fields: Object.freeze([
      Object.freeze({
        name: 'rate',
        label: '佣金率（基点，100 = 1%）',
        type: 'number',
        required: true,
        minimum: 100,
        maximum: 10_000,
        defaultValue: 1000,
      }),
    ]),
  }),
  Object.freeze({
    code: 'auto_listing',
    name: '商品自动上架（规则包）',
    category: '商品运营',
    status: 'validation_only',
    uploadEnabled: true,
    executionEnabled: false,
    adapter: 'listing-package',
    description: '上传包含原上架 Excel 与文案清单的 ZIP。当前先做安全校验，规则执行链待第二阶段接入。',
    accepts: Object.freeze(['.zip']),
    fields: Object.freeze([]),
  }),
]);

export function listToolCatalog() {
  return TOOLS.map((tool) => ({
    ...tool,
    accepts: [...tool.accepts],
    fields: tool.fields.map((field) => ({ ...field })),
  }));
}

export function getToolDefinition(code) {
  const tool = TOOLS.find((item) => item.code === code);
  return tool
    ? {
      ...tool,
      accepts: [...tool.accepts],
      fields: tool.fields.map((field) => ({ ...field })),
    }
    : null;
}
