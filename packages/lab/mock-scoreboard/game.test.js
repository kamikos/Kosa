import { describe, expect, it } from 'vitest';
import {
  applyCheckerReport,
  checkerWork,
  createGame,
  advanceRound,
  scoreGame,
  setFault,
  submitFlags,
} from './game.js';

function serviceFor(game, teamId, serviceName = 'notes') {
  return scoreGame(game)
    .find((team) => String(team.id) === String(teamId))
    .services.find((service) => service.name === serviceName);
}

function checkAll(game, status = 'SUCCESS', requestedService) {
  const work = checkerWork(game, requestedService);
  for (const target of work.targets) {
    for (const service of work.services) {
      applyCheckerReport(game, {
        round: work.round,
        team: target.team,
        service: service.name,
        status,
        flags: work.flags
          .filter((flag) => String(flag.team) === String(target.team) && flag.service === service.name)
          .map((flag) => ({ flag: flag.flag, noteId: `${flag.id}-note`, retrievable: status === 'SUCCESS' })),
      });
    }
  }
  return work;
}

describe('mock scoreboard game', () => {
  it('does not award attack or defense points to NOP and rejects NOP flags', () => {
    const game = createGame();
    advanceRound(game);
    const work = checkAll(game, 'SUCCESS', 'notes');
    const nopFlag = work.flags.find((flag) => String(flag.team) === 'nop' && flag.service === 'notes');

    const result = submitFlags(game, { flags: [nopFlag.flag], attacker: 7, victim: 'nop', service: 'notes' });

    expect(result.accepted).toBe(0);
    expect(result.details[0]).toContain('NOP_FLAG');
    const nop = scoreGame(game).find((team) => String(team.id) === 'nop');
    expect(nop.services[0].attackPoints).toBe(0);
    expect(nop.services[0].defensePoints).toBe(0);
  });

  it('rejects duplicate submissions from the same attacker', () => {
    const game = createGame();
    advanceRound(game);
    const work = checkAll(game, 'SUCCESS', 'notes');
    const team7Flag = work.flags.find((flag) => String(flag.team) === '7' && flag.service === 'notes');

    expect(submitFlags(game, { flags: [team7Flag.flag], attacker: 8, victim: 7, service: 'notes' }).accepted).toBe(1);
    const duplicate = submitFlags(game, { flags: [team7Flag.flag], attacker: 8, victim: 7, service: 'notes' });

    expect(duplicate.accepted).toBe(0);
    expect(duplicate.details[0]).toContain('DUPLICATE');
  });

  it('rejects expired flags', () => {
    const game = createGame();
    advanceRound(game);
    const work = checkAll(game, 'SUCCESS', 'notes');
    const team7Flag = work.flags.find((flag) => String(flag.team) === '7' && flag.service === 'notes');

    for (let i = 0; i < game.retentionRounds; i++) advanceRound(game);
    const result = submitFlags(game, { flags: [team7Flag.flag], attacker: 8, victim: 7, service: 'notes' });

    expect(result.accepted).toBe(0);
    expect(result.details[0]).toContain('EXPIRED');
  });

  it('drops SLA when checker reports OFFLINE or MUMBLE', () => {
    const game = createGame();
    advanceRound(game);
    const work = checkerWork(game, 'notes');
    const team7Flags = work.flags.filter((flag) => String(flag.team) === '7' && flag.service === 'notes');

    applyCheckerReport(game, {
      round: work.round,
      team: 7,
      service: 'notes',
      status: 'OFFLINE',
      flags: team7Flags.map((flag) => ({ flag: flag.flag, retrievable: false })),
    });

    expect(serviceFor(game, 7).availability).toBe(0);
    expect(serviceFor(game, 7).up).toBe(false);

    applyCheckerReport(game, {
      round: work.round,
      team: 7,
      service: 'notes',
      status: 'MUMBLE',
      flags: team7Flags.map((flag) => ({ flag: flag.flag, retrievable: false })),
    });
    expect(serviceFor(game, 7).availability).toBe(0);
  });

  it('recalculates captured flag value as more attackers submit it', () => {
    const game = createGame({
      services: [{ name: 'notes', flagstore: 'primary', port: 8080 }],
      teams: [
        { id: 7, name: 'team-seven', services: { notes: { ip: '10.60.7.2', port: 8080 } }, isNop: false },
        { id: 8, name: 'team-eight', services: { notes: { ip: '10.60.8.2', port: 8080 } }, isNop: false },
        { id: 9, name: 'team-nine', services: { notes: { ip: '10.60.9.2', port: 8080 } }, isNop: false },
        { id: 'nop', name: 'nop', services: { notes: { ip: '10.60.0.2', port: 8080 } }, isNop: true },
      ],
    });
    advanceRound(game);
    const work = checkAll(game, 'SUCCESS', 'notes');
    const team7Flag = work.flags.find((flag) => String(flag.team) === '7' && flag.service === 'notes');

    submitFlags(game, { flags: [team7Flag.flag], attacker: 8, victim: 7, service: 'notes' });
    const firstValue = serviceFor(game, 8).attackPoints;
    submitFlags(game, { flags: [team7Flag.flag], attacker: 9, victim: 7, service: 'notes' });
    const recalculatedValue = serviceFor(game, 8).attackPoints;

    expect(firstValue).toBeGreaterThan(recalculatedValue);
    expect(recalculatedValue).toBeCloseTo(serviceFor(game, 9).attackPoints, 5);
  });

  it('tracks vault separately from notes and supports manual faults', () => {
    const game = createGame();
    advanceRound(game);
    const vaultWork = checkAll(game, 'SUCCESS', 'vault');
    const vaultFlag = vaultWork.flags.find((flag) => String(flag.team) === '7' && flag.service === 'vault');

    expect(submitFlags(game, { flags: [vaultFlag.flag], attacker: 8, victim: 7, service: 'vault' }).accepted).toBe(1);
    expect(serviceFor(game, 7, 'vault').flagsLost).toBe(1);
    expect(serviceFor(game, 7, 'notes').flagsLost).toBe(0);

    setFault(game, 'vault', 7, 'offline');
    expect(serviceFor(game, 7, 'vault').checkerStatus).toBe('OFFLINE');
    setFault(game, 'vault', 7, 'recover');
    expect(serviceFor(game, 7, 'vault').checkerStatus).toBe('SUCCESS');
  });
});
