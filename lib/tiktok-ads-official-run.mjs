export function classifyOfficialToolRun({
  hadSuccess,
  hadError,
  hadEmpty,
  rowCount,
  lastOk,
}) {
  if (!hadSuccess) {
    return hadError ? 'error' : 'skipped';
  }
  if (lastOk === false) {
    return 'error';
  }
  if (hadEmpty && rowCount === 0) {
    return 'empty';
  }
  return 'succeeded';
}

export function classifyOfficialToolFailure({ apiCode, apiMessage }) {
  const code = apiCode === null || apiCode === undefined ? '' : String(apiCode);
  const message = String(apiMessage ?? '');
  if (
    code === '51041' ||
    /internal service error|try in sometime/i.test(message)
  ) {
    return {
      kind: 'official_internal_error',
      label: 'TikTok 官方内部服务暂不可用',
    };
  }
  if (/invalid value|is not supported|invalid for/i.test(message)) {
    return {
      kind: 'invalid_request',
      label: '请求参数未被 TikTok 官方接受',
    };
  }
  if (
    code === '40001' ||
    code === '40002' ||
    /permission|finance role/i.test(message)
  ) {
    return {
      kind: 'permission',
      label: '当前账号或业务角色无此项权限',
    };
  }
  return {
    kind: 'official_api_error',
    label: 'TikTok 官方接口返回错误',
  };
}
