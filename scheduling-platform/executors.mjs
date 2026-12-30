import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const BINDINGS = Object.freeze({
  'boostware-sg.wms.maintenance.read': {
    script: 'scripts/maintain-wms.mjs',
    args: ['--trigger=scheduled-runtime'],
  },
  'tiktok-ads-sg.ads.account.read': {
    script: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    args: ['--profile=metadata'],
  },
  'tiktok-ads-sg.ads.entities.read': {
    script: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    args: ['--profile=entities'],
  },
  'tiktok-ads-sg.ads.identity.read': {
    script: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    args: ['--profile=identity'],
  },
  'tiktok-ads-sg.ads.report.read': {
    script: 'scripts/collect-tiktok-ads-official-incremental.mjs',
    args: ['--profile=reports'],
  },
  'tiktok-shop-sg.shop.after_sales.read': {
    script: 'scripts/collect-after-sales.mjs',
    args: [],
  },
  'tiktok-shop-sg.shop.commerce_intelligence.read': {
    script: 'scripts/collect-commerce-intelligence.mjs',
    args: [],
  },
  'tiktok-shop-sg.shop.commerce_catalog_policy.read': {
    script: 'scripts/collect-commerce-catalog-policy.mjs',
    args: [],
  },
  'tiktok-shop-sg.shop.commerce_operations.read': {
    script: 'scripts/collect-commerce-operations.mjs',
    args: ['--lookback-days=30', '--order-limit=250', '--backfill=false'],
  },
  'tiktok-shop-sg.shop.orders.read': {
    script: 'scripts/collect-orders.mjs',
    args: ['--incremental', '--lookback-minutes=1440'],
  },
  'tiktok-shop-sg.shop.packages.read': {
    script: 'scripts/collect-packages.mjs',
    args: ['--mode=auto'],
  },
  'tiktok-shop-sg.shop.products.read': {
    script: 'scripts/collect-products.mjs',
    args: [],
  },
  'tiktok-shop-sg.shop.tracking.read': {
    script: 'scripts/collect-tracking.mjs',
    args: [],
  },
  'miaoshou-erp-sg.miaoshou.warehouse_core.read': {
    script: 'scripts/collect-miaoshou-erp.mjs',
    args: [],
  },
});

for (const binding of Object.values(BINDINGS)) {
  Object.freeze(binding.args);
  Object.freeze(binding);
}
Object.freeze(BINDINGS);

export const CONTROLLED_COLLECTOR_TASKS = Object.freeze(
  Object.keys(BINDINGS).sort(),
);

function uncertain(errorCode, {
  signal = null,
  exitCode = null,
  timedOut = false,
  aborted = signal !== null || timedOut,
} = {}) {
  return {
    status: 'outcome_unknown',
    errorCode,
    exitCode,
    signal,
    aborted,
    timedOut,
  };
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill();
  } catch {
    // The lease watchdog treats termination uncertainty as outcome_unknown.
  }
}

export function runCollectorProcess({
  command,
  args,
  cwd,
  signal = null,
  timeoutMs = null,
}) {
  if (!Array.isArray(args) || args.some((argument) => typeof argument !== 'string')) {
    return Promise.reject(new Error('Controlled collector arguments invalid'));
  }
  if (signal?.aborted) {
    return Promise.resolve(uncertain('COLLECTOR_ABORTED', { aborted: true }));
  }

  return new Promise((resolve) => {
    let finished = false;
    let timer = null;
    let child;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      stopChild(child);
      finish(uncertain('COLLECTOR_ABORTED'));
    };

    try {
      child = spawn(command, args, {
        cwd,
        env: process.env,
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      finish(uncertain('COLLECTOR_SPAWN_UNCERTAIN'));
      return;
    }

    child.once('error', () => {
      finish(uncertain('COLLECTOR_SPAWN_UNCERTAIN'));
    });
    child.once('exit', (exitCode, childSignal) => {
      if (exitCode === 0 && childSignal === null) {
        finish({
          status: 'succeeded',
          errorCode: null,
          exitCode: 0,
          signal: null,
          aborted: false,
          timedOut: false,
        });
        return;
      }
      if (childSignal !== null || exitCode === null) {
        finish(uncertain('COLLECTOR_PROCESS_INTERRUPTED', { signal: childSignal }));
        return;
      }
      finish({
        status: 'failed',
        errorCode: 'COLLECTOR_PROCESS_FAILED',
        exitCode,
        signal: null,
        aborted: false,
        timedOut: false,
      });
    });
    signal?.addEventListener('abort', onAbort, { once: true });

    if (
      Number.isSafeInteger(timeoutMs)
      && timeoutMs > 0
    ) {
      timer = setTimeout(() => {
        stopChild(child);
        finish(uncertain('COLLECTOR_TIMEOUT', { timedOut: true }));
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

export function createControlledCollectorRegistry({
  projectRoot = PROJECT_ROOT,
  nodePath = process.execPath,
  runner = runCollectorProcess,
} = {}) {
  if (
    typeof projectRoot !== 'string'
    || projectRoot.length === 0
    || typeof nodePath !== 'string'
    || nodePath.length === 0
    || typeof runner !== 'function'
  ) {
    throw new Error('Controlled collector registry dependency invalid');
  }
  const root = path.resolve(projectRoot);
  const registry = Object.create(null);
  for (const [taskId, binding] of Object.entries(BINDINGS)) {
    const scriptPath = path.resolve(root, binding.script);
    const fixedArgs = Object.freeze([scriptPath, ...binding.args]);
    registry[taskId] = Object.freeze(async (context = {}) => {
      if (context.taskId !== undefined && context.taskId !== taskId) {
        throw new Error('Controlled collector task binding mismatch');
      }
      return runner({
        taskId,
        command: nodePath,
        args: [...fixedArgs],
        cwd: root,
        signal: context.signal ?? null,
        timeoutMs: context.timeoutMs ?? null,
      });
    });
  }
  return Object.freeze(registry);
}
