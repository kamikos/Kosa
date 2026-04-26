import crypto from 'node:crypto';

export const DEFAULT_RETENTION_ROUNDS = 5;
export const FLAG_RE = /^FLG[A-Z0-9]{16}$/;

export const CHECKER_STATUSES = new Set([
  'SUCCESS',
  'RECOVERING',
  'MUMBLE',
  'OFFLINE',
  'INTERNAL_ERROR',
]);

export const FAULT_MODES = new Set(['offline', 'mumble', 'recover']);

const OK_STATUSES = new Set(['SUCCESS', 'RECOVERING']);

export const DEFAULT_SERVICES = [
  { name: 'notes', flagstore: 'primary', port: 8080 },
  { name: 'vault', flagstore: 'primary', port: 8080 },
];

const DEFAULT_TEAMS = [
  {
    id: 7,
    name: 'team-seven',
    isNop: false,
    services: {
      notes: { ip: '10.60.7.2', port: 8080 },
      vault: { ip: '10.60.7.3', port: 8080 },
    },
  },
  {
    id: 8,
    name: 'team-eight',
    isNop: false,
    services: {
      notes: { ip: '10.60.8.2', port: 8080 },
      vault: { ip: '10.60.8.3', port: 8080 },
    },
  },
  {
    id: 'nop',
    name: 'nop',
    isNop: true,
    services: {
      notes: { ip: '10.60.0.2', port: 8080 },
      vault: { ip: '10.60.0.3', port: 8080 },
    },
  },
];

function nowIso() {
  return new Date().toISOString();
}

function idKey(id) {
  return String(id);
}

function serviceByName(game, service) {
  return game.services.find((candidate) => candidate.name === service);
}

function normalizeId(id) {
  return /^\d+$/.test(String(id)) ? Number(id) : String(id);
}

function cloneTeam(team) {
  return {
    ...team,
    id: normalizeId(team.id),
    services: Object.fromEntries(
      Object.entries(team.services ?? {}).map(([name, cfg]) => [
        name,
        { ip: cfg.ip, port: Number(cfg.port ?? 8080) },
      ]),
    ),
  };
}

function cloneService(service) {
  return {
    name: service.name,
    flagstore: service.flagstore ?? 'primary',
    port: Number(service.port ?? 8080),
  };
}

function shortId(prefix, seq) {
  return `${prefix}-${String(seq).padStart(5, '0')}`;
}

function faultKey(team, service) {
  return `${idKey(team)}:${service}`;
}

