import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const WITNESS_IDS = Object.freeze(['witness-1', 'witness-2', 'witness-3']);
const QUORUM = 2;

export function assertSafeHaConsensusDirectory({
  tempRoot,
  directory,
  prefix = 'codex-ha-consensus-',
} = {}) {
  if (
    typeof tempRoot !== 'string'
    || typeof directory !== 'string'
    || !path.isAbsolute(tempRoot)
    || !path.isAbsolute(directory)
  ) {
    throw new Error('HA consensus cleanup paths must be absolute');
  }
  const root = path.resolve(tempRoot);
  const target = path.resolve(directory);
  const relative = path.relative(root, target);
  if (
    relative === ''
    || relative.startsWith('..')
    || path.isAbsolute(relative)
    || !path.basename(target).startsWith(prefix)
  ) {
    throw new Error('HA consensus target is outside the approved temp prefix');
  }
  return target;
}

function withFileLock(lockPath, work) {
  const deadline = Date.now() + 5000;
  let descriptor;
  for (;;) {
    try {
      descriptor = fs.openSync(lockPath, 'wx');
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST' || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    return work();
  } finally {
    fs.closeSync(descriptor);
    fs.rmSync(lockPath, { force: true });
  }
}

function atomicWriteJson(targetPath, value) {
  const directory = path.dirname(targetPath);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, 'wx');
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, targetPath);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function validTerm(term) {
  return Number.isSafeInteger(term) && term >= 1;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function createFileHaConsensusCluster({ root }) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new Error('HA consensus root must be absolute');
  }
  const witnessDirectory = path.join(root, 'witnesses');
  const endpointPath = path.join(root, 'shared-endpoint.json');
  const leases = new Map();

  function witnessPath(witnessId) {
    if (!WITNESS_IDS.includes(witnessId)) {
      throw new Error('HA consensus witness invalid');
    }
    return path.join(witnessDirectory, `${witnessId}.json`);
  }

  function initialize() {
    fs.mkdirSync(witnessDirectory, { recursive: true });
    for (const witnessId of WITNESS_IDS) {
      atomicWriteJson(witnessPath(witnessId), {
        witness_id: witnessId,
        current_term: 0,
        voted_for: null,
      });
    }
    atomicWriteJson(endpointPath, {
      generation: 0,
      fencing_token: 0,
      leader_id: null,
      endpoint: null,
    });
  }

  function requestVote(witnessId, { candidateId, term }) {
    if (typeof candidateId !== 'string' || !candidateId.trim()) {
      throw new Error('HA consensus candidate invalid');
    }
    if (!validTerm(term)) throw new Error('HA consensus term invalid');
    const statePath = witnessPath(witnessId);
    const lockPath = `${statePath}.lock`;
    return withFileLock(lockPath, () => {
      const state = readJson(statePath);
      if (term < state.current_term) {
        return {
          granted: false,
          reason: 'stale_term',
          current_term: state.current_term,
          voted_for: state.voted_for,
        };
      }
      if (
        term === state.current_term
        && state.voted_for !== null
        && state.voted_for !== candidateId
      ) {
        return {
          granted: false,
          reason: 'term_already_voted',
          current_term: state.current_term,
          voted_for: state.voted_for,
        };
      }
      if (term > state.current_term) {
        state.current_term = term;
        state.voted_for = null;
      }
      state.voted_for = candidateId;
      atomicWriteJson(statePath, state);
      return {
        granted: true,
        reason: 'granted',
        current_term: state.current_term,
        voted_for: state.voted_for,
      };
    });
  }

  function electLeader(candidateId, term, {
    reachableWitnessIds = WITNESS_IDS,
  } = {}) {
    if (!validTerm(term)) throw new Error('HA consensus term invalid');
    const reachable = [...new Set(reachableWitnessIds)];
    if (!reachable.every((id) => WITNESS_IDS.includes(id))) {
      throw new Error('HA consensus reachable witness invalid');
    }
    const votes = reachable.map((witnessId) => ({
      witness_id: witnessId,
      ...requestVote(witnessId, { candidateId, term }),
    }));
    const grants = votes.filter((vote) => vote.granted);
    if (grants.length < QUORUM) {
      return {
        elected: false,
        candidate_id: candidateId,
        term,
        quorum: QUORUM,
        grants: grants.length,
        votes,
      };
    }
    const lease = Object.freeze({
      candidateId,
      term,
      fencingToken: term,
      quorumWitnessIds: Object.freeze(grants.map((vote) => vote.witness_id)),
    });
    leases.set(`${candidateId}:${term}`, lease);
    return {
      elected: true,
      lease,
      candidate_id: candidateId,
      term,
      quorum: QUORUM,
      grants: grants.length,
      votes,
    };
  }

  function activateEndpoint(lease, endpoint) {
    if (!lease || leases.get(`${lease.candidateId}:${lease.term}`) !== lease) {
      return {
        switched: false,
        reason: 'unrecognized_lease',
        manifest: readJson(endpointPath),
      };
    }
    const lockPath = `${endpointPath}.lock`;
    return withFileLock(lockPath, () => {
      const manifest = readJson(endpointPath);
      if (lease.fencingToken < manifest.fencing_token) {
        return {
          switched: false,
          reason: 'stale_fencing_token',
          manifest,
        };
      }
      if (
        lease.fencingToken === manifest.fencing_token
        && lease.candidateId !== manifest.leader_id
      ) {
        return {
          switched: false,
          reason: 'fencing_token_conflict',
          manifest,
        };
      }
      if (
        lease.fencingToken === manifest.fencing_token
        && lease.candidateId === manifest.leader_id
        && canonicalJson(endpoint) === canonicalJson(manifest.endpoint)
      ) {
        return {
          switched: true,
          idempotent: true,
          reason: 'already_active',
          manifest,
        };
      }
      const next = {
        generation: manifest.generation + 1,
        fencing_token: lease.fencingToken,
        leader_id: lease.candidateId,
        endpoint,
      };
      atomicWriteJson(endpointPath, next);
      return {
        switched: true,
        idempotent: false,
        reason: 'activated',
        manifest: next,
      };
    });
  }

  function readEndpoint() {
    return readJson(endpointPath);
  }

  function witnessState() {
    return Object.fromEntries(
      WITNESS_IDS.map((witnessId) => [
        witnessId,
        readJson(witnessPath(witnessId)),
      ]),
    );
  }

  return Object.freeze({
    root,
    witnessIds: WITNESS_IDS,
    quorum: QUORUM,
    initialize,
    requestVote,
    electLeader,
    activateEndpoint,
    readEndpoint,
    witnessState,
    endpointPath,
    witnessDirectory,
  });
}