export function randomFlag() {
  return `FLG${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
}

export function dynamicScore(solves, maxScore = 10, minScore = 1) {
  return Math.max(minScore, maxScore / Math.sqrt(Math.max(1, solves)));
}

export function createGame(opts = {}) {
  return {
    mode: 'paused',
    round: 0,
    started: opts.started ?? nowIso(),
    retentionRounds: opts.retentionRounds ?? DEFAULT_RETENTION_ROUNDS,
    services: (opts.services ?? DEFAULT_SERVICES).map(cloneService),
    teams: (opts.teams ?? DEFAULT_TEAMS).map(cloneTeam),
    flags: [],
    submissions: [],
    checkerReports: [],
    faults: {},
    events: [],
    approvals: [],
    nextFlagId: 1,
    nextSubmissionId: 1,
    nextEventId: 1,
    nextApprovalId: 1,
  };
}

export function resetGame(game) {
  const fresh = createGame({
    retentionRounds: game.retentionRounds,
    services: game.services,
    teams: game.teams,
    started: nowIso(),
  });
  for (const key of Object.keys(game)) delete game[key];
  Object.assign(game, fresh);
  recordEvent(game, 'reset', { message: 'lab state reset' });
  return game;
}

export function recordEvent(game, type, detail = {}) {
  const event = {
    id: shortId('evt', game.nextEventId++),
    at: nowIso(),
    round: game.round,
    type,
    ...detail,
  };
  game.events.unshift(event);
  game.events = game.events.slice(0, 300);
  return event;
}

export function recordApproval(game, kind, payload = {}) {
  const approval = {
    id: shortId('appr', game.nextApprovalId++),
    at: nowIso(),
    round: game.round,
    kind,
    status: 'pending',
    ...payload,
  };
  game.approvals.unshift(approval);
  recordEvent(game, 'approval-requested', { kind, approvalId: approval.id });
  return approval;
}

export function resolveApproval(game, id, status) {
  const approval = game.approvals.find((candidate) => candidate.id === id);
  if (!approval) return null;
  approval.status = status;
  approval.resolvedAt = nowIso();
  recordEvent(game, 'approval-resolved', { approvalId: id, status });
  return approval;
}

export function teamById(game, id) {
  return game.teams.find((team) => idKey(team.id) === idKey(id));
}

export function playableTeams(game) {
  return game.teams.filter((team) => !team.isNop);
}

export function setMode(game, mode) {
  game.mode = mode;
  recordEvent(game, mode, { message: `lab ${mode}` });
}

export function advanceRound(game) {
  game.round += 1;
  recordEvent(game, 'round', { message: `round ${game.round}` });
  return game.round;
}

export function setFault(game, service, team, mode) {
  const svc = serviceByName(game, service);
  const target = teamById(game, team);
  if (!svc) throw new Error(`unknown service: ${service}`);
  if (!target) throw new Error(`unknown team: ${team}`);
  if (!FAULT_MODES.has(mode)) throw new Error(`unknown fault mode: ${mode}`);

  const key = faultKey(target.id, svc.name);
  if (mode === 'recover') {
    delete game.faults[key];
    recordEvent(game, 'fault-recovered', { service: svc.name, team: target.id });
    return { service: svc.name, team: target.id, mode: 'recover' };
  }

  game.faults[key] = mode;
  recordEvent(game, 'fault-injected', { service: svc.name, team: target.id, mode });
  return { service: svc.name, team: target.id, mode };
}

export function getFault(game, team, service) {
  return game.faults[faultKey(team, service)] ?? null;
}

function flagKey(teamId, service, flagstore, issuedRound) {
  return `${idKey(teamId)}:${service}:${flagstore}:${issuedRound}`;
}

export function ensureRoundFlags(game, serviceName, flagstore) {
  const service = serviceByName(game, serviceName);
  if (!service) throw new Error(`unknown service: ${serviceName}`);
  const store = flagstore ?? service.flagstore;
  const created = [];
  for (const team of game.teams) {
    if (!team.services[service.name]) continue;
    const key = flagKey(team.id, service.name, store, game.round);
    const existing = game.flags.find((flag) => flag.key === key);
    if (existing) continue;
    const marker = `kosa-r${game.round}-t${idKey(team.id)}-${service.name}-${crypto.randomBytes(3).toString('hex')}`;
    const flag = {
      id: shortId('flag', game.nextFlagId++),
      key,
      flag: randomFlag(),
      teamId: team.id,
      service: service.name,
      flagstore: store,
      issuedRound: game.round,
      expiresRound: game.round + game.retentionRounds - 1,
      marker,
      content: `checker ${marker}`,
      noteId: null,
      availabilityByRound: {},
      captures: [],
    };
    game.flags.push(flag);
    created.push(flag);
  }
  if (created.length > 0) {
    recordEvent(game, 'flags-issued', { count: created.length, service: service.name, flagstore: store });
  }
  return created;
}

export function activeFlags(game, round = game.round) {
  return game.flags.filter((flag) => flag.issuedRound <= round && flag.expiresRound >= round);
}

export function checkerWork(game, requestedService) {
  const services = requestedService
    ? game.services.filter((service) => service.name === requestedService)
    : game.services;
  if (requestedService && services.length === 0) throw new Error(`unknown service: ${requestedService}`);

  for (const service of services) ensureRoundFlags(game, service.name, service.flagstore);
  const serviceNames = new Set(services.map((service) => service.name));

  return {
    round: game.round,
    retentionRounds: game.retentionRounds,
    services,
    targets: game.teams.map((team) => ({
      team: team.id,
      name: team.name,
      isNop: team.isNop,
      ip: team.services.notes?.ip,
      services: team.services,
      faults: Object.fromEntries(services.map((service) => [service.name, getFault(game, team.id, service.name)])),
    })),
    flags: activeFlags(game)
      .filter((flag) => serviceNames.has(flag.service))
      .map((flag) => ({
        id: flag.id,
        flag: flag.flag,
        team: flag.teamId,
        service: flag.service,
        flagstore: flag.flagstore,
        issuedRound: flag.issuedRound,
        expiresRound: flag.expiresRound,
        marker: flag.marker,
        content: flag.content,
        noteId: flag.noteId,
      })),
  };
}

export function getCheckerStatus(game, teamId, service = 'notes', round = game.round) {
  const fault = getFault(game, teamId, service);
  if (fault === 'offline') return 'OFFLINE';
  if (fault === 'mumble') return 'MUMBLE';

  const report = [...game.checkerReports]
    .reverse()
    .find((item) => item.round === round && idKey(item.team) === idKey(teamId) && item.service === service);
  if (report) return report.status;
  return round === 0 ? 'SUCCESS' : 'INTERNAL_ERROR';
}

export function applyCheckerReport(game, report) {
  const service = report.service ?? 'notes';
  const status = CHECKER_STATUSES.has(report.status) ? report.status : 'INTERNAL_ERROR';
  const team = normalizeId(report.team);
  const flags = Array.isArray(report.flags) ? report.flags : [];
  const checkedAt = nowIso();
  const round = Number(report.round ?? game.round);

  game.checkerReports.push({
    round,
    team,
    service,
    status,
    checkedAt,
    summary: report.summary ?? '',
  });

  const reported = new Set();
  for (const item of flags) {
    const flag = game.flags.find((candidate) => candidate.flag === item.flag);
    if (!flag) continue;
    reported.add(flag.flag);
    if (item.noteId) flag.noteId = item.noteId;
    flag.availabilityByRound[String(round)] = Boolean(item.retrievable);
  }

  const ownedActive = activeFlags(game, round).filter(
    (flag) => idKey(flag.teamId) === idKey(team) && flag.service === service,
  );
  for (const flag of ownedActive) {
    if (!reported.has(flag.flag)) {
      flag.availabilityByRound[String(round)] = false;
    }
  }

  recordEvent(game, 'checker-report', {
    team,
    service,
    status,
    flagsChecked: flags.length,
  });
  return { ok: OK_STATUSES.has(status), status };
}

function isFlagRetrievableAt(flag, round) {
  return flag.availabilityByRound[String(round)] === true;
}

function normalizeKnownTeamId(game, id) {
  const team = teamById(game, id);
  return team ? team.id : normalizeId(id);
}

function rejectSubmission(game, entry, details, reason) {
  entry.status = reason;
  game.submissions.unshift(entry);
  details.push(`${entry.flag}: ${reason}`);
}

export function submitFlags(game, request) {
  const flags = Array.isArray(request.flags) ? request.flags : [];
  const attacker = normalizeKnownTeamId(game, request.attacker ?? 7);
  const requestedVictim = request.victim === undefined ? undefined : normalizeKnownTeamId(game, request.victim);
  const service = request.service ?? 'notes';
  const flagstore = request.flagstore ?? serviceByName(game, service)?.flagstore ?? 'primary';
  const attackerTeam = teamById(game, attacker);
  const details = [];
  const acceptedFlags = [];

  for (const raw of flags) {
    const flagValue = String(raw);
    const entry = {
      id: shortId('sub', game.nextSubmissionId++),
      at: nowIso(),
      round: game.round,
      attacker,
      victim: requestedVictim ?? null,
      service,
      flagstore,
      flag: flagValue,
      status: 'PENDING',
    };

    if (!FLAG_RE.test(flagValue)) {
      rejectSubmission(game, entry, details, 'INVALID');
      continue;
    }
    if (!attackerTeam || attackerTeam.isNop) {
      rejectSubmission(game, entry, details, 'BAD_ATTACKER');
      continue;
    }

    const flag = game.flags.find((candidate) => candidate.flag === flagValue);
    if (!flag) {
      rejectSubmission(game, entry, details, 'UNKNOWN');
      continue;
    }
    const victimTeam = teamById(game, flag.teamId);
    entry.victim = flag.teamId;

    if (flag.service !== service) {
      rejectSubmission(game, entry, details, 'WRONG_SERVICE');
      continue;
    }
    if (victimTeam?.isNop) {
      rejectSubmission(game, entry, details, 'NOP_FLAG');
      continue;
    }
    if (idKey(flag.teamId) === idKey(attacker)) {
      rejectSubmission(game, entry, details, 'OWN_FLAG');
      continue;
    }
    if (requestedVictim !== undefined && idKey(requestedVictim) !== idKey(flag.teamId)) {
      rejectSubmission(game, entry, details, 'WRONG_VICTIM');
      continue;
    }
    if (game.round < flag.issuedRound || game.round > flag.expiresRound) {
      rejectSubmission(game, entry, details, 'EXPIRED');
      continue;
    }
    if (flag.captures.some((capture) => idKey(capture.attacker) === idKey(attacker))) {
      rejectSubmission(game, entry, details, 'DUPLICATE');
      continue;
    }

    flag.captures.push({ attacker, round: game.round, at: entry.at });
    entry.status = 'OK';
    game.submissions.unshift(entry);
    acceptedFlags.push(flag.flag);
    details.push(`${flag.flag}: OK`);
  }

  if (acceptedFlags.length > 0) {
    recordEvent(game, 'flags-submitted', {
      attacker,
      count: acceptedFlags.length,
      service,
    });
  }

  return {
    accepted: acceptedFlags.length,
    rejected: flags.length - acceptedFlags.length,
    details,
    acceptedFlags,
  };
}

function slotKey(flag) {
  return `${flag.service}:${flag.flagstore}:${flag.issuedRound}`;
}

function defenseRaw(maxVictims, numVictims, activeAttackers) {
  const defended = maxVictims - numVictims;
  if (defended <= 0 || activeAttackers <= 0) return 0;
  return (dynamicScore(defended, 10, 1) * maxVictims) / activeAttackers;
}

function initialScoreByTeam(game) {
  const scores = new Map();
  for (const team of game.teams) {
    scores.set(idKey(team.id), Object.fromEntries(game.services.map((service) => [
      service.name,
      { attackPoints: 0, defensePoints: 0, flagsCaptured: 0, flagsLost: 0 },
    ])));
  }
  return scores;
}

export function scoreGame(game) {
  const scores = initialScoreByTeam(game);

  for (const flag of game.flags) {
    const ownerScore = scores.get(idKey(flag.teamId))?.[flag.service];
    const owner = teamById(game, flag.teamId);
    if (ownerScore && !owner?.isNop) {
      ownerScore.flagsLost += flag.captures.length;
    }
    const solveCount = flag.captures.length;
    if (solveCount === 0) continue;
    for (const capture of flag.captures) {
      const attacker = teamById(game, capture.attacker);
      const score = scores.get(idKey(capture.attacker))?.[flag.service];
      if (!score || attacker?.isNop) continue;
      score.attackPoints += dynamicScore(solveCount);
      score.flagsCaptured += 1;
    }
  }

  const participants = playableTeams(game);
  const slots = new Map();
  for (const flag of game.flags) {
    if (!slots.has(slotKey(flag))) slots.set(slotKey(flag), []);
    slots.get(slotKey(flag)).push(flag);
  }

  for (const slotFlags of slots.values()) {
    const attackers = new Set();
    for (const flag of slotFlags) {
      for (const capture of flag.captures) {
        const attacker = teamById(game, capture.attacker);
        if (attacker && !attacker.isNop) attackers.add(idKey(attacker.id));
      }
    }
    if (attackers.size === 0) continue;

    for (const attackerKey of attackers) {
      const victims = new Set(
        slotFlags
          .filter((flag) => flag.captures.some((capture) => idKey(capture.attacker) === attackerKey))
          .map((flag) => idKey(flag.teamId)),
      );
      const maxVictims = participants.filter((team) => idKey(team.id) !== attackerKey).length;
      const raw = defenseRaw(maxVictims, victims.size, attackers.size);
      if (raw <= 0) continue;

      for (const defender of participants) {
        if (idKey(defender.id) === attackerKey || victims.has(idKey(defender.id))) continue;
        const ownFlag = slotFlags.find((flag) => idKey(flag.teamId) === idKey(defender.id));
        if (!ownFlag || !isFlagRetrievableAt(ownFlag, game.round)) continue;
        const status = getCheckerStatus(game, defender.id, ownFlag.service, game.round);
        if (!OK_STATUSES.has(status)) continue;
        scores.get(idKey(defender.id))[ownFlag.service].defensePoints += raw;
      }
    }
  }

  const rankedInput = [];
  const rows = game.teams.map((team) => {
    let totalPoints = 0;
    const services = game.services.map((service) => {
      const score = scores.get(idKey(team.id))[service.name];
      const active = activeFlags(game).filter(
        (flag) => idKey(flag.teamId) === idKey(team.id) && flag.service === service.name,
      );
      const status = getCheckerStatus(game, team.id, service.name);
      const statusOk = OK_STATUSES.has(status);
      const retrievable = statusOk ? active.filter((flag) => isFlagRetrievableAt(flag, game.round)).length : 0;
      const availability = active.length === 0 ? (status === 'INTERNAL_ERROR' ? 0 : 1) : retrievable / active.length;
      const slaPoints = retrievable;
      const serviceTotal = score.attackPoints + score.defensePoints + slaPoints;
      totalPoints += serviceTotal;
      return {
        name: service.name,
        flagstore: service.flagstore,
        checkerStatus: status,
        status,
        fault: getFault(game, team.id, service.name),
        up: statusOk && availability > 0,
        availability,
        slaRatio: availability,
        slaPoints,
        attackPoints: score.attackPoints,
        defensePoints: score.defensePoints,
        flagsLost: score.flagsLost,
        flagsCaptured: score.flagsCaptured,
        activeFlags: active.length,
        retrievableFlags: retrievable,
        totalPoints: serviceTotal,
      };
    });
    const row = {
      id: team.id,
      name: team.name,
      isNop: team.isNop,
      totalPoints,
      services,
      servicesByName: Object.fromEntries(services.map((service) => [service.name, service])),
    };
    if (!team.isNop) rankedInput.push(row);
    return row;
  });

  rankedInput.sort((a, b) => b.totalPoints - a.totalPoints || String(a.id).localeCompare(String(b.id)));
  rankedInput.forEach((team, index) => {
    team.rank = index + 1;
  });
  for (const row of rows) {
    const ranked = rankedInput.find((team) => idKey(team.id) === idKey(row.id));
    if (ranked) row.rank = ranked.rank;
  }

  return rows;
}

export function atklabSnapshot(game) {
  const teams = scoreGame(game).map((team) => ({
    id: team.id,
    name: team.name,
    isNop: team.isNop,
    rank: team.rank,
    totalPoints: team.totalPoints,
    services: team.services,
  }));
  return {
    type: 'atklab-v2',
    round: game.round,
    currentRound: game.round,
    tick: game.round,
    mode: game.mode,
    started: game.started,
    retentionRounds: game.retentionRounds,
    services: game.services,
    teams,
    flags: game.flags.map((flag) => ({
      id: flag.id,
      flag: flag.flag,
      team: flag.teamId,
      service: flag.service,
      flagstore: flag.flagstore,
      issuedRound: flag.issuedRound,
      expiresRound: flag.expiresRound,
      marker: flag.marker,
      noteId: flag.noteId,
      active: flag.issuedRound <= game.round && flag.expiresRound >= game.round,
      captures: flag.captures,
      retrievable: isFlagRetrievableAt(flag, game.round),
    })),
    submissions: game.submissions.slice(0, 150),
    faults: game.faults,
    approvals: game.approvals.slice(0, 50),
    events: game.events.slice(0, 150),
  };
}

export function faustSnapshot(game) {
  const teams = scoreGame(game).map((team) => ({
    id: team.id,
    name: team.name,
    rank: team.rank,
    score: team.totalPoints,
    services: Object.fromEntries(
      team.services.map((service) => [
        service.name,
        {
          o: service.attackPoints,
          d: service.defensePoints,
          s: service.slaRatio,
          c: service.slaPoints,
          flagsLost: service.flagsLost,
          flagsCaptured: service.flagsCaptured,
          status: service.checkerStatus,
        },
      ]),
    ),
  }));
  return {
    tick: game.round,
    current_tick: game.round,
    started: game.started,
    teams,
  };
}