export function evaluateHaConsensusChecks({
  firstElection = {},
  failoverElection = {},
  splitVote = {},
  endpointTransitions = [],
  finalState = {},
  cleanup = {},
} = {}) {
  const generations = endpointTransitions
    .filter((item) => item.switched === true && item.idempotent !== true)
    .map((item) => item.manifest.generation);
  const fencingTokens = endpointTransitions
    .filter((item) => item.switched === true && item.idempotent !== true)
    .map((item) => item.manifest.fencing_token);
  const checks = {
    first_leader_has_quorum:
      firstElection.elected === true
      && firstElection.grants >= firstElection.quorum,
    failover_leader_has_quorum:
      failoverElection.elected === true
      && failoverElection.grants >= failoverElection.quorum,
    split_candidate_cannot_form_quorum:
      splitVote.elected === false && splitVote.grants < splitVote.quorum,
    fencing_tokens_strictly_increase:
      fencingTokens.length >= 2
      && fencingTokens.every(
        (token, index) => index === 0 || token > fencingTokens[index - 1],
      ),
    endpoint_generations_strictly_increase:
      generations.length >= 2
      && generations.every(
        (generation, index) =>
          index === 0 || generation > generations[index - 1],
      ),
    stale_leader_endpoint_rejected:
      endpointTransitions.some(
        (item) => item.switched === false && item.reason === 'stale_fencing_token',
      ),
    recognized_new_leader_activated:
      endpointTransitions.some(
        (item) =>
          item.switched === true
          && item.manifest.leader_id === failoverElection.candidate_id
          && item.manifest.fencing_token === failoverElection.term,
      ),
    only_one_active_leader:
      finalState.active_leader_id === failoverElection.candidate_id
      && finalState.fencing_token === failoverElection.term
      && finalState.witness_term === failoverElection.term,
    temporary_directory_removed:
      cleanup.temporary_directory_removed === true,
  };
  return {
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}
